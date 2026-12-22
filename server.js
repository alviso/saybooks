#!/usr/bin/env node
'use strict';
/**
 * Saybooks workbench — surface #2, over the same registry.
 *
 * Workspace comes per request: ?ws=peter, remembered in a cookie. The same person's agent
 * session (OTC_WORKSPACE=peter) and browser tab therefore see the same rows — the whole
 * point of the pairing — while contributors never see each other's test data.
 * Localhost only, single trusted machine, no auth; the workspace is isolation of data,
 * not a security boundary.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const R = require('./src/registry.js');
const C = require('./src/conformance.js');
const wsp = require('./src/workspace.js');
const BASE = require('./src/base-doctrine.js');
const H = require('./src/db.js');
const CFG = require('./src/config.js');
const oauth = require('./src/oauth.js');
const PUBLIC_FALLBACK = () => CFG.publicUrl || `http://127.0.0.1:${PORT}`;
const members = require('./src/members.js');
const users = require('./src/users.js');
const auth = require('./src/auth.js');
const { START } = require('./src/startlinks.js');

R.loadModules();

const PORT = Number(process.env.SAYBOOKS_PORT || process.env.OTC_PORT || 8140);
/**
 * Demo mode (OTC_DEMO=1): the hosted try-it deployment. Public bind; every visitor gets a
 * private sandbox workspace seeded with a story (fixtures/try.json), pinned by cookie, never
 * shown anyone else's data, and swept after 24h. The registry, guards and audit trail are the
 * real ones — the demo IS the product, scoped to a throwaway database per visitor.
 */
const DEMO = (process.env.SAYBOOKS_DEMO || process.env.OTC_DEMO) === '1';
const HOST = DEMO ? '0.0.0.0' : '127.0.0.1';
const UI = path.join(__dirname, 'ui');
const crypto = require('crypto');

const sandboxExists = (name) => fs.existsSync(path.join(wsp.DATA_DIR, `ws_${name}.db`));
// Sandbox flavor rides in the NAME: try-h… is a jobhunt demo (hunt mounts, hunt story), try-p… a household's
// personal finances,
// anything else is the business demo. 'h' is not a hex digit, so random names never collide.
const seedSandbox = (name) => {
  const fixture = name.startsWith('try-h') ? 'hunttry' : name.startsWith('try-s') ? 'solotry' : name.startsWith('try-p') ? 'hometry' : 'try';
  require('./src/fixtures.js').load(fixture, name);
  return name;
};

// Anonymous demo sandboxes mount the business modules only — jobhunt is a personal area
// and belongs to owned spaces (where it mounts in full, data or no data).
const DEMO_MOUNTS = ['core', 'o2c', 'p2p', 'inventory', 'crm', 'prospect', 'solo', 'purchases', 'bridge', 'gl', 'bankrec', 'salestax', 'loans'];   // the demo shows everything but the job hunt
const HUNT_MOUNTS = ['core', 'jobhunt'];   // the free job-hunt offering: one module + the platform
const SOLO_MOUNTS = ['core', 'solo', 'bridge'];   // the freelancer invoice generator, and the hand-over to their accountant
const HOME_MOUNTS = ['core', 'purchases', 'loans'];   // a household's money: accounts, cards, loans, bills, the year
const KIND_MOUNTS = { hunt: HUNT_MOUNTS, solo: SOLO_MOUNTS, home: HOME_MOUNTS };
/** The free door a set of chosen modules belongs to, if any: invoicing, a job hunt, or a household's money. */
const kindOf = (mounts) => !mounts || !mounts.length ? null : mounts.length === 1 && mounts[0] === 'solo' ? 'solo' : mounts.length === 1 && mounts[0] === 'jobhunt' ? 'hunt'
  : mounts.includes('purchases') && mounts.every(m => ['purchases', 'loans'].includes(m)) ? 'home' : null;
const mountsFor = (w) => { try {
  const sp = users.spaceOf(w);
  // bridge rides along wherever there is a journal to hand over: it exports what o2c and solo derive.
  // bridge rides with a journal; prospect rides with the curated list it promotes into.
  if (sp) { const chosen = users.mountsOf(w); if (chosen) return [...new Set(['core', ...chosen,
    ...(chosen.some(m => m === 'o2c' || m === 'solo' || m === 'p2p') ? ['bridge', 'gl'] : []),   // the ledger and its close
    ...(chosen.includes('p2p') ? ['purchases'] : []),   // p2p's bills and vendors are the purchases area's
    ...(chosen.some(m => m === 'o2c' || m === 'p2p') ? ['inventory'] : []),   // stock that is bought or sold has a value
    ...(chosen.includes('p2p') || (chosen.includes('purchases') && chosen.some(m => m === 'o2c' || m === 'solo')) ? ['bankrec'] : []),   // statements against recorded payments
    ...(chosen.some(m => m === 'o2c' || m === 'solo') ? ['salestax'] : []),   // tax charged on invoices is owed to someone
    ...(chosen.includes('purchases') || chosen.includes('p2p') ? ['loans'] : []),   // a mortgage or car loan sits beside the accounts
    ...(chosen.includes('crm') ? ['prospect'] : [])])]; return KIND_MOUNTS[sp.kind] || null; }
  // A local server honours SAYBOOKS_MODULES the way mcp-server.js does, so a client can be handed
  // the same subset over HTTP as over stdio.
  if (!DEMO) return process.env.SAYBOOKS_MODULES ? process.env.SAYBOOKS_MODULES.split(',').map(x => x.trim()).filter(Boolean) : null;
  return w.startsWith('try-h') ? HUNT_MOUNTS : w.startsWith('try-s') ? SOLO_MOUNTS : w.startsWith('try-p') ? HOME_MOUNTS : DEMO_MOUNTS;
} catch { return null; } };
/** What is in one space, by module: used or not, the numbers that matter for its kind, last activity. Computed inside its own database. */
function spaceSummary(s) {
  const count = (sql, ...args) => { try { return H.db().prepare(sql).get(...args).n; } catch { return null; } };
  const spRow = users.spaceOf(s.ws) || {};
  const kind = spRow.kind || null; const demo = !!spRow.demo;
  const mounts = (mountsFor(s.ws) || R.MODULES.map(m => m.name)).filter(m => m !== 'core');
  if (!sandboxExists(s.ws)) return { ws: s.ws, name: s.display_name, role: s.role, kind, modules: mounts.map(m => ({ name: m, used: false, writes: 0 })), summary: {}, last: null };
  return wsp.use(s.ws, () => {
    const prefix = { solo: 'solo_', o2c: 'o2c_', crm: 'crm_', jobhunt: 'hunt_' };
    const modules = mounts.map(m => {
      const writes = prefix[m] ? (count(`SELECT COUNT(*) n FROM command_log WHERE ok = 1 AND command LIKE ?`, prefix[m] + '%') || 0) : 0;
      return { name: m, used: writes > 0, writes };
    });
    const summary = {};
    if (mounts.includes('solo')) {
      const o = require('./src/modules/solo/views.js').outstanding();
      summary.invoices = count('SELECT COUNT(*) n FROM solo_invoice'); summary.drafts = count("SELECT COUNT(*) n FROM solo_invoice WHERE status = 'draft'");
      summary.open_count = o.count; summary.open_display = o.count ? o.total_open_display : null; summary.overdue = o.invoices.filter(i => i.days_overdue > 0).length;
    }
    if (mounts.includes('o2c')) {
      summary.orders_open = count(`SELECT COUNT(*) n FROM "order" WHERE status IN ('draft','confirmed')`); summary.orders_shipped = count(`SELECT COUNT(*) n FROM "order" WHERE status = 'shipped'`);
      const ar = count(`SELECT COALESCE(SUM(total - COALESCE((SELECT SUM(amount) FROM payment_application pa WHERE pa.invoice_id = i.id), 0)), 0) n FROM invoice i WHERE status = 'open'`);
      summary.ar_display = ar != null ? H.money(ar) : null;
    }
    if (mounts.includes('crm')) { summary.accounts = count('SELECT COUNT(*) n FROM account'); summary.crm_contacts = count('SELECT COUNT(*) n FROM contact'); }
    if (mounts.includes('jobhunt')) {
      summary.applications_active = count(`SELECT COUNT(*) n FROM hunt_application WHERE status IN ('submitted','screening','interviewing','offer')`);
      summary.postings = count('SELECT COUNT(*) n FROM hunt_posting');
      summary.due = count(`SELECT COUNT(*) n FROM hunt_interaction WHERE next_action_state = 'open' AND next_action_due <= date('now')`);
    }
    if (mounts.includes('p2p')) { summary.pos_open = count("SELECT COUNT(*) n FROM p2p_po WHERE status IN ('draft','issued')");
      summary.units_to_receive = count(`SELECT COALESCE(SUM(MAX(l.qty - COALESCE((SELECT SUM(rl.qty) FROM p2p_receipt_line rl WHERE rl.po_line_id = l.id), 0), 0)), 0) n
        FROM p2p_po_line l JOIN p2p_po p ON p.id = l.po_id WHERE p.status = 'issued' AND l.stocked = 1`); }
    if (mounts.includes('inventory')) { try { const st = R.MODULES.find(m => m.name === 'inventory').api.views.stock(); summary.stock_items = st.count; summary.stock_value_display = st.value_display; summary.stock_uncosted = st.uncosted_items.length; } catch { /* no stock yet */ } }
    if (mounts.includes('purchases')) { summary.transactions = count('SELECT COUNT(*) n FROM purch_transaction'); summary.unreviewed = count("SELECT COUNT(*) n FROM purch_transaction WHERE status = 'unreviewed'"); summary.subs_active = count("SELECT COUNT(*) n FROM purch_subscription WHERE status = 'active'"); }
    summary.customers = count('SELECT COUNT(*) n FROM customer');
    let last = null; try { last = H.db().prepare('SELECT at, actor, actor_kind, command FROM command_log WHERE ok = 1 ORDER BY id DESC LIMIT 1').get() || null; } catch { last = null; }
    const agent7 = count(`SELECT COUNT(*) n FROM command_log WHERE ok = 1 AND actor_kind = 'agent' AND at >= datetime('now', '-7 days')`) || 0;
    return { ws: s.ws, name: s.display_name, role: s.role, kind, demo, modules, summary, last, agent_writes_7d: agent7 };
  });
}
const FLAVOR_PREFIX = { hunt: 'h', solo: 's', home: 'p' };   // all non-hex, so random names never collide
const newVisitorWs = (flavor) => seedSandbox(`try-${FLAVOR_PREFIX[flavor] || ''}${crypto.randomBytes(5).toString('hex')}`);

