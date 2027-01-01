'use strict';
/**
 * The first sign-in, and what books a person has after it.
 *
 * Someone who connects an assistant from a directory signs in for the first time on the way to the
 * consent page. They get empty books of their own, of the kind the door they connect through is
 * for (a household's on the general door, which is the one the directories list), and the consent
 * page offers those before any example books. Someone who signs in on the site gets what they got
 * before.
 *
 * Google is not called: fetch is replaced for this file, and the data lives in a scratch folder.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.SAYBOOKS_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'saybooks-signin-'));
process.env.GOOGLE_CLIENT_ID = 'test-client';
process.env.GOOGLE_CLIENT_SECRET = 'test-secret';

require('../src/registry.js').loadModules();
const users = require('../src/users.js');
const wsp = require('../src/workspace.js');
const auth = require('../src/auth.js');
const oauth = require('../src/oauth.js');

let person = null;   // who Google says is signing in
global.fetch = async (url) => ({
  json: async () => String(url).includes('tokeninfo')
    ? { aud: 'test-client', email_verified: 'true', sub: person.sub, email: person.email, name: person.name }
    : { id_token: 'stub' },
});

const fakeRes = () => ({
  status: 0, headers: {}, body: '',
  writeHead(status, headers) { this.status = status; this.headers = headers || {}; return this; },
  end(body) { this.body = body || ''; },
});
let seq = 0;
const SRC = 'sb_src=' + encodeURIComponent(JSON.stringify({ r: '', p: '/mcp', s: 'connector', m: 'directory', c: 'chatgpt', t: '2027-01-01' }));

/** Park a connector request for a door, as /authorize does. Returns the consent path. */
function park(resource) {
  oauth.clientsStore.getClient('warm-up').catch(() => null);   // makes sure the tables exist
  const id = (++seq).toString(16).padStart(24, 'a');
  users.db().prepare('INSERT INTO oauth_pending (id, client_id, json, expires_at) VALUES (?,?,?,?)').run(id, 'c-test', JSON.stringify({
    state: 'st', scopes: ['books'], codeChallenge: 'ch', redirectUri: 'https://chatgpt.com/connector/oauth/test', resource,
  }), Math.floor(Date.now() / 1000) + 900);
  return `/oauth/consent?pend=${id}`;
}

/** One sign-in. `consent` is where it goes back to (a connector), `sandbox` a demo the browser holds. */
async function signIn(name, { consent, sandbox } = {}) {
  person = { sub: 'g-' + name, email: name + '@example.test', name };
  const rt = consent ? ':rt-' + Buffer.from(consent).toString('base64url') : '';
  const cookie = [`sb_oauth=abc123${rt}`, consent && SRC, sandbox && `otc_ws=${sandbox}`].filter(Boolean).join('; ');
  const res = fakeRes();
  await auth.callback({ headers: { cookie } }, res, new URL('https://saybooks.io/auth/google/callback?state=abc123&code=x'));
  const user = users.db().prepare('SELECT * FROM user WHERE email = ?').get(person.email);
  const spaces = users.spacesFor(user.id).map(s => ({ ...s, kind: (users.spaceOf(s.ws) || {}).kind || null }));
  return { user, spaces, location: res.headers.location, names: spaces.map(s => s.display_name + (s.demo ? ' (demo)' : '')) };
}

/** The consent page for a signed-in person: the options of "Which books", in order. */
async function consentOptions(user, consent) {
  const res = fakeRes();
  await oauth.consentGet({ headers: {} }, res, new URL('https://saybooks.io' + consent), user);
  return { html: res.body, options: [...res.body.matchAll(/<option value="([a-z0-9-]+)">([^<]+)<\/option>/g)].filter(m => /^(sp|try-)/.test(m[1])).map(m => ({ ws: m[1], label: m[2] })) };
}

let n = 0;
const ok = (msg) => { n++; console.log('  ok ' + msg); };

