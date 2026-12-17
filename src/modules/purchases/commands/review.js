'use strict';
const { defineCommand, f, Rejected } = require('../../../registry.js');
const H = require('../../../db.js');
const V = require('../views.js');

/** A wrong transaction id, refused in a way the caller can act on: the shape ids take here,
    the range this space holds, and the id they probably meant when only the padding is off.
    Models copy their own earlier guesses ("T-001") rather than the id a result just handed
    them; a refusal that only says "does not exist" leaves them guessing again. */
function needTx(id, where = '') {
  const t = H.get('purch_transaction', id);
  if (t) return t;
  const db = H.db();
  const m = /^t-0*(\d+)$/i.exec(String(id || '').trim());
  const meant = m ? db.prepare('SELECT id FROM purch_transaction WHERE id = ?').get(`T-${String(m[1]).padStart(4, '0')}`) : null;
  const range = db.prepare('SELECT MIN(id) lo, MAX(id) hi, COUNT(*) n FROM purch_transaction').get();
  const hint = meant ? ` Did you mean ${meant.id}? Ids are four digits.`
    : range.n ? ` Ids here run ${range.lo} to ${range.hi}, four digits, as the import result lists them.` : ' No statement has been imported yet.';
  throw new Rejected(`${where}transaction ${id} does not exist.${hint}`);
}

/** A row matched to a payment in the bank reconciliation is money already recorded here; reviewing it again would count it twice. */
function notMatched(t, where = '') {
  const rb = V.reimbursementOf(t.id);
  if (rb) throw new Rejected(`${where}${t.id} (${t.description}) is part of reimbursement ${rb}. Unlink it there first if that is wrong.`);
  const rf = V.activeRefunds().find(r => r.refund_tx === t.id);
  if (rf) throw new Rejected(`${where}${t.id} (${t.description}) is linked as a refund of ${rf.purchase_tx} (${rf.id}). Unlink it first (purch_unlink_refund) if that is wrong.`);
  const pr = V.pairIndex().get(t.id);
  if (pr) throw new Rejected(`${where}${t.id} (${t.description}) is one side of transfer ${pr.pair.id}, between two of your accounts. Unpair it first (purch_unpair_transfer) if the pairing is wrong.`);
  const held = V.matchedRows().get(t.id);
  if (held) throw new Rejected(`${where}${t.id} (${t.description}) is matched to ${held}, so it is already in the books. Unmatch it there first if the match is wrong.`);
}

const STATUSES = ['purchase', 'recurring', 'transfer', 'income', 'fee', 'ignored'];
const SPENDING = new Set(['purchase', 'recurring']);
const CADENCES = ['weekly', 'monthly', 'yearly'];