if (DEMO) {
  // Sweep: sandboxes older than 24h go; if a crowd shows up, cap at the 4000 newest.
  // (A sandbox is a few hundred KB; the cap protects against runaway scripts, not visitors —
  // 400 proved too tight the day the first X thread landed.)
  const sweep = () => {
    try { oauth.sweep(); } catch { /* users store not born yet */ }
    try {
      const tries = wsp.list().filter(w => w.startsWith('try-') && !users.isOwnedSpace(w))
        .map(w => ({ w, at: wsp.ageOf(w) })).sort((a, b) => b.at - a.at);
      const cutoff = Date.now() - 24 * 3600 * 1000;
      for (const t of tries.slice(4000)) { wsp.destroy(t.w); members.purge(t.w); }
      for (const t of tries.slice(0, 4000)) if (t.at < cutoff) { wsp.destroy(t.w); members.purge(t.w); }
      // Evidence, not analytics: the sweep destroys the files that prove yesterday's traffic,
      // so it writes one line of what it saw. data/ is the volume — the series survives deploys.
      const live = wsp.list().filter(w => w.startsWith('try-') && !users.isOwnedSpace(w)).length;
      fs.appendFileSync(path.join(wsp.DATA_DIR, 'metrics.csv'), `${new Date().toISOString()},${live}\n`);
    } catch (e) { console.error('sweep failed:', e.message); }
  };
  setInterval(sweep, 30 * 60 * 1000).unref();
  sweep();
}

// The operator: the SAYBOOKS_ADMIN Google account, nobody else.
const isAdmin = (req) => {
  const admin = process.env.SAYBOOKS_ADMIN;
  const u = auth.enabled() && auth.sessionUser(req);
  return !!(admin && u && u.email.toLowerCase() === admin.toLowerCase());
};

const send = (res, code, body, type = 'application/json; charset=utf-8', headers = {}) => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...headers });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

// Discovery before connecting (MCP Server Cards, SEP-2127). The registry entry is the one
// description of the server; the card is cut from it, with the running version and the protocol
// versions the SDK negotiates. No tools: they depend on the space and the role, and a client
// lists them after sign-in, which is why the spec leaves them out.
let discovery = null;
const discoveryDoc = (p) => {
  if (!/^\/(mcp\/server-card|\.well-known\/ai-catalog\.json|\.well-known\/mcp\/server-card\.json)$/.test(p)) return null;
  if (!discovery) {
    const sj = JSON.parse(fs.readFileSync(path.join(__dirname, 'docs', 'listings', 'server.json'), 'utf8'));
    const version = require('./package.json').version;
    const { SUPPORTED_PROTOCOL_VERSIONS } = require('@modelcontextprotocol/sdk/types.js');
    const remote = sj.remotes[0];
    const card = {
      $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
      name: sj.name, version, title: sj.title, description: sj.description,
      websiteUrl: sj.websiteUrl, repository: sj.repository, icons: sj.icons,
      remotes: sj.remotes.map(r => ({ type: r.type, url: r.url, supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS })),
    };
    // The earlier draft's shape, at the earlier draft's path, for the scanners still reading it.
    const { $schema, ...rest } = card;
    const draft = { ...rest, serverInfo: { name: 'saybooks', title: sj.title, version }, transport: { type: remote.type, endpoint: remote.url }, capabilities: { tools: {} } };
    const catalog = { specVersion: '1.0', entries: [{ identifier: `urn:air:${new URL(remote.url).hostname}:mcp:saybooks`, type: 'application/mcp-server-card+json', url: `${remote.url}/server-card` }] };
    discovery = {
      '/mcp/server-card': [JSON.stringify(card, null, 2), 'application/mcp-server-card+json'],
      '/.well-known/ai-catalog.json': [JSON.stringify(catalog, null, 2), 'application/ai-catalog+json'],
      '/.well-known/mcp/server-card.json': [JSON.stringify(draft, null, 2), 'application/json; charset=utf-8'],
    };
  }
  return discovery[p];
};

// Crawlers that say who they are. Some run the page like a browser does, so opening a demo link
// would build each of them a database (Meta's indexer made four a day, found 2026-12-17). The
// fetchers a person sends (Claude-User, ChatGPT-User) are not crawlers. CUBOT is a phone.
const CRAWLER = /(?<!cu)bot\b|crawler|spider|slurp|webindexer|externalhit|externalagent|google-inspectiontool/i;
const isCrawler = (req) => CRAWLER.test(req.headers['user-agent'] || '');

/**
 * Who is here, and where: resolves the request to { ws, member: {name, role} }.
 * Three demo entries, in priority order:
 *   ?join=<member-token>  — accept an invite; cookie re-pins to the token
 *   ?ws=try-* / legacy    — bare sandbox name = owner access (the original capability;
 *                            still the frictionless anonymous entry)
 *   cookie                — a member token or a legacy sandbox name
 * Locally everything is the owner; identity games are a demo/multi-user concern.
 */
const entryOf = (req, url, allowMint = false) => {
  if (!DEMO) {
    const q = url.searchParams.get('ws');
    if (q) return { ws: q, member: { name: process.env.USER || 'operator', role: 'owner' } };
    const m = /(?:^|;\s*)otc_ws=([a-z0-9_-]+)/.exec(req.headers.cookie || '');
    return { ws: m ? m[1] : 'main', member: { name: process.env.USER || 'operator', role: 'owner' } };
  }
  const join = url.searchParams.get('join');
  if (join) {
    const m = members.resolve(join);
    if (m && sandboxExists(m.workspace)) return { ws: m.workspace, member: m, cookie: join };
  }
  // Signed-in users: named spaces, persistent, owned. ?ws= may select any space they can
  // reach (or a try-* capability, which stays a capability); the choice sticks via sb_space.
  const user = auth.enabled() && auth.sessionUser(req);
  if (user) {
    const spaces = users.spacesFor(user.id);
    // Where to land: the URL, else this browser's last space, else the person's last space on
    // any browser, else their first real (non-demo) space, else whatever exists. Demo books are
    // never the default once a real space exists.
    const candidates = [url.searchParams.get('ws'), (/(?:^|;\s*)sb_space=([a-z0-9-]+)/.exec(req.headers.cookie || '') || [])[1], users.lastWsOf(user.id)].filter(Boolean);
    let ws = null, role = null;
    for (const pick of candidates) {
      if (/^try-[a-z0-9]{6,24}$/.test(pick)) { if (!sandboxExists(pick)) seedSandbox(pick); ws = pick; role = 'owner'; break; }
      const r = users.roleFor(user.id, pick); if (r && sandboxExists(pick)) { ws = pick; role = r; break; }
    }
    if (!ws) {
      const first = spaces.find(s => !s.demo) || spaces[0];
      if (first) { ws = first.ws; role = first.role; if (!sandboxExists(ws)) wsp.dbFor(ws); }
      else { const sp = users.createSpace(user.id, 'Demo books', undefined, null, ['o2c', 'p2p', 'inventory', 'crm', 'solo', 'purchases'], true); seedSandbox(sp.ws); ws = sp.ws; role = 'owner'; }
    }
    if (!/^try-/.test(ws)) users.touchLastWs(user.id, ws);
    return { ws, member: { name: user.name || user.email.split('@')[0], role, email: user.email }, user, spaces, spaceCookie: ws };
  }
  const q = url.searchParams.get('ws');
  if (q && /^try-[a-z0-9]{6,24}$/.test(q)) {
    if (!sandboxExists(q) && isCrawler(req)) return { ws: null, member: { name: 'visitor', role: 'viewer' } };
    if (!sandboxExists(q)) { if (!birthAllowed(ipOf(req))) throw Object.assign(new Error('sandbox limit reached for now — try again in an hour'), { status: 429 }); seedSandbox(q); }
    return { ws: q, member: { name: 'owner', role: 'owner' }, cookie: q };
  }
  // A private space's link, signed out: never a minted demo in its place (found 2026-09-04 —
  // the address bar said one space, the page showed another). Sign in, then the link works.
  if (q) throw Object.assign(new Error('this link opens a private space — sign in to open it'), { status: 401 });
  const ck = /(?:^|;\s*)otc_ws=([a-z0-9-]+)/.exec(req.headers.cookie || '');
  if (ck) {
    const m = members.resolve(ck[1]);
    if (m && sandboxExists(m.workspace)) return { ws: m.workspace, member: m, cookie: ck[1] };
    if (/^try-[a-z0-9]+$/.test(ck[1]) && sandboxExists(ck[1])) return { ws: ck[1], member: { name: 'owner', role: 'owner' }, cookie: ck[1] };
  }
  // Minting is DELIBERATE: only the SPA's own bootstrap call births a sandbox. A cookie-less
  // request to any other path gets a wsless entry — scanners were minting hundreds of
  // databases a day and drowning the birth metric in noise (found 2026-08-26).
  if (!allowMint || isCrawler(req)) return { ws: null, member: { name: 'visitor', role: 'viewer' } };
  if (!birthAllowed(ipOf(req))) throw Object.assign(new Error('sandbox limit reached for now — try again in an hour'), { status: 429 });
  const fresh = newVisitorWs(url.searchParams.get('demo'));
  users.recordAcquisition(fresh, 'sandbox', users.parseSrcCookie(req.headers.cookie));
  return { ws: fresh, member: { name: 'owner', role: 'owner' }, cookie: fresh };
};