(async () => {
  // 1. The general door, the one the directories list: a household of their own, the demo second.
  let consent = park('https://saybooks.io/mcp');
  let r = await signIn('ada', { consent });
  assert.deepStrictEqual(r.names.sort(), ['Demo books (demo)', 'My household']);
  assert.strictEqual(r.location, consent, 'a connector sign-in goes back to its consent page');
  const home = r.spaces.find(s => !s.demo);
  assert.strictEqual(home.kind, 'home');
  assert.ok(fs.existsSync(path.join(wsp.DATA_DIR, `ws_${home.ws}.db`)), 'their own books exist on disk');
  assert.strictEqual(wsp.use(home.ws, () => wsp.db().prepare('SELECT COUNT(*) c FROM command_log').get().c), 0, 'their own books start empty');
  let page = await consentOptions(r.user, consent);
  assert.deepStrictEqual(page.options.map(o => o.ws), [home.ws, r.spaces.find(s => s.demo).ws], 'their own books are listed, and so preselected, before the demo');
  const acq = users.db().prepare("SELECT ws, source, medium, campaign FROM acquisition WHERE kind = 'space'").all();
  assert.deepStrictEqual(acq, [{ ws: home.ws, source: 'connector', medium: 'directory', campaign: 'chatgpt' }], 'one sign-up is counted once, on their own books');
  // Allow, with what the page preselects: the assistant's key opens the household.
  const res = fakeRes();
  oauth.consentPost({ headers: {} }, res, { pend: consent.split('=')[1], decision: 'allow', ws: page.options[0].ws, role: 'owner', name: 'ChatGPT' }, r.user);
  const code = new URL(res.headers.location).searchParams.get('code');
  assert.strictEqual(users.db().prepare('SELECT ws FROM oauth_code WHERE code = ?').get(code).ws, home.ws);
  ok('general door: a first sign-in gets an empty household of its own, listed before the demo, and Allow opens it');

  // 2. Signing in again through a connector makes nothing new.
  r = await signIn('ada', { consent: park('https://saybooks.io/mcp') });
  assert.strictEqual(r.spaces.length, 2);
  ok('general door: a second sign-in adds no books');

  // 3. A kind door gets books of its kind, and the consent page has something to offer.
  for (const [door, kind, name] of [['household', 'home', 'My household'], ['invoices', 'solo', 'My invoices'], ['hunt', 'hunt', 'My job hunt']]) {
    consent = park(`https://saybooks.io/mcp/${door}`);
    r = await signIn('kim-' + door, { consent });
    const own = r.spaces.filter(s => !s.demo);
    assert.deepStrictEqual(own.map(s => [s.display_name, s.kind]), [[name, kind]]);
    page = await consentOptions(r.user, consent);
    assert.deepStrictEqual(page.options.map(o => o.ws), [own[0].ws], `/mcp/${door} offers the books it just made`);
  }
  ok('kind doors: a first sign-in through /mcp/household, /mcp/invoices or /mcp/hunt gets books of that kind');

  // 4. Unchanged: the full-books door, a sign-in on the site, and a request that is gone.
  r = await signIn('lee', { consent: park('https://saybooks.io/mcp/books') });
  assert.deepStrictEqual(r.names, ['Demo books (demo)']);
  r = await signIn('max');
  assert.deepStrictEqual(r.names, ['Demo books (demo)']);
  assert.ok(r.location.startsWith('/app?ws='), 'a site sign-in lands in the workbench');
  assert.strictEqual(users.db().prepare("SELECT COUNT(*) c FROM acquisition WHERE ws = ?").get(r.spaces[0].ws).c, 1, 'a site sign-up is still counted on its demo books');
  r = await signIn('nia', { consent: '/oauth/consent?pend=' + 'f'.repeat(24) });
  assert.deepStrictEqual(r.names, ['Demo books (demo)']);
  ok('unchanged: the full-books door, a sign-in on the site and an expired request get the demo books only');

  // 5. Someone who played with a demo in this browser first keeps it, and still gets books of their own.
  wsp.dbFor('try-habc123');                               // a job hunt sandbox: claimed as their own books
  r = await signIn('oli', { consent: park('https://saybooks.io/mcp'), sandbox: 'try-habc123' });
  assert.deepStrictEqual(r.names, ['My job hunt'], 'books of their own already: the general door adds nothing');
  wsp.dbFor('try-abc1234');                               // the business demo: claimed as example books
  consent = park('https://saybooks.io/mcp');
  r = await signIn('pat', { consent, sandbox: 'try-abc1234' });
  assert.deepStrictEqual(r.names.sort(), ['Demo books (demo)', 'My household']);
  page = await consentOptions(r.user, consent);
  assert.strictEqual(page.options[0].ws, r.spaces.find(s => !s.demo).ws, 'the demo was made first and is still listed second');
  ok('claimed sandboxes: a claimed job hunt is enough; a claimed demo is joined by a household, listed first');

  console.log(`\n${n} sign-in checks passed.`);
  fs.rmSync(process.env.SAYBOOKS_DATA, { recursive: true, force: true });
})().catch(e => { console.error(e); process.exit(1); });
