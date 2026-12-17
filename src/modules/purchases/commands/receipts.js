'use strict';
const { defineCommand, f, Rejected } = require('../../../registry.js');
const H = require('../../../db.js');
const V = require('../views.js');

defineCommand({
  name: 'purch_add_receipt',
  additive: true,
  permission: 'cash.write',
  title: 'Add receipt', group: 'Purchases', subject: 'purch_receipt', scope: 'collection',
  summary: 'Record a receipt you read: vendor, date, total, and the file\'s name and hash. Candidates to match come back; matching is a separate act.',
  doctrine: `The file stays with the person (P-9); this keeps what it says. HAND OVER THE LINES
TOO when the receipt prints them, tax as its own line: they must add up to the total, and that
check is what catches a misread digit in a photo, the same way a statement's printed balances
catch a misread row. If the lines do not add up, the receipt is refused and you look again; never
adjust a number to make it fit. For a business registered for GST or VAT, pass tax, the tax the
receipt prints: matching hands it to the row it pays for. Then look at the candidates and match with purch_match_receipt,
with a reason. An unmatched receipt is a visible state, not an error.`,
  effects: ['receipt recorded, unmatched'],
  args: {
    name: { ...f.text('File name as given.'), required: true },
    hash: { ...f.text('Content hash, or a stable id you can repeat.'), required: true },
    vendor: f.text('The shop as printed on the receipt.'),
    date: { ...f.date('Receipt date.'), required: true },
    total: { ...f.money('The total on the receipt, positive.'), required: true },
    currency: { ...f.text('ISO 4217 code.'), required: true },
    tax: f.money('For a business registered for GST or VAT: the tax the receipt prints, inside its total; 0 when it prints none. Matching hands it to the row.'),
    lines: f.lines({
      description: { ...f.text('The line as printed.'), required: true },
      amount: { ...f.money('The line amount, positive.'), required: true },
    }, 'The lines on the receipt, when it prints them. They must add up to the total, tax included as its own line: that is how a misread digit is caught.'),
    note: f.note(''),
    return_by: f.date('The last day to return it, when the receipt prints one.'),
    warranty_until: f.date('When the warranty ends, when the receipt or the box states it.'),
  },
  handler(a, { db, at }) {
    // Same rule as a statement's hash: it exists to stop the same file landing twice, so a file
    // name is an honest id and spaces are not a reason to refuse.
    const hash = String(a.hash).trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9._:-]/g, '');
    if (!/^[a-z0-9][a-z0-9._:-]{7,159}$/.test(hash)) throw new Rejected('hash: at least 8 characters of letters, digits, . _ : - once spaces are collapsed (a content hash, the file name, or the receipt number plus date).');
    if (db.prepare('SELECT id FROM purch_receipt WHERE hash = ?').get(hash)) throw new Rejected(`This receipt is already on record (${db.prepare('SELECT id FROM purch_receipt WHERE hash = ?').get(hash).id}).`);
    if (!Number.isInteger(a.total) || a.total <= 0) throw new Rejected('total is a positive whole number of minor units.');
    const cur = String(a.currency).toUpperCase(); if (!H.CUR_RE.test(cur)) throw new Rejected('currency is a three-letter ISO 4217 code.');
    // A receipt's lines are its control total. A model reading a photo swaps digits; the sum
    // does not, so a total that disagrees with its own lines is re-read, never stored.
    if (a.lines && a.lines.length) {
      const sum = a.lines.reduce((t, l) => t + (Number.isInteger(l.amount) ? l.amount : NaN), 0);
      if (!Number.isInteger(sum)) throw new Rejected('Every line amount is a whole number of minor units.');
      if (sum !== a.total) throw new Rejected(`The lines add up to ${H.money(sum, cur)} but the total you read is ${H.money(a.total, cur)}. One of them is misread; look at the receipt again and hand over what it prints (P-3).`);
    }
    // P-26: as the receipt states them; never worked out from a store's usual policy.
    for (const k of ['return_by', 'warranty_until']) if (a[k] != null) { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(a[k]))) throw new Rejected(`${k} is a date, YYYY-MM-DD.`); if (a[k] < a.date) throw new Rejected(`${k} (${a[k]}) is before the receipt's own date (${a.date}).`); }
    const tax = a.tax == null ? null : V.checkTax(a.tax, a.total, cur, 'The receipt', a.date);   // P-29: as printed
    const id = H.nextId('R', 'purch_receipt');
    db.prepare('INSERT INTO purch_receipt (id,name,hash,vendor,date,total,currency,note,return_by,warranty_until,created_at,updated_at,tax) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, a.name, hash, a.vendor || null, a.date, a.total, cur, a.note || null, a.return_by || null, a.warranty_until || null, at, at, tax);
    const r = V.receiptView(id);
    const candidates = V.receiptCandidates(r);
    return { ...r, candidates, note: candidates.length ? `${candidates.length} candidate row${candidates.length > 1 ? 's' : ''} — match with purch_match_receipt and a reason.` : 'No row on record matches this total within seven days; leave it unmatched or import the statement it belongs to.' };
  },
});