const walks = new Map();          // walkthrough ordering: workspace -> next expected step

/** The printable invoice, rendered server-side for /doc links — same look as the workbench's
 *  print view. The esc() matters: everything here is user-entered text on a public-ish URL. */
const { renderInvoicePdf, renderDocumentPage, rasterizePdf } = require('./src/document.js');
// Rendered documents, keyed by workspace/token/updated_at: the PDF once, its page images on demand.
const DOC_CACHE = new Map(); const DOC_CACHE_MAX = 40;
async function renderedDoc(dws, v, logo) {
  const key = `${dws}/${v.doc_token}/${v.status}/${v.updated_at}/${v.applied}`;
  let e = DOC_CACHE.get(key);
  if (!e) {
    const pdf = await renderInvoicePdf(v, logo);
    const first = await rasterizePdf(pdf, 1, 2);
    e = { pdf, pages: first.pages, png: new Map([[1, first.png]]) };
    if (DOC_CACHE.size >= DOC_CACHE_MAX) DOC_CACHE.delete(DOC_CACHE.keys().next().value);
    DOC_CACHE.set(key, e);
  }
  return e;
}

/**
 * Demo abuse guard — deliberately light: a token bucket per IP for requests, and a separate
 * hourly cap on sandbox creation (each sandbox is a database on disk). nginx supplies
 * X-Forwarded-For. Honest scope: this keeps a stray script from being expensive; it is not
 * DDoS protection, which lives at other layers.
 */
const ipOf = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
const buckets = new Map();        // ip -> { tokens, at }   (300 req / 5 min)
const births = new Map();         // ip -> [timestamps]     (20 sandboxes / hour)
function rateLimited(ip) {
  const now = Date.now();
  const b = buckets.get(ip) || { tokens: 300, at: now };
  b.tokens = Math.min(300, b.tokens + (now - b.at) * (300 / 300000));
  b.at = now;
  if (b.tokens < 1) { buckets.set(ip, b); return true; }
  b.tokens -= 1; buckets.set(ip, b);
  return false;
}
function birthAllowed(ip) {
  const now = Date.now();
  const list = (births.get(ip) || []).filter(t => now - t < 3600000);
  if (list.length >= 20) { births.set(ip, list); return false; }
  list.push(now); births.set(ip, list);
  return true;
}
if (DEMO) setInterval(() => {
  const now = Date.now();
  for (const [ip, b] of buckets) if (now - b.at > 600000) buckets.delete(ip);
  for (const [ip, l] of births) if (!l.some(t => now - t < 3600000)) births.delete(ip);
}, 600000).unref();