/** Find or create a vendor by proper name; the description becomes its alias, applied to every unassigned row spelt that way. */
function nameVendor(db, at, t, name) {
  let v = db.prepare('SELECT * FROM purch_vendor WHERE name = ? COLLATE NOCASE').get(name);
  if (!v) { const id = H.nextId('V', 'purch_vendor'); db.prepare('INSERT INTO purch_vendor (id,name,created_at) VALUES (?,?,?)').run(id, name, at); v = { id, name }; }
  db.prepare('INSERT OR REPLACE INTO purch_vendor_alias (alias, vendor_id) VALUES (?,?)').run(t.description, v.id);
  const applied = db.prepare('UPDATE purch_transaction SET vendor_id = ? WHERE vendor_id IS NULL AND lower(description) = lower(?)').run(v.id, t.description).changes;
  db.prepare('UPDATE purch_transaction SET vendor_id = ? WHERE id = ?').run(v.id, t.id);
  return { vendor: v, applied };
}
/** A row reviewed as recurring declares the vendor's subscription when none is active (P-6: the person said it recurs). */
function ensureSubscription(db, at, t, vendorId, cadence) {
  // One vendor may carry several plans (a monthly fee and a yearly one): a subscription is the
  // vendor + currency + cadence + an amount within tolerance, not the vendor alone.
  const cad = cadence || 'monthly';
  const have = db.prepare("SELECT id, amount, tolerance_bp FROM purch_subscription WHERE vendor_id = ? AND currency = ? AND cadence = ? AND status = 'active'").all(vendorId, t.currency, cad)
    .find(s => Math.abs(-t.amount - s.amount) <= Math.round(s.amount * (s.tolerance_bp || 0) / 10000));
  if (have) return { id: have.id, declared: false };
  const first = db.prepare('SELECT MIN(date) d FROM purch_transaction WHERE vendor_id = ? AND currency = ? AND amount < 0 AND ABS(-amount - ?) <= ?').get(vendorId, t.currency, -t.amount, Math.round(-t.amount * 0.1)).d || t.date;
  const id = H.nextId('SUB', 'purch_subscription');
  db.prepare('INSERT INTO purch_subscription (id,vendor_id,cadence,amount,currency,tolerance_bp,start,status,created_at,updated_at) VALUES (?,?,?,?,?,1000,?,?,?,?)')
    .run(id, vendorId, cadence || 'monthly', -t.amount, t.currency, first, 'active', at, at);
  return { id, declared: true };
}
/**
 * P-29: what a review does to a row's tax, checked before anything is written. Undefined keeps it
 * (and where it came from); null clears it (the row no longer carries tax: not spending any more, or
 * a work expense someone pays back); a number sets it. A split row's tax is its parts' and is changed
 * by splitting again. The same figure sent back, as a form does, changes nothing and is not re-checked.
 */
function taxAfter(t, status, tax, reimbursable, where = '') {
  const clear = t.tax == null ? undefined : null;
  if (!(V.TAXED.has(status) && t.amount < 0)) {
    if (tax) throw new Rejected(`${where}${t.id} is ${t.amount >= 0 ? 'money in' : `reviewed as ${status}`}; tax is claimed only on money out reviewed as a purchase, recurring or fee.`);
    return clear;
  }
  const block = V.taxBlock(t, status, reimbursable);
  if (block) { if (tax) throw new Rejected(`${where}${block} Leave tax out.`); return clear; }
  if (tax == null || tax === t.tax) return undefined;
  const legs = V.splitsOf(t.id);
  if (legs.length) {
    const parts = legs.reduce((n, l) => n + (l.tax || 0), 0);
    if (tax !== parts) throw new Rejected(`${where}${t.id} is split; its tax is its parts' (${H.money(parts, t.currency)}). Split it again with each part's tax.`);
    return tax;   // the same figure, now said out loud
  }
  return V.checkTax(tax, -t.amount, t.currency, `${where}${t.id}`);
}
const setTax = (db, id, tax) => { if (tax !== undefined) db.prepare('UPDATE purch_transaction SET tax = ?, tax_from = ? WHERE id = ?').run(tax, tax == null ? null : 'review', id); };

const checkSign = (t, status) => {
  if (SPENDING.has(status) && t.amount > 0) throw new Rejected(`${t.id} is money in (${H.money(t.amount, t.currency)}); ${status} is spending. Income, transfer or ignored?`);
  if (status === 'income' && t.amount < 0) throw new Rejected(`${t.id} is spending (${H.money(t.amount, t.currency)}); income is money in.`);
};