defineCommand({
  name: 'purch_match_receipt',
  permission: 'cash.write',
  title: 'Match receipt', group: 'Purchases', subject: 'purch_receipt',
  summary: 'Tie a receipt to one transaction, with a reason. Refused when the total does not fit.',
  doctrine: 'One receipt, one transaction (P-7). Refused when the receipt total is not the row\'s amount or the dates are more than seven days apart — unless you pass override with a reason that says why (a split payment, a tip added at the till).',
  effects: ['receipt matched to transaction'],
  guards: [ (r) => !r.transaction_id || `${r.id} is already matched to ${r.transaction_id}; unmatch it first, with a reason.` ],
  args: {
    receipt_id: { ...f.text('The receipt, e.g. R-0003.'), required: true },
    transaction_id: { ...f.text('The row it belongs to.'), required: true },
    reason: { ...f.text('Why this row — part of the record.'), required: true },
    override: f.bool('The total or date does not fit and the reason explains why.'),
  },
  handler(a, { db, at }) {
    const r = H.need('purch_receipt', a.receipt_id, 'receipt');
    const t = H.need('purch_transaction', a.transaction_id, 'transaction');
    if (r.transaction_id) throw new Rejected(`${r.id} is already matched to ${r.transaction_id}; unmatch it first, with a reason.`);
    const taken = db.prepare('SELECT id FROM purch_receipt WHERE transaction_id = ?').get(t.id);
    if (taken) throw new Rejected(`${t.id} already has receipt ${taken.id}; a row carries one receipt.`);
    if (t.amount >= 0) throw new Rejected(`${t.id} is money in; a receipt belongs to spending.`);
    if (r.currency !== t.currency) throw new Rejected(`${r.id} is in ${r.currency}, ${t.id} in ${t.currency}.`);
    const diff = Math.abs(-t.amount - r.total), days = Math.abs((Date.parse(r.date) - Date.parse(t.date)) / 864e5);
    if (!a.override && diff > 1) throw new Rejected(`The receipt total ${H.money(r.total, r.currency)} is not the row's ${H.money(-t.amount, t.currency)}. If it truly belongs (split payment, tip), pass override with the reason (P-7).`);
    if (!a.override && days > 7) throw new Rejected(`${r.id} is dated ${r.date}, ${t.id} ${t.date} — ${Math.round(days)} days apart. Pass override with the reason if it truly belongs (P-7).`);
    db.prepare('UPDATE purch_receipt SET transaction_id = ?, updated_at = ? WHERE id = ?').run(t.id, at, r.id);
    // P-29: the receipt's tax goes to its row when the receipt is the whole of it, unless the row already
    // says what its tax is or cannot carry any. Otherwise the match stands and the note says why.
    let note = null;
    if (r.tax != null) {
      const block = V.taxBlock(t) || V.beforeRegistration(r.date, r.id);
      if (t.tax != null || V.splitsOf(t.id).length) { if ((t.tax || 0) !== r.tax) note = `${t.id} already says its tax is ${H.money(t.tax || 0, t.currency)}; the receipt prints ${H.money(r.tax, r.currency)}. Review the row with the right figure.`; }
      else if (block) note = `${block} The receipt's tax stays with the receipt.`;
      else if (diff > 1) note = `The receipt's total is not ${t.id}'s, so its tax (${H.money(r.tax, r.currency)}) is not this row's: review ${t.id} with the tax for this payment.`;
      else {
        try {
          db.prepare('UPDATE purch_transaction SET tax = ?, tax_from = ? WHERE id = ?').run(V.checkTax(r.tax, -t.amount, t.currency, `${t.id}`), r.id, t.id);
          note = `${t.id} carries the receipt's tax, ${H.money(r.tax, r.currency)}.`;
        } catch (e) { if (!(e instanceof Rejected)) throw e; note = `${t.id} does not take the receipt's tax: ${e.message}`; }
      }
    }
    return { ...V.receiptView(r.id), ...(note ? { note } : {}) };
  },
});

defineCommand({
  name: 'purch_unmatch_receipt',
  permission: 'cash.write',
  title: 'Unmatch receipt', group: 'Purchases', subject: 'purch_receipt',
  summary: 'Detach a receipt from its transaction, with a reason.',
  doctrine: 'A match was a reasoned act; undoing it is one too. The receipt goes back to unmatched, a visible state, and the reason stays on the record. Use it when the person says the receipt belongs to a different row or card — then match again.',
  effects: ['receipt unmatched'],
  guards: [ (r) => !!r.transaction_id || `${r.id} is not matched to anything.` ],
  args: { receipt_id: { ...f.text('The receipt.'), required: true }, reason: { ...f.text('Why.'), required: true } },
  handler(a, { db, at }) {
    const r = H.need('purch_receipt', a.receipt_id, 'receipt');
    if (!r.transaction_id) throw new Rejected(`${r.id} is not matched to anything.`);
    db.prepare('UPDATE purch_receipt SET transaction_id = NULL, updated_at = ? WHERE id = ?').run(at, r.id);
    // The tax came with the receipt, so it goes with it, and so does a split of it into parts.
    if (db.prepare('UPDATE purch_transaction SET tax = NULL, tax_from = NULL WHERE id = ? AND tax_from = ?').run(r.transaction_id, r.id).changes)
      db.prepare('UPDATE purch_split SET tax = NULL WHERE transaction_id = ?').run(r.transaction_id);
    return V.receiptView(r.id);
  },
});