const server = http.createServer(async (req, res) => {
  CFG.learn(req);   // the public origin, for links handed to people
  const host = (req.headers.host || '').split(':')[0];
  if (!DEMO && !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) return send(res, 403, { error: 'localhost only' });
  if (DEMO && rateLimited(ipOf(req))) return send(res, 429, { error: 'slow down — this is a demo, and it is being fair to everyone else' });
  // HEAD is GET without the body. Crawlers, link checkers and uptime probes send it, and a 404
  // on a HEAD of the front page is a lie about the front page.
  if (req.method === 'HEAD') { req.method = 'GET'; const end = res.end.bind(res); res.end = () => end(); }
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  // Google sign-in (hosted demo only; a local workbench has no auth and needs none).
  if (DEMO && auth.enabled()) {
    // Visitor stats, rebuilt on the host every 10 minutes from the nginx log (tools/stats) and
    // mounted read-only. The operator only; anyone else is sent to /admin, which asks for sign-in.
    if (req.method === 'GET' && (p === '/admin/visitors' || p === '/admin/visitors/')) {
      if (!isAdmin(req)) return send(res, 302, '', 'text/plain', { location: '/admin' });
      const page = process.env.SAYBOOKS_STATS_PAGE || '/stats/index.html';
      if (!fs.existsSync(page)) return send(res, 200, '<!doctype html><meta charset="utf-8"><title>Saybooks · visitors</title><p style="font:15px system-ui;padding:2em">No visitor page yet: it is built on the host by tools/stats/stats-build.sh and mounted at ' + page + '. <a href="/admin">Back to /admin</a></p>', 'text/html; charset=utf-8', { 'x-robots-tag': 'noindex, nofollow' });
      return send(res, 200, fs.readFileSync(page), 'text/html; charset=utf-8', { 'x-robots-tag': 'noindex, nofollow' });
    }
    if (p === '/auth/google') return auth.loginRedirect(res, url.searchParams.get('next'), url.searchParams.get('ws'));
    if (p === '/auth/review') return auth.review(req, res, url, ipOf(req));
    // The public pages ask this to greet a signed-in person instead of offering them a demo. No
    // workspace is touched and nothing is minted; a stranger gets { user: null }.
    // Search engines: the public pages, the docs, and every spec page. Nothing private: the
    // workbench, the API, document links, the MCP endpoint and the OAuth door are excluded.
    if (req.method === 'GET' && (p === '/sitemap.xml' || p === '/robots.txt' || p === '/llms.txt')) {
      const origin = PUBLIC_FALLBACK();
      if (p === '/robots.txt') {
        // One rule set, spelled out per crawler. The answer-engine bots are named explicitly
        // rather than left to the wildcard: several of them read only their own stanza, and a
        // product whose whole pitch is "the rules are public" should be readable by the things
        // people ask about products.
        const rules = 'Allow: /\nDisallow: /api/\nDisallow: /doc/\nDisallow: /journal/\nDisallow: /session/\nAllow: /mcp/server-card\nDisallow: /mcp\nDisallow: /oauth/\nDisallow: /authorize\nDisallow: /token\nDisallow: /register\nDisallow: /admin\n';
        const agents = ['*', 'Googlebot', 'Google-Extended', 'Bingbot', 'GPTBot', 'OAI-SearchBot', 'ChatGPT-User',
                        'ClaudeBot', 'Claude-User', 'Claude-SearchBot', 'PerplexityBot', 'Perplexity-User',
                        'Applebot', 'Applebot-Extended', 'CCBot', 'meta-externalagent', 'Bytespider'];
        return send(res, 200, agents.map(a => `User-agent: ${a}\n${rules}`).join('\n') +
          `\nSitemap: ${origin}/sitemap.xml\n`, 'text/plain; charset=utf-8');
      }
      const areas = fs.readdirSync(path.join(__dirname, 'specs')).filter(a => fs.existsSync(path.join(__dirname, 'specs', a, 'spec.md'))).sort();
      const mtime = (f) => { try { return fs.statSync(f).mtime.toISOString().slice(0, 10); } catch { return new Date().toISOString().slice(0, 10); } };
      const pages = [
        ['/', mtime(path.join(UI, 'landing.html')), 'weekly', '1.0', 'What Saybooks is: books your AI keeps from your own bank and card statements, for a household or a business of one, under rules that refuse a guess; on saybooks.io with Claude or ChatGPT, or entirely on your Mac.'],
        ['/personal', mtime(path.join(UI, 'personal.html')), 'weekly', '0.9', 'Household books kept by Claude or ChatGPT from your bank and card statements: accounts and net worth, a credit card, loans, bills and what is due, receipts and the year.'],
        ['/solo', mtime(path.join(UI, 'solo.html')), 'weekly', '0.9', 'Free invoicing for freelancers who work with Claude: describe the work, get a numbered invoice, a link and a PDF; reminders for overdue ones, sent by you.'],
        ['/docs', mtime(path.join(UI, 'docs.html')), 'weekly', '0.8', 'Connecting Claude, keys and roles, spaces and modules, documents, the ledger bridge, export and delete, self-hosting.'],
        ['/about', mtime(path.join(UI, 'about.html')), 'monthly', '0.5', 'Who builds Saybooks and why: Peter Varga, thirty years of enterprise software, now in Portland.'],
        ['/hostel', mtime(path.join(UI, 'hostel.html')), 'weekly', '0.8', 'Saybooks for Mac and iPhone (the Mac app is called hostel): a model on your own Mac keeps your books, and the iPhone asks from anywhere, sealed through your own iCloud. Download, requirements, what stays on the Mac.'],
        ['/hunt', mtime(path.join(UI, 'hunt.html')), 'monthly', '0.6', 'Free job-hunt tracker for people running their search with Claude: postings, applications, interviews, a duplicate guard.'],
        ['/notes', mtime(path.join(UI, 'notes.html')), 'weekly', '0.6', 'Notes from building Saybooks, with the numbers in them.'],
        ['/notes/local-models', mtime(path.join(UI, 'notes-local-models.html')), 'monthly', '0.7', 'Smart model, average MCP. Small model, smart MCP: a 26B local model keeping the books on a laptop, and the six fixes it forced in the tools.'],
        ['/notes/bookkeeping-with-claude', mtime(path.join(UI, 'notes-bookkeeping-with-claude.html')), 'monthly', '0.7', 'Bookkeeping with Claude: what it does across purchasing, stock, the bank, sales tax and the month end, and the five acts no agent is allowed.'],
        ['/notes/mortgage-and-car-loan', mtime(path.join(UI, 'notes-mortgage-and-car-loan.html')), 'monthly', '0.7', "Tracking a mortgage and a car loan with AI: payments split into principal, interest and escrow, the lender's balance checked to the cent, payoff date and interest this year."],
        ['/notes/job-search-tracker', mtime(path.join(UI, 'notes-job-search-tracker.html')), 'monthly', '0.7', 'A job search tracker for Claude: postings, applications and interviews on the record, a guard against applying twice through two agencies, no invented dates.'],
        ['/specs', mtime(path.join(__dirname, 'specs')), 'weekly', '0.8', 'Every rule the system enforces, written down and executed: acts, invariants, scenarios, last conformance run.'],
        ...areas.map(a => [`/specs/${a}`, mtime(path.join(__dirname, 'specs', a, 'spec.md')), 'weekly', '0.7', `The ${a} specification: its acts, invariants and executable scenarios.`]),
        ['/privacy', mtime(path.join(UI, 'privacy.html')), 'monthly', '0.3', 'What is stored, why, for how long, and how to take it with you or delete it.'],
        ['/terms', mtime(path.join(UI, 'terms.html')), 'monthly', '0.3', 'The terms for using saybooks.io and the apps: free, your books are yours, it records and never moves money, not advice.'],
        ['/support', mtime(path.join(UI, 'support.html')), 'monthly', '0.4', 'How to get help: connecting an assistant, refusals, export and delete, the Mac app, and reporting a bug or a security problem.'],
      ];
      // llms.txt: the same map, in the plainest form a reader can take. No marketing sentence
      // that is not also true on the page it points at.
      if (p === '/llms.txt') {
        const txt = `# Saybooks\n\n> Open-source books an AI agent keeps from your own bank and card statements: a household's accounts, card, loans, bills, receipts and tax year, and a one-person business's invoices, payments and accountant hand-over. Larger books (order to cash, purchasing, stock, month-end) and a job-hunt tracker run in the same system. One command registry derives the agent's tools, the web workbench, the rules it cannot break and the audit trail, so a click and a sentence are the same event. Two homes for the same books: saybooks.io, connected to Claude or ChatGPT over MCP, or Saybooks for Mac and iPhone, where a model on your own Mac keeps them and the iPhone asks through your own iCloud, sealed. Books move between the two as one export file. Free to use, AGPL, self-hostable.\n\n## Pages\n\n` +
          pages.map(([u, d, , , blurb]) => `- [${origin}${u}](${origin}${u}): ${blurb} Updated ${d}.`).join('\n') +
          `\n\n## What it will not do\n\n- It never emails a customer, never charges a card, never ships anything. It records what happened.\n- It never invents a purchase order, a check number, a tracking number or a date. Empty beats guessed.\n- An issued invoice is immutable; corrections are credit notes.\n- A refusal names the business reason, and is written to the same log as the action that succeeded.\n\n## Source\n\n- [https://github.com/alviso/saybooks](https://github.com/alviso/saybooks): the whole thing, AGPL-3.0.\n- Built by Peter Varga, [https://portlandaiworks.com/](https://portlandaiworks.com/).\n`;
        return send(res, 200, txt, 'text/plain; charset=utf-8');
      }
      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
        pages.map(([u, d, f, pr]) => `  <url><loc>${origin}${u}</loc><lastmod>${d}</lastmod><changefreq>${f}</changefreq><priority>${pr}</priority></url>`).join('\n') + `\n</urlset>\n`;
      return send(res, 200, xml, 'application/xml; charset=utf-8');
    }
    // The home view: every space the person belongs to, with what is going on in each.
    // Numbers are computed per space inside its own database; nothing crosses spaces.
    // The server card, the AI Catalog that points at it, and the earlier draft's path. Public,
    // read-only and cacheable; open to browsers by the spec's CORS rule.
    if (discoveryDoc(p)) {
      const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET', 'access-control-allow-headers': 'Content-Type, If-None-Match', 'access-control-expose-headers': 'ETag' };
      if (req.method === 'OPTIONS') return send(res, 204, '', 'text/plain', cors);
      if (req.method !== 'GET') return send(res, 405, { error: 'GET only' }, undefined, { ...cors, allow: 'GET' });
      const [body, type] = discoveryDoc(p);
      const etag = `"${crypto.createHash('sha256').update(body).digest('base64url').slice(0, 16)}"`;
      const headers = { ...cors, 'cache-control': 'public, max-age=3600', etag };
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
      return send(res, 200, body, type, headers);
    }
    // OpenAI's plugin dashboard checks the domain by fetching this: the exact token, as plain text.
    if (p === '/.well-known/openai-apps-challenge' && process.env.SAYBOOKS_OPENAI_CHALLENGE) return send(res, 200, process.env.SAYBOOKS_OPENAI_CHALLENGE.trim(), 'text/plain; charset=utf-8');
    if (req.method === 'GET' && p === '/api/spaces') {
      const u = DEMO && auth.enabled() && auth.sessionUser(req);
      if (!u) return send(res, 401, { error: 'sign in first' });
      return send(res, 200, { spaces: users.spacesFor(u.id).map(spaceSummary) }, 'application/json; charset=utf-8', { 'cache-control': 'no-store' });
    }
    if (req.method === 'GET' && p === '/api/whoami') {
      const u = DEMO && auth.enabled() && auth.sessionUser(req);
      if (!u) return send(res, 200, { user: null }, 'application/json; charset=utf-8', { 'cache-control': 'no-store' });
      const spaces = users.spacesFor(u.id).map(s => ({ ws: s.ws, name: s.display_name, role: s.role, kind: (users.spaceOf(s.ws) || {}).kind || null }));
      return send(res, 200, { user: { name: u.name || u.email.split('@')[0], email: u.email }, spaces }, 'application/json; charset=utf-8', { 'cache-control': 'no-store' });
    }
    // OAuth 2.0 front door (authorization server metadata, registration, authorize, token, revoke).
    if (DEMO && auth.enabled() && oauth.handles(p)) return oauth.handle(req, res, PUBLIC_FALLBACK());
    if (DEMO && auth.enabled() && p === '/oauth/consent') {
      const u = auth.sessionUser(req);
      if (!u) return auth.loginRedirect(res, null, null, `/oauth/consent?pend=${url.searchParams.get('pend') || ''}`);
      if (req.method === 'GET') return oauth.consentGet(req, res, url, u);
      if (req.method === 'POST') {
        let raw = ''; req.on('data', c => { raw += c; if (raw.length > 1e5) req.destroy(); });
        req.on('end', () => { try { oauth.consentPost(req, res, Object.fromEntries(new URLSearchParams(raw)), u); } catch (e) { send(res, 500, { error: e.message }); } });
        return undefined;
      }
    }
    if (p === '/auth/google/callback') { auth.callback(req, res, url).catch(e => { console.error('[auth]', e); if (!res.headersSent) send(res, 500, { error: 'login failed' }); }); return undefined; }
    if (p === '/auth/logout') return auth.logout(req, res);
  }

  // Hosted MCP: /mcp/<workspace>. The workspace is the URL — no cookie, no session store.
  // In demo mode only try-* names are addressable, and an unknown one is seeded on first
  // contact so an agent can arrive before a browser ever has.
  const mcpMatch = /^\/mcp(?:\/(s\/[a-z0-9][a-z0-9-]{3,40}|[a-z0-9][a-z0-9_-]{0,40}))?\/?$/.exec(p);
  if (mcpMatch) {
    let mws = mcpMatch[1] || (DEMO ? null : 'main');
    let mMember = { name: 'owner', role: 'owner' };
    // The bare /mcp and its doors (/mcp/invoices, /mcp/hunt, /mcp/books, /mcp/s/<space>) are
    // OAuth-protected resources: a bearer token resolves to a member key. Without one, answer
    // 401 with the pointer a client needs to start the flow. Keys and sandboxes stay path-addressed.
    let bearer = null;
    const isDoor = DEMO && oauth.isResourcePath(p);
    if (isDoor) {
      bearer = await oauth.memberForBearer(req);
      if (!bearer) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'www-authenticate': `Bearer resource_metadata="${PUBLIC_FALLBACK()}/.well-known/oauth-protected-resource${p.replace(/\/$/, '')}"` });
        return res.end(JSON.stringify({ error: 'unauthorized', hint: 'connect with OAuth (this endpoint) or use a key URL /mcp/<key> — see https://saybooks.io/docs#connect' }));
      }
      if (!sandboxExists(bearer.workspace)) return send(res, 404, { error: 'that space no longer exists' });
      mws = bearer.workspace; mMember = bearer;
    }
    if (DEMO && !bearer) {
      const tok = mws && members.resolve(mws);
      if (tok && sandboxExists(tok.workspace)) { mws = tok.workspace; mMember = tok; }
      else if (mws && /^try-[a-z0-9]{6,24}$/.test(mws)) {
        if (!sandboxExists(mws)) {
          if (!birthAllowed(ipOf(req))) return send(res, 429, { error: 'sandbox limit reached for now — try again in an hour' });
          seedSandbox(mws);
        }
      }
      else {
        return send(res, 404, { error: 'connect to /mcp/<your-sandbox> or /mcp/<member-token> — the browser demo at https://saybooks.io shows yours' });
      }
    }
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 4e6) req.destroy(); });
    req.on('end', () => {
      let body;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { return send(res, 400, { error: 'invalid JSON body' }); }
      if (DEMO && /^try-/.test(mws) && !users.isOwnedSpace(mws)) require('./src/telemetry.js').record(mws, 'agent');
      // A local client may name the modules it wants on the door (?modules=core,solo), the way
      // the hosted spaces carry their mounts: fewer tools is a smaller prompt for a small model.
      // Unknown names are dropped, core always rides along. Hosted spaces decide for themselves.
      const asked = !DEMO && url.searchParams.get('modules');
      const mounts = asked ? [...new Set(['core', ...asked.split(',').map(x => x.trim()).filter(m => R.MODULES.some(x => x.name === m))])] : mountsFor(mws);
      require('./src/mcp-http.js').handleMcp(req, res, body, mws, DEMO, mMember, mounts)
        .catch(e => { if (!res.headersSent) send(res, 500, { error: e.message }); });
    });
    return undefined;
  }

  // A journal hand-over: the exact file that went to the ledger, at a capability link.
  const jMatch = /^\/journal\/([a-z0-9-]{4,40})\/([a-f0-9]{24})\.csv$/.exec(p);
  if (jMatch && req.method === 'GET') {
    const [, jws, jtok] = jMatch;
    if (!sandboxExists(jws)) return send(res, 404, 'Not found', 'text/plain');
    try {
      const row = wsp.use(jws, () => { try { return H.db().prepare('SELECT id, format, content FROM bridge_export WHERE token = ?').get(jtok) || null; } catch { return null; } });
      if (!row) return send(res, 404, 'Not found', 'text/plain');
      return send(res, 200, row.content, 'text/csv; charset=utf-8', { 'content-disposition': `attachment; filename="saybooks-${row.format}-${row.id}.csv"` });
    } catch (e) { console.error('[journal]', e.message); return send(res, 404, 'Not found', 'text/plain'); }
  }

  // The document link (S-7): a capability to view ONE issued invoice, nothing else. No
  // cookie, no session — the URL is workspace + per-invoice token, both required.
  const docMatch = /^\/doc\/([a-z0-9-]{4,40})\/([a-f0-9]{24})(\.pdf|\/p(\d{1,2})\.png)?$/.exec(p);
  if (docMatch && req.method === 'GET') {
    const [, dws, dtok, ext, pageNo] = docMatch;
    const wantPdf = ext === '.pdf', wantPng = !!pageNo;
    if (!sandboxExists(dws)) return send(res, 404, 'Not found', 'text/plain');
    try {
      // Drafts render too, marked DRAFT — the preview a person sees before the point of no return (S-7).
      const { v, logo } = wsp.use(dws, () => {
        const inv = H.db().prepare('SELECT id FROM solo_invoice WHERE doc_token = ? AND status IN (\'draft\',\'issued\',\'paid\',\'void\')').get(dtok);   // void stays readable, stamped
        if (!inv) return {};
        // Branding, not a fact: the logo is read live, never from the frozen blocks.
        return { v: require('./src/modules/solo/views.js').invoiceView(inv.id), logo: (H.db().prepare('SELECT logo FROM company_profile WHERE id = 1').get() || {}).logo || null };
      });
      if (!v) return send(res, 404, 'Not found', 'text/plain');
      // One renderer: the page shows the PDF's own pages, the .pdf is the file (a draft's is stamped DRAFT).
      const e = await renderedDoc(dws, v, logo);
      if (wantPng) {
        const n = Number(pageNo); if (n < 1 || n > e.pages) return send(res, 404, 'No such page', 'text/plain');
        if (!e.png.has(n)) e.png.set(n, (await rasterizePdf(e.pdf, n, 2)).png);
        return send(res, 200, e.png.get(n), 'image/png', { 'cache-control': 'private, max-age=60' });
      }
      if (wantPdf) return send(res, 200, e.pdf, 'application/pdf', { 'content-disposition': `inline; filename="${v.id}${v.status === 'draft' ? '-draft' : ''}.pdf"` });
      return send(res, 200, renderDocumentPage(v, e.pages), 'text/html; charset=utf-8');
    } catch (e) { console.error('[doc]', e.message); return send(res, 404, 'Not found', 'text/plain'); }
  }

  // A private space's link. Signed out: a door that comes back here after sign-in. Signed in
  // but not a member: say so, never silently open a different space.
  const wsParam = url.searchParams.get('ws');
  if (DEMO && (p === '/app' || p === '/app/') && req.method === 'GET' && auth.enabled() && wsParam && !/^try-/.test(wsParam)) {
    const u = auth.sessionUser(req);
    if (u && users.roleFor(u.id, wsParam)) { /* a member: fall through to the workbench */ }
    else {
      const signedIn = !!u;
      return send(res, signedIn ? 403 : 401, `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Saybooks · a private space</title><link rel="icon" type="image/svg+xml" href="/favicon.svg"><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght,SOFT,WONK@9..144,500..700,100,0&family=Figtree:wght@400;500;600;700;800&display=swap"><link rel="stylesheet" href="/site.css"><style>body{display:flex;min-height:100vh;align-items:center;justify-content:center}.door-wrap{max-width:760px;padding:40px 24px}.door-wrap h1{font-size:clamp(34px,5vw,48px);margin:26px 0 26px}.door-wrap .lede{margin:0 0 30px}.doors{display:grid;grid-template-columns:1fr 1fr;gap:18px}a.door{display:block;text-decoration:none;color:inherit;padding:24px 26px;transition:transform .15s ease,border-color .15s ease}a.door:hover{transform:translateY(-2px);border-color:var(--green);color:inherit}a.door b{display:block;font:600 22px var(--serif);margin-bottom:8px;color:var(--ink)}a.door.in b{color:var(--green)}a.door span{font-size:15.5px;color:var(--ink2)}.back{margin-top:30px;font-size:15px}.back a{color:var(--ink3)}@media(max-width:640px){.doors{grid-template-columns:1fr}}</style></head><body><div class="door-wrap">
  <a class="mark" href="/"><svg width="18" height="21" viewBox="0 0 22 26" fill="none" stroke="#1E7A4C" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M4.5 10a5 5 0 0 1 0 6" opacity=".35"/><path d="M10.5 7a9.5 9.5 0 0 1 0 12" opacity=".65"/><path d="M16.5 3.5a14.5 14.5 0 0 1 0 19"/></svg><span>SAYBOOKS</span></a>
  ${signedIn
    ? `<h1>You're not a member of this space.</h1><p>The link points to a private space that ${u.email} has no role in. Ask its owner for an invitation, or open your own books.</p><a class="btn solid" href="/app">Open my books</a>`
    : `<h1>This link opens a private space.</h1><p class="lede">Sign in with the Google account that has access, and you'll land in it.</p><a class="btn solid" href="/auth/google?ws=${encodeURIComponent(wsParam)}">Sign in with Google</a>`}
  <div class="back"><a href="/">← saybooks.io</a></div>
</div></body></html>`, 'text/html; charset=utf-8');
    }
  }
  if (DEMO && (p === '/app' || p === '/app/') && req.method === 'GET' && url.searchParams.get('notmember')) {
    return send(res, 302, '', 'text/plain', { location: '/app?ws=' + encodeURIComponent(url.searchParams.get('notmember')) });
  }

  // Sign-in-first door: an anonymous FIRST visit to /app gets a choice, never a silent
  // sandbox. Returning visitors (cookie), joins, ?ws links, and ?demo skip straight through.
  if (DEMO && (p === '/app' || p === '/app/') && req.method === 'GET'
      && auth.enabled() && !auth.sessionUser(req)
      && !url.searchParams.get('join') && !url.searchParams.get('ws') && !url.searchParams.has('demo')
      && !/(?:^|;\s*)otc_ws=/.test(req.headers.cookie || '')) {
    return send(res, 200, `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Saybooks · whose books?</title><link rel="icon" type="image/svg+xml" href="/favicon.svg"><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght,SOFT,WONK@9..144,500..700,100,0&family=Figtree:wght@400;500;600;700;800&display=swap"><link rel="stylesheet" href="/site.css"><style>body{display:flex;min-height:100vh;align-items:center;justify-content:center}.door-wrap{max-width:760px;padding:40px 24px}.door-wrap h1{font-size:clamp(34px,5vw,48px);margin:26px 0 26px}.door-wrap .lede{margin:0 0 30px}.doors{display:grid;grid-template-columns:1fr 1fr;gap:18px}a.door{display:block;text-decoration:none;color:inherit;padding:24px 26px;transition:transform .15s ease,border-color .15s ease}a.door:hover{transform:translateY(-2px);border-color:var(--green);color:inherit}a.door b{display:block;font:600 22px var(--serif);margin-bottom:8px;color:var(--ink)}a.door.in b{color:var(--green)}a.door span{font-size:15.5px;color:var(--ink2)}.back{margin-top:30px;font-size:15px}.back a{color:var(--ink3)}@media(max-width:640px){.doors{grid-template-columns:1fr}}</style></head><body><div class="door-wrap">
  <a class="mark" href="/"><svg width="18" height="21" viewBox="0 0 22 26" fill="none" stroke="#1E7A4C" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M4.5 10a5 5 0 0 1 0 6" opacity=".35"/><path d="M10.5 7a9.5 9.5 0 0 1 0 12" opacity=".65"/><path d="M16.5 3.5a14.5 14.5 0 0 1 0 19"/></svg><span>SAYBOOKS</span></a>
  <h1>Whose books are these?</h1>
  <div class="doors">
    <a class="door card in" href="/auth/google"><b>Sign in with Google</b><span>Your own space: named, persistent, private. Invite people by email and mint keys for agents, with every act on the record.</span></a>
    <a class="door card" href="/app?demo=1"><b>Try the demo</b><span>A private sandbox with example books, swept after 24 hours. No account needed, and if you sign in later, you keep it.</span></a>
  </div>
  <div class="back"><a href="/">← saybooks.io</a></div>
</div></body></html>`, 'text/html; charset=utf-8');
  }

  let entry;
  try { entry = entryOf(req, url, req.method === 'GET' && p === '/api/registry'); }
  catch (e) { return send(res, e.status || 500, { error: e.message }); }
  const ws = entry.ws, member = entry.member;
  if (!ws && p.startsWith('/api')) {
    return send(res, 401, { error: 'no active books — open https://saybooks.io/app to start' });
  }
  const cookie = !ws ? {} : { 'set-cookie': entry.user
    ? `sb_space=${entry.spaceCookie}; Path=/; SameSite=Lax; Max-Age=${180 * 86400}`
    : `otc_ws=${entry.cookie || ws}; Path=/; SameSite=Lax` };

  try {
    // The whole UI contract: the command specs, plus enough master data for the lookups.
    if (req.method === 'GET' && p === '/api/registry') {
      // The "opened the app" event — a JS-executing browser bootstrapping the SPA.
      if (DEMO && /^try-/.test(ws) && !users.isOwnedSpace(ws)) require('./src/telemetry.js').record(ws, 'read');
      const mounts = mountsFor(ws);
      return wsp.use(ws, () => send(res, 200, {
        workspace: ws,
        demo: DEMO,
        auth_enabled: DEMO && auth.enabled(),
        user: entry.user ? { name: entry.user.name, email: entry.user.email, picture: entry.user.picture } : null,
        space: entry.user ? (users.spaceOf(ws) ? users.spaceOf(ws).display_name : ws) : null,
        spaces: entry.user ? entry.spaces.map(sp => ({ ws: sp.ws, name: sp.display_name, role: sp.role, kind: (users.spaceOf(sp.ws) || {}).kind || null, mounts: users.mountsOf(sp.ws) })) : undefined,
        member: { name: member.name, role: member.role },
        grants: [...(R.ROLE_GRANTS[member.role] || R.ROLE_GRANTS.viewer)],
        workspaces: DEMO ? [ws] : [...new Set([ws, ...wsp.list()])].filter(w => w === ws || !/^(spec-|test-|try-)/.test(w)).sort(),
        doctrine: R.instructions(BASE, { modules: mounts }),
        modules: R.MODULES.filter(m => !mounts || mounts.includes(m.name)).map(m => ({ name: m.name, doctrine: (typeof m.doctrine === 'function' ? m.doctrine(mounts) : m.doctrine || '').trim() })),
        commands: R.formSpec({ modules: mounts }),
        // Presentation bootstrap, not a command: the Orders table's rows. Agents get the
        // same facts through o2c_backorders / core_search / o2c_get_order.
        orders: H.db().prepare(`SELECT o.*, c.name AS customer_name,
            (SELECT COALESCE(SUM(qty*unit_price),0) FROM order_line WHERE order_id = o.id) AS total
          FROM "order" o JOIN customer c ON c.id = o.customer_id ORDER BY o.id DESC`).all(),
        items: H.db().prepare('SELECT * FROM item ORDER BY id').all(),
        solo_invoices: H.db().prepare(`SELECT i.id, i.status, i.total, i.currency, i.issued_at, i.due_at, c.name AS customer_name,
            i.total - COALESCE((SELECT SUM(amount) FROM solo_payment_application WHERE invoice_id = i.id), 0) AS open
          FROM solo_invoice i JOIN customer c ON c.id = i.customer_id ORDER BY i.id DESC`).all()
          .map(r => ({ ...r, total_display: H.money(r.total, r.currency), open_display: H.money(r.open, r.currency) })),
        lookups: {
          customer: H.db().prepare('SELECT id, name AS label FROM customer ORDER BY name').all(),
          item:     H.db().prepare('SELECT id, name AS label FROM item ORDER BY id').all(),
          order:    H.db().prepare('SELECT id, id AS label FROM "order" ORDER BY id DESC').all(),
          quote:    H.db().prepare('SELECT id, id AS label FROM quote ORDER BY id DESC').all(),
          invoice:  H.db().prepare('SELECT id, id AS label FROM invoice ORDER BY id DESC').all(),
          payment:  H.db().prepare('SELECT id, id AS label FROM payment ORDER BY id DESC').all(),
          credit_note: H.db().prepare('SELECT id, id AS label FROM credit_note ORDER BY id DESC').all(),
          account:  H.db().prepare('SELECT id, name AS label FROM account ORDER BY name').all(),
          campaign: H.db().prepare('SELECT id, name AS label FROM campaign ORDER BY status = \'active\' DESC, name').all(),
          p2p_po:   H.db().prepare('SELECT id, id AS label FROM p2p_po ORDER BY id DESC').all(),
          ...(() => { const q = (sql) => { try { return H.db().prepare(sql).all(); } catch { return []; } };   // tables of modules this space may not carry
            return { purch_account: q('SELECT id, name AS label FROM purch_account WHERE closed_on IS NULL ORDER BY id'),
              loan_loan: q('SELECT l.id, a.name AS label FROM loan_loan l JOIN purch_account a ON a.id = l.account_id ORDER BY l.id'),
              purch_bill_series: q("SELECT s.id, v.name || ', ' || s.cadence AS label FROM purch_bill_series s JOIN purch_vendor v ON v.id = s.vendor_id WHERE s.status = 'active' ORDER BY s.id") }; })(),
        },
        areas: R.MODULES.filter(m => m.implements && (!mounts || mounts.includes(m.name))).map(m => m.implements.area),
      }, undefined, cookie));
    }
    // Operator dashboard data — gated to the SAYBOOKS_ADMIN Google account, nobody else.
    if (req.method === 'GET' && p === '/api/admin/stats') {
      if (!isAdmin(req)) return send(res, 403, { error: 'admin only' });
      try {
        // A sandbox somebody claimed by signing in keeps its try- name but is their space now.
        const live = fs.readdirSync(wsp.DATA_DIR).filter(f => /^ws_try-.*\.db$/.test(f)).map(f => f.slice(3, -3)).filter(w => !users.isOwnedSpace(w));
        const born = live.length;
        let used = 0;
        let funnel = { touched: 0, engaged: 0, wrote: 0, agent: 0 };
        let top = [];
        try {
          const tdb = require('./src/telemetry.js').db();
          // In use = somebody stayed (the same test as engaged below), wrote something or connected
          // an agent. Most live sandboxes are a crawler or a scanner that opened a demo link and
          // left within a second (found 2026-12-22: ten of eleven were one scanner in a real browser).
          const usedRow = tdb.prepare(`SELECT (api_calls >= 3 AND (julianday(last_at) - julianday(first_at)) * 86400 >= 30)
            OR writes > 0 OR agent_calls > 0 AS used FROM ws_activity WHERE ws = ?`);
          used = live.filter(w => { const r = usedRow.get(w); return !!(r && r.used); }).length;
          // Engaged = came back for more after the first render: 3+ calls AND 30+ seconds of
          // dwell. A single page load fires up to 3 calls in half a second — that is not engagement.
          funnel = tdb.prepare(`SELECT COUNT(*) touched,
            COALESCE(SUM(api_calls >= 3 AND (julianday(last_at) - julianday(first_at)) * 86400 >= 30),0) engaged,
            COALESCE(SUM(writes > 0),0) wrote, COALESCE(SUM(agent_calls > 0),0) agent FROM ws_activity`).get();
          top = tdb.prepare('SELECT ws, first_at, last_at, api_calls, writes, agent_calls FROM ws_activity ORDER BY api_calls DESC LIMIT 12').all();
        } catch { /* telemetry not born yet */ }
        const udb = users.db();
        // Owned spaces are never in telemetry, by design. Their pulse is the audit trail: the
        // last write and who made it, human or agent, read from each space's own database.
        const pulse = (w) => { try { return wsp.use(w, () => {
          const last = H.db().prepare("SELECT at, actor, actor_kind, command FROM command_log WHERE ok = 1 ORDER BY id DESC LIMIT 1").get() || null;
          const c = H.db().prepare("SELECT COUNT(*) n, SUM(actor_kind = 'agent') agent FROM command_log WHERE ok = 1").get();
          return { last_write_at: last ? last.at : null, last_actor: last ? last.actor : null, last_actor_kind: last ? last.actor_kind : null, last_command: last ? last.command : null, writes: c.n, agent_writes: c.agent || 0 };
        }); } catch { return {}; } };
        const allUsers = udb.prepare('SELECT id, email, name, created_at FROM user ORDER BY created_at DESC LIMIT 100').all()
          .map(u2 => ({ ...u2, spaces: udb.prepare('SELECT ws, display_name, kind, created_at FROM space WHERE owner_user_id = ? ORDER BY created_at').all(u2.id)
            .map(s => ({ ...s, channel: users.channelOf(users.acquisitionOf(s.ws)), ...pulse(s.ws) })) }));
        const topWithSource = (rows) => rows.map(t => ({ ...t, channel: users.channelOf(users.acquisitionOf(t.ws)) }));
        const huntSpaces = udb.prepare("SELECT COUNT(*) n FROM space WHERE kind = 'hunt'").get().n;
        let metrics = [];
        try {
          metrics = fs.readFileSync(path.join(wsp.DATA_DIR, 'metrics.csv'), 'utf8').split('\n')
            .filter(l => /^\d{4}-/.test(l)).map(l => { const [t2, n2] = l.split(','); return [t2, Number(n2)]; });
        } catch { /* no metrics yet */ }
        return send(res, 200, {
          as_of: new Date().toISOString(),
          funnel: { live_sandboxes_under_24h: born, live_sandboxes_in_use: used, opened_app: funnel.touched, engaged_3plus_calls: funnel.engaged,
            wrote_something: funnel.wrote, agent_connected: funnel.agent,
            google_sign_ins: allUsers.length, hunt_spaces: huntSpaces },
          users: allUsers, top_active: topWithSource(top), metrics, by_channel: users.acquisitionSummary(),
          notes: ['acquisition source recorded from 2026-09-05 (first-touch cookie: referrer host, landing path, utm); earlier rows show as unknown',
            'telemetry starts 2026-08-26; earlier sandboxes show as untouched',
            'birth counts before the 2026-08-26 mint-gate fix are scanner-noise-dominated',
            'a live sandbox is in use when its visitor stayed 30 seconds over 3 or more calls, wrote something or connected an agent; the others are mostly crawlers and scanners that open a demo link and leave',
            'sign-ins include the founder'],
        });
      } catch (e) { return send(res, 500, { error: e.message }); }
    }

    // The whole workspace as one JSON document — every table, audit log included. Owner only.
    // "Your data is yours" is a claim; this is the mechanism.
    if (req.method === 'GET' && p === '/api/export') {
      if (member.role !== 'owner') return send(res, 403, { error: 'export is owner-only' });
      return wsp.use(ws, () => {
        const db2 = H.db();
        const tables = db2.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(t => t.name);
        const dump = { exported_at: new Date().toISOString(), workspace: ws, tables: {} };
        for (const t2 of tables) dump.tables[t2] = db2.prepare(`SELECT * FROM "${t2}"`).all();
        return send(res, 200, JSON.stringify(dump, null, 1), 'application/json; charset=utf-8',
          { 'content-disposition': `attachment; filename="saybooks-export-${ws}-${new Date().toISOString().slice(0, 10)}.json"` });
      });
    }
    // Bring books in from an export: the other half of /api/export, so books move between
    // saybooks.io and a Mac in either direction. Hosted: always into a NEW space the person
    // owns. Local: into the named books (?ws=, hostel's are "main") when they are empty.
    if (req.method === 'POST' && p === '/api/space/import' && (!DEMO || entry.user)) {
      const chunks = []; let size = 0, over = false;
      req.on('data', c => { size += c.length; if (size > 80 * 1024 * 1024) over = true; else chunks.push(c); });
      req.on('end', () => {
        if (over) return send(res, 413, { error: 'That export is over 80 MB, which is more than this door takes. Write to hello@saybooks.io and we will move it with you.' });
        let dump; try { dump = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, { error: 'That file is not JSON. Use the file that "Export these books" gives you.' }); }
        const RS = require('./src/restore.js');
        try {
          if (DEMO) {
            const used = RS.modulesUsed(dump, R.MODULES);
            const mounts = used.length ? used : R.MODULES.map(m => m.name).filter(m => m !== 'core');
            const kind = kindOf(mounts);
            const name = String(url.searchParams.get('name') || `${dump.workspace || 'Imported'} books`).trim().slice(0, 60);
            const sp = users.createSpace(entry.user.id, name, undefined, kind, mounts);
            try { const out = RS.restoreInto(sp.ws, dump, entry.user.email || entry.user.name || 'owner'); return send(res, 200, { ws: sp.ws, name: sp.display_name, mounts, ...out }); }
            catch (e) { try { users.deleteSpace(sp.ws, entry.user.id); } catch {} try { wsp.destroy(sp.ws); } catch {} throw e; }
          }
          const out = RS.restoreInto(ws, dump, member.name);
          return send(res, 200, { ws, ...out });
        } catch (e) { return send(res, e.status || 500, { error: e.message }); }
      });
      return undefined;
    }
    // Permanent space deletion — the other half of "your data is yours". Owner only, and the
    // workspace database, capability tokens, and space rows all go together.
    if (req.method === 'POST' && p === '/api/space/delete' && entry.user) {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        let body; try { body = JSON.parse(raw || '{}'); } catch { return send(res, 400, { error: 'bad json' }); }
        const target = String(body.ws || '');
        if (!users.spaceOf(target)) return send(res, 404, { error: 'not a space' });
        if (!users.deleteSpace(target, entry.user.id)) return send(res, 403, { error: 'only the owner can delete a space' });
        try { wsp.destroy(target); } catch (e) { console.error('space delete: db removal failed:', e.message); }
        members.purge(target);
        return send(res, 200, { ok: true, deleted: target }, undefined,
          { 'set-cookie': 'sb_space=; Path=/; Max-Age=0' });
      });
      return undefined;
    }
    if (req.method === 'GET' && p === '/api/space/summary') {
      // What is in THIS space, by module — the sandbox's Home and the signed-in cards share it.
      if (!entry.ws) return send(res, 401, { error: 'no space' });
      return send(res, 200, spaceSummary({ ws: entry.ws, display_name: (entry.user && (entry.spaces.find(x => x.ws === entry.ws) || {}).display_name) || entry.ws, role: entry.member.role }), 'application/json; charset=utf-8', { 'cache-control': 'no-store' });
    }
    if (req.method === 'POST' && p === '/api/space/create' && entry.user) {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        let body; try { body = JSON.parse(raw || '{}'); } catch { return send(res, 400, { error: 'bad json' }); }
        const name = String(body.name || '').trim().slice(0, 60);
        if (!name) return send(res, 400, { error: 'a space needs a name' });
        // Modules are chosen at birth. Kind follows: one of the free-door modules alone keeps its door.
        const known = R.MODULES.map(m => m.name).filter(m => m !== 'core');
        let mounts = Array.isArray(body.mounts) ? [...new Set(body.mounts.map(String).filter(m => known.includes(m)))] : null;
        if (mounts && !mounts.length) return send(res, 400, { error: 'pick at least one module' });
        const kind = kindOf(mounts);
        const sp = users.createSpace(entry.user.id, name, undefined, kind, mounts);
        wsp.dbFor(sp.ws);
        if (body.sample) {
          const set = mounts || known;
          const story = set.length === 1 && set[0] === 'jobhunt' ? 'hunttry' : set.length === 1 && set[0] === 'solo' ? 'solotry' : set.every(m => ['purchases', 'loans'].includes(m)) ? 'hometry' : 'try';
          try { require('./src/fixtures.js').load(story, sp.ws, { mounts: set }); } catch (e) { console.error('[space/create] sample:', e.message); }
        }
        users.recordAcquisition(sp.ws, 'space', users.parseSrcCookie(req.headers.cookie));
        return send(res, 200, { ws: sp.ws, name: sp.display_name, mounts: mounts || known, kind });
      });
      return undefined;
    }

    // The spec, as a live object: status from the last full run, acts from the implements
    // map, scenarios with their step-by-step evidence.
    // Public, linkable spec pages: the curated spec, its acts and invariants, the scenarios,
    // and the last conformance run. The specs are the proof of the positioning; hiding them
    // inside the demo app wasted them.
    if (req.method === 'GET' && /^\/specs(\/[a-z0-9]+)?\/?$/.test(p)) {
      const area = (p.split('/')[2] || '').replace(/\/$/, '');
      // Public, same bytes for everyone: cached like the other public pages, not no-store.
      try { return send(res, 200, require('./src/specpage.js').render(area || null), 'text/html; charset=utf-8', { 'cache-control': 'public, max-age=300, stale-while-revalidate=86400' }); }
      catch (e) { return send(res, 404, 'Not found', 'text/plain'); }
    }
    if (req.method === 'GET' && p === '/api/spec') {
      const area = url.searchParams.get('area') || 'o2c';
      return send(res, 200, { report: C.lastReport(area), spec: C.specOf(area) });
    }
    // The walkthrough: the step list (with args already translated to command arguments)
    // for the UI to render as filled forms, and one-step execution with ordering enforced.
    if (req.method === 'GET' && p === '/api/spec/plan') {
      try { return send(res, 200, C.walkPlan(url.searchParams.get('area') || 'o2c', url.searchParams.get('file'))); }
      catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (req.method === 'POST' && p === '/api/spec/walk') {
      const area = url.searchParams.get('area') || 'o2c';
      const file = url.searchParams.get('file');
      const step = Number(url.searchParams.get('step') || 0);
      const walkWs = `${ws}-walk`.slice(0, 41);
      const expected = walks.get(walkWs) ?? 0;
      if (step !== 0 && step !== expected) {
        return send(res, 409, { error: `walkthrough is at step ${expected}; restart from 0 or continue in order` });
      }
      try {
        const result = C.walkStep(area, file, step, walkWs, { actor: DEMO ? 'visitor' : (process.env.USER || 'operator') });
        walks.set(walkWs, step + 1);
        if (result.done) walks.delete(walkWs);
        return send(res, 200, result);
      } catch (e) { return send(res, 400, { error: e.message }); }
    }
    // Replay one scenario live, right now, in its scratch workspace. This is the teaching
    // surface: the response is every step — act, command, args, doctrine, what came back.
    if (req.method === 'POST' && p === '/api/spec/replay') {
      const area = url.searchParams.get('area') || 'o2c';
      const file = url.searchParams.get('file');
      try {
        const result = C.runScenario(area, file, { actor: DEMO ? 'visitor' : (process.env.USER || 'operator'),
          wsSuffix: DEMO ? `-${crypto.randomBytes(3).toString('hex')}` : '' });
        if (!DEMO) C.runArea(area, { actor: process.env.USER || 'operator' });   // refresh persisted evidence
        else wsp.destroy(result.workspace);                                      // demo scratch: replay, show, discard
        return send(res, 200, result);
      } catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (req.method === 'GET' && p === '/api/next-actions') {
      return wsp.use(ws, () => {
        try {
          const na = R.nextActions(url.searchParams.get('type'), url.searchParams.get('id'), member.role);
          const m = mountsFor(ws);   // a solo space never offers an o2c button it cannot run
          if (m) na.actions = na.actions.filter(a => !R.byName[a.command] || m.includes(R.byName[a.command].module));
          return send(res, 200, na);
        }
        catch (e) { return send(res, 400, { error: e.message }); }
      });
    }

    // One endpoint for every command. The UI cannot reach a handler any other way than the
    // agent does, which is the point — one choke point, one log, one set of rules.
    if (req.method === 'POST' && p.startsWith('/api/cmd/')) {
      const name = p.slice('/api/cmd/'.length);
      if (!R.byName[name]) return send(res, 404, { error: `unknown command ${name}` });
      const cmdMounts = mountsFor(ws);
      if (cmdMounts && !cmdMounts.includes(R.byName[name].module)) return send(res, 404, { error: `unknown command ${name}` });
      let raw = '';
      req.on('data', c => { raw += c; if (raw.length > 4e6) req.destroy(); });
      req.on('end', async () => {
        let body;
        try { body = raw ? JSON.parse(raw) : {}; } catch { return send(res, 400, { error: 'invalid JSON body' }); }
        const { _reason, ...args } = body;
        if (DEMO && /^try-/.test(ws) && !users.isOwnedSpace(ws)) {
          require('./src/telemetry.js').record(ws, R.byName[name].intent === 'read' ? 'read' : 'write');
        }
        try {
          const result = await R.execute(name, await R.prepare(name, args), {
            workspace: ws, actor: member.name, actor_kind: 'human', role: member.role,
            session: `workbench-${ws}`, reason: _reason,
          });
          // Binary attachments are for agents; the workbench has the links. Report what was rendered, not the bytes.
          if (result && result._attachments) {
            const { _attachments, ...rest } = result;
            rest.attachments = _attachments.map(x => ({ kind: x.kind, mime: x.mime, name: x.name, ...(x.data ? { bytes: Math.floor(x.data.length * 3 / 4) } : { uri: x.uri }) }));
            return send(res, 200, { ok: true, result: rest });
          }
          return send(res, 200, { ok: true, result });
        } catch (e) {
          return send(res, 400, { ok: false, error: e.message });
        }
      });
      return undefined;
    }
  } catch (e) {
    return send(res, 500, { error: e.message });
  }

  // What this server is, for a host that bundles a copy and wants to know when it is stale.
  // VERSION is written when the source is packaged for deployment; a checkout reads git.
  if (req.method === 'GET' && p === '/version.json') {
    let v = null;
    try { v = JSON.parse(fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8')); } catch { /* not a packaged build */ }
    if (!v) { try { const head = fs.readFileSync(path.join(__dirname, '.git', 'HEAD'), 'utf8').trim(); const ref = head.startsWith('ref:') ? fs.readFileSync(path.join(__dirname, '.git', head.slice(5)), 'utf8').trim() : head; v = { commit: ref.slice(0, 12), date: null }; } catch { v = { commit: null, date: null }; } }
    return send(res, 200, { name: 'saybooks', commit: v.commit, date: v.date, min_app_version: '0.2' }, 'application/json; charset=utf-8', { 'cache-control': 'public, max-age=300' });
  }
  // Downloads live on the data volume, not in the image: a 73 MB app is not source. Streamed,
  // with a length, from DATA_DIR/downloads. The version file beside it is what the app polls.
  if (req.method === 'GET' && /^\/hostel\/(hostel-[0-9.]+\.zip|version\.json)$/.test(p)) {
    const name = p.slice('/hostel/'.length);
    const full = path.join(wsp.DATA_DIR, 'downloads', name === 'version.json' ? 'hostel-version.json' : name);
    if (!fs.existsSync(full)) return send(res, 404, { error: 'not here yet' });
    const st = fs.statSync(full);
    res.writeHead(200, { 'content-type': name.endsWith('.zip') ? 'application/zip' : 'application/json; charset=utf-8', 'content-length': st.size,
      'cache-control': name.endsWith('.zip') ? 'public, max-age=86400' : 'public, max-age=300',
      ...(name.endsWith('.zip') ? { 'content-disposition': `attachment; filename="${name}"` } : {}) });
    fs.createReadStream(full).pipe(res); return undefined;
  }
  // Start in an assistant: a new chat with the first steps typed in (src/startlinks.js).
  if (req.method === 'GET' && START[p]) {
    res.writeHead(302, { location: START[p], 'cache-control': 'no-store', 'x-robots-tag': 'noindex' }); return res.end();
  }

  if (req.method === 'GET') {
    // In demo mode the root is the landing page and the workbench lives at /app;
    // locally the root stays the workbench.
    const file = p === '/' ? (DEMO ? 'landing.html' : 'index.html')
               : (p === '/app' || p === '/app/') ? 'index.html'
               : (p === '/hunt' || p === '/hunt/') ? 'hunt.html'
               : (p === '/personal' || p === '/personal/') ? 'personal.html'
               : (p === '/solo' || p === '/solo/') ? 'solo.html'
               : (p === '/admin' || p === '/admin/') ? 'admin.html'
               : (p === '/privacy' || p === '/privacy/') ? 'privacy.html'
               : (p === '/terms' || p === '/terms/') ? 'terms.html'
               : (p === '/support' || p === '/support/') ? 'support.html'
               : (p === '/docs' || p === '/docs/') ? 'docs.html'
               : (p === '/about' || p === '/about/') ? 'about.html'
               : (p === '/hostel' || p === '/hostel/') ? 'hostel.html'
               : (p === '/notes' || p === '/notes/') ? 'notes.html'
               : (p === '/notes/local-models' || p === '/notes/local-models/') ? 'notes-local-models.html'
               : /^\/notes\/(bookkeeping-with-claude|mortgage-and-car-loan|job-search-tracker)\/?$/.test(p) ? `notes-${p.split('/')[2]}.html`
               // Unlinked pages: a real session published for one reader. Never indexed, never in the sitemap.
               : /^\/session\/harborline\/?$/.test(p) ? 'session-harborline.html'
               : path.basename(p);
    const full = path.join(UI, file);
    if (full.startsWith(UI) && fs.existsSync(full) && fs.statSync(full).isFile()) {
      const MIME = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
                     '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.ico': 'image/x-icon',
                     '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.mp4': 'video/mp4' };
      // The social card may be cached hard; everything else stays no-store.
      const headers = /\.(png|jpg|mp4)$/.test(full) ? { 'cache-control': 'public, max-age=86400' } : {};
      // Public pages are the same bytes for everyone: let a crawler and a browser keep them a
      // few minutes. The workbench is somebody's books and stays no-store.
      const PUBLIC_PAGES = ['landing.html', 'solo.html', 'hunt.html', 'docs.html', 'about.html', 'privacy.html', 'terms.html', 'support.html', 'notes.html', 'notes-local-models.html', 'notes-bookkeeping-with-claude.html', 'notes-mortgage-and-car-loan.html', 'notes-job-search-tracker.html', 'hostel.html'];
      if (PUBLIC_PAGES.includes(file)) headers['cache-control'] = 'public, max-age=300, stale-while-revalidate=86400';
      // The workbench is a person's books, never a search result: crawlable (so the directive is seen), indexed never.
      if (file === 'index.html' || file === 'admin.html' || file.startsWith('session-')) headers['x-robots-tag'] = 'noindex, nofollow';
      return send(res, 200, fs.readFileSync(full), MIME[path.extname(full)] || 'application/octet-stream', headers);
    }
  }
  return send(res, 404, { error: 'not found' });
});

// Conformance evidence self-heals at boot: the data volume can shadow anything baked into
// the image, and a Spec tab with report:null is a broken shop window. ~1s per area, once.
// SAYBOOKS_CONFORMANCE=0 skips it: a host that bundles this server for one person's books has
// no Spec tab to keep honest, and the scratch ws_spec-*.db files would land in their folder.
for (const m of process.env.SAYBOOKS_CONFORMANCE === '0' ? [] : R.MODULES.filter(m => m.implements)) {
  const area = m.implements.area;
  const prior = C.lastReport(area);
  // Rerun when anything moved: the version, the scenario set, or the acts. A Spec tab showing
  // last month's run is worse than none — it is a claim that is no longer true.
  const drifted = prior && (prior.spec !== m.implements.spec
    || (prior.scenarios || []).length !== C.scenarioCount(area)
    || (prior.acts || []).length !== C.actCount(area));
  if (!prior || drifted) {
    try { C.runArea(area, { actor: 'startup' }); console.log(`conformance evidence generated for ${area}`); }
    catch (e) { console.error(`conformance ${area} failed at startup:`, e.message); }
  }
}

server.listen(PORT, HOST, () => {
  console.log(`${DEMO ? 'Saybooks demo' : 'Saybooks workbench'} → http://${HOST}:${PORT}   (workspaces in ${wsp.DATA_DIR})`);
});