defineCommand({
  name: 'purch_review_transaction',
  permission: 'cash.write',
  title: 'Review', group: 'Purchases', subject: 'purch_transaction',
  summary: 'Say what a row is — purchase, recurring, transfer, income, fee, ignored — with a category, a vendor and a reason. Amount and date never change.',
  doctrine: `A reasoned act (P-5). Read purch_vocabulary first and propose from the person's own
categories and vendors. purchase is one-off spending; recurring is spending that repeats
(rent, streaming, insurance) — name the vendor and the subscription is declared for you, then
confirmed month by month (P-6). A transfer is money moving between the person's own accounts
(card payoffs, brokerage, savings, an owner draw): give it a category saying WHERE it went, so
the ledger's bank balance still ties to the statement. Leave that blank only when the money is
already recorded elsewhere in these books, such as a client payment against an invoice you
issued; those rows are then listed as not posted rather than counted twice. A fee is the bank's
charge; income is money in; ignored is a row that is not theirs to track. Never alter the amount or the date — a wrong row means a
wrong source, re-read and re-imported.

A business registered for GST or VAT claims back the tax inside what it buys (purch_vocabulary
says whether it is registered): pass tax, the tax the supplier's invoice or receipt prints, or 0
when it prints none. Never work it out from the rate; a row whose tax nobody has seen stays
without it, and the tax return names it. The category then carries the rest.`,
  effects: ['status, category, vendor, note recorded', 'subscription declared for a recurring row with a vendor'],
  guardless: true,   // any row may be re-reviewed; the sign checks live in the handler with their reasons
  args: {
    transaction_id: { ...f.text('The row, e.g. T-0012.'), required: true },
    status: { ...f.pick(STATUSES, 'What it is.'), required: true },
    category: f.text('The person\'s own word for it (groceries, software, travel). Empty beats guessed.'),
    vendor: f.text('The vendor\'s proper name; the row\'s description becomes its alias. Required for recurring.'),
    cadence: f.pick(CADENCES, 'For recurring: how often. Defaults to monthly.'),
    note: f.note('Anything the person said about it.'),
    reason: f.text('Why — part of the record.'),
    reimbursable_by: f.text('A work expense someone pays back: who ("Acme Corp, expenses"). Clear it with an empty value.'),
    claim_ref: f.text('The expense report or claim it went on, if any.'),
    tax: f.money('For a business registered for GST or VAT: the tax inside this row, as the supplier\'s invoice or receipt prints it; 0 when it prints none. Never worked out from the rate.'),
  },
  handler(a, { db, at }) {
    const t = needTx(a.transaction_id);
    notMatched(t);
    checkSign(t, a.status);
    if (a.status === 'recurring' && !(a.vendor && a.vendor.trim()) && !t.vendor_id) throw new Rejected(`${t.id} (${t.description}): a recurring charge needs its vendor named, so the subscription can be declared and confirmed. Pass vendor, the shop's name as a person would say it.`);
    const reimb = a.reimbursable_by !== undefined ? (a.reimbursable_by ? String(a.reimbursable_by).trim() : null) : t.reimbursable_by;
    const tax = taxAfter(t, a.status, a.tax, reimb);
    db.prepare('UPDATE purch_transaction SET status = ?, category = COALESCE(?, category), note = COALESCE(?, note), reviewed_at = ? WHERE id = ?')
      .run(a.status, a.category ? a.category.trim() : null, a.note || null, at, t.id);
    if (a.reimbursable_by !== undefined || a.claim_ref !== undefined) {   // P-27: waiting to be paid back
      if (a.reimbursable_by && !['purchase', 'recurring'].includes(a.status)) throw new Rejected(`Only spending is paid back; ${t.id} is reviewed as ${a.status}.`);
      db.prepare('UPDATE purch_transaction SET reimbursable_by = ?, claim_ref = ? WHERE id = ?').run(a.reimbursable_by ? String(a.reimbursable_by).trim() : (a.reimbursable_by === '' ? null : t.reimbursable_by), a.claim_ref !== undefined ? (a.claim_ref || null) : t.claim_ref, t.id);
    }
    setTax(db, t.id, tax);
    let sub = null;
    if (a.vendor && a.vendor.trim()) nameVendor(db, at, t, a.vendor.trim());
    if (a.status === 'recurring') sub = ensureSubscription(db, at, t, H.get('purch_transaction', t.id).vendor_id, a.cadence);
    return { ...V.transactionView(t.id), subscription: sub ? sub.id : null, subscription_declared: !!(sub && sub.declared) };
  },
});

defineCommand({
  name: 'purch_set_vendor',
  permission: 'cash.write',
  title: 'Name the vendor', group: 'Purchases', subject: 'purch_transaction',
  summary: 'Name the shop behind a row once; its statement spelling becomes an alias for every later row.',
  doctrine: 'One vendor, many spellings. The alias is the description as printed; pass it (or let it default to the row\'s description) so the next statement names the shop by itself.',
  effects: ['vendor created if new', 'alias recorded', 'vendor set on every unassigned row with that description'],
  guardless: true,   // naming a shop is always allowed
  args: {
    transaction_id: { ...f.text('The row.'), required: true },
    vendor: { ...f.text('The vendor\'s proper name (Netflix, Countdown).'), required: true },
    alias: f.text('The statement spelling to remember. Defaults to the row\'s description.'),
    reason: f.text('Why — optional.'),
  },
  handler(a, { db, at }) {
    const t = needTx(a.transaction_id);
    const name = a.vendor.trim(); if (!name) throw new Rejected('A vendor needs a name.');
    let v = db.prepare('SELECT * FROM purch_vendor WHERE name = ? COLLATE NOCASE').get(name);
    if (!v) { const id = H.nextId('V', 'purch_vendor'); db.prepare('INSERT INTO purch_vendor (id,name,created_at) VALUES (?,?,?)').run(id, name, at); v = { id, name }; }
    const alias = (a.alias || t.description).trim();
    db.prepare('INSERT OR REPLACE INTO purch_vendor_alias (alias, vendor_id) VALUES (?,?)').run(alias, v.id);
    const applied = db.prepare('UPDATE purch_transaction SET vendor_id = ? WHERE vendor_id IS NULL AND lower(description) = lower(?)').run(v.id, alias).changes;
    db.prepare('UPDATE purch_transaction SET vendor_id = ? WHERE id = ?').run(v.id, t.id);
    return { ...V.transactionView(t.id), vendor_id: v.id, alias, applied_to: applied };
  },
});

defineCommand({
  name: 'purch_rename_category',
  permission: 'cash.write',
  title: 'Rename category', group: 'Purchases', subject: 'purch_transaction', scope: 'collection',
  summary: 'Change a category word on every row that carries it, in one act.',
  doctrine: 'Categories are the person\'s words; when the word changes, every row follows in one reasoned act rather than a re-review. Renaming onto an existing word merges the two.',
  effects: ['category replaced on every row that carried it'],
  args: { from: { ...f.text('The word as it is now.'), required: true }, to: { ...f.text('The word it becomes.'), required: true }, reason: f.text('Why.') },
  handler(a, { db }) {
    const to = a.to.trim(); if (!to) throw new Rejected('The new word cannot be empty.');
    const n = db.prepare('UPDATE purch_transaction SET category = ? WHERE category = ? COLLATE NOCASE').run(to, a.from.trim()).changes;
    if (!n) throw new Rejected(`No row carries the category "${a.from}".`);
    return { from: a.from, to, rows: n };
  },
});

const REVIEW_ROW = {
  transaction_id: { ...f.text('The row, e.g. T-0012.'), required: true },
  status: { ...f.pick(STATUSES, 'What it is.'), required: true },
  category: f.text('The person\'s word for it. Empty beats guessed.'),
  vendor: f.text('The vendor\'s proper name; the row\'s description becomes its alias. Required for recurring.'),
  cadence: f.pick(CADENCES, 'For recurring: how often. Defaults to monthly.'),
  note: f.text('Anything the person said about it.'),
  tax: f.money('For a registered business: the tax inside the row as the invoice or receipt prints it; 0 for none.'),
};

defineCommand({
  name: 'purch_review_batch',
  permission: 'cash.write',
  title: 'Review many', group: 'Purchases', subject: 'purch_transaction', scope: 'collection',
  summary: 'Review a whole statement in one act: status, category and vendor per row, one reason. Checked whole; refused whole.',
  doctrine: `READ purch_vocabulary FIRST: it holds the statuses and what they mean, and the
person's own categories and vendors, which are the words to use. Propose a status, a category
and a vendor for every row, show the person the whole table, and write nothing until they have
answered. Then write it all in one act with their confirmation as the reason.

Every row marked recurring must carry its vendor (the shop's name, e.g. "Adobe"): naming it is
what declares the subscription. A transfer's category is where the money went or came from
(checking, savings, the card being paid). Every row is validated before any is written, and
the batch is refused whole with the row and the fix named; a row you cannot name stays out of
the batch and unreviewed, never guessed. Up to 200 rows.

For a business registered for GST or VAT, give each spending row its tax as the invoice or receipt
prints it (0 for none). Rows whose tax nobody has seen leave it out; the tax return names them.`,
  effects: ['status, category, vendor recorded on every row listed'],
  args: {
    rows: { ...f.lines(REVIEW_ROW, 'The rows and what they are.'), required: true },
    reason: f.text('Why — typically "confirmed by the person" plus anything they said.'),
  },
  handler(a, { db, at }) {
    const rows = a.rows || [];
    if (!rows.length) throw new Rejected('Nothing to review.');
    if (rows.length > 200) throw new Rejected('Up to 200 rows per batch.');
    const seen = new Set();
    const plan = rows.map((r, i) => {
      // The import result lists rows under `id`; a model that copies that shape is not wrong
      // about which row it means. Accept it as the same thing, and refuse a row with no id
      // by naming the field rather than by saying "undefined does not exist".
      if (r.transaction_id == null && r.id != null) r.transaction_id = r.id;
      if (r.transaction_id == null) throw new Rejected(`Row ${i + 1} has no transaction_id. Each row is { transaction_id, status, category, vendor }; the ids are the ones the import result listed (T-0001 upward).`);
      if (seen.has(r.transaction_id)) throw new Rejected(`Row ${i + 1}: ${r.transaction_id} appears twice in the batch.`);
      seen.add(r.transaction_id);
      const t = needTx(r.transaction_id, `Row ${i + 1}: `);
      notMatched(t, `Row ${i + 1}: `);
      checkSign(t, r.status);
      if (r.status === 'recurring' && !(r.vendor && r.vendor.trim()) && !t.vendor_id) throw new Rejected(`${t.id} (${t.description}): a recurring charge needs its vendor named. Add vendor to that row, the shop's name as a person would say it, and send the whole batch again.`);
      const tax = taxAfter(t, r.status, r.tax, t.reimbursable_by, `Row ${i + 1}: `);
      return { t, r, tax };
    });
    let vendorsNamed = 0, aliased = 0; const declared = [];
    for (const { t, r, tax } of plan) {
      db.prepare('UPDATE purch_transaction SET status = ?, category = COALESCE(?, category), note = COALESCE(?, note), reviewed_at = ? WHERE id = ?')
        .run(r.status, r.category ? r.category.trim() : null, r.note || null, at, t.id);
      setTax(db, t.id, tax);
      if (r.vendor && r.vendor.trim()) { aliased += nameVendor(db, at, t, r.vendor.trim()).applied; vendorsNamed++; }
      if (r.status === 'recurring') { const s = ensureSubscription(db, at, t, H.get('purch_transaction', t.id).vendor_id, r.cadence); if (s.declared) declared.push(s.id); }
    }
    const by = {};
    for (const { r } of plan) by[r.status] = (by[r.status] || 0) + 1;
    const left = db.prepare("SELECT COUNT(*) n FROM purch_transaction WHERE status = 'unreviewed'").get().n;
    return { reviewed: plan.length, by_status: by, vendors_named: vendorsNamed, rows_aliased: aliased, subscriptions_declared: declared, still_unreviewed: left,
      note: `${plan.length} rows reviewed in one act.${declared.length ? ` ${declared.length} subscription${declared.length > 1 ? 's' : ''} declared (${declared.join(', ')}) — the record confirms them from here.` : ''}${left ? ` ${left} still unreviewed — ask for their words.` : ' Nothing left unreviewed.'}` };
  },
});
