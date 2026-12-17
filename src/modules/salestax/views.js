'use strict';
/**
 * Sales tax: the return for a period, derived from what was invoiced and credited (o2c, solo, each
 * through its api) less the tax paid on purchases (the purchases area, for a business registered for
 * GST or VAT), the filings people record, the payments and refunds that follow, and the liability in
 * the books beside it. Only filings and payments are stored; every figure is derived.
 */
const crypto = require('crypto');
const H = require('../../db.js');
const { Rejected } = require('../../registry.js');
const db = () => H.db();
const cur0 = () => H.locale().currency || 'USD';
const money = (c, cur) => (c == null ? null : H.money(c, cur || cur0()));
const MODULES = () => require('../../registry.js').MODULES;
const pct = (bp) => `${(bp / 100).toFixed(bp % 100 ? 2 : 0).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')}%`;
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "2026-09", "2026-Q3", "2026", or from/to; cut at the day the registration began (TAX-10). */
function periodOf(a = {}) { return fromRegistration(namedPeriod(a)); }
function namedPeriod({ period, from, to } = {}) {
  if (period) {
    const p = String(period).trim().toUpperCase();
    let m;
    if ((m = /^(\d{4})-(\d{2})$/.exec(p))) { const y = +m[1], mo = +m[2]; if (mo < 1 || mo > 12) throw new Rejected(`${period} is not a month.`); return { from: `${m[1]}-${m[2]}-01`, to: `${m[1]}-${m[2]}-${lastDay(y, mo)}`, label: `${MONTHS[mo - 1]} ${y}` }; }
    if ((m = /^(\d{4})-Q([1-4])$/.exec(p))) { const y = +m[1], q = +m[2], mo = q * 3; return { from: `${y}-${String(mo - 2).padStart(2, '0')}-01`, to: `${y}-${String(mo).padStart(2, '0')}-${lastDay(y, mo)}`, label: `Q${q} ${y}` }; }
    if ((m = /^(\d{4})$/.exec(p))) return { from: `${p}-01-01`, to: `${p}-12-31`, label: p };
    throw new Rejected(`A period is a month (2026-09), a quarter (2026-Q3) or a year (2026); or pass from and to.`);
  }
  if (!from || !to) throw new Rejected('Say which period: period (2026-09, 2026-Q3) or from and to.');
  if (from > to) throw new Rejected(`The period ends before it starts: ${to} is before ${from}.`);
  return { from, to, label: `${from} to ${to}`, dates: true };
}
/**
 * TAX-10: when the company profile says the registration began part-way through a period, the
 * return starts that day; a period that ended before it has nothing to return. Without a date,
 * the business was registered throughout and periods are as named.
 */
function fromRegistration(per) {
  const rf = H.locale().tax_registered_from;
  if (!rf || per.from >= rf) return per;
  if (per.to < rf) return { ...per, before_registration: rf };
  return { ...per, from: rf, registered_from: rf, label: per.dates ? `${rf} to ${per.to}` : `${per.label} from ${H.fmtDate(rf)}` };
}
/** The one sentence for a period that ended before the registration began: the return's note and the filing's refusal. */
const beforeRegistrationWords = (per) => `${per.label} ended before the company's ${H.locale().tax_label || 'tax'} registration began on ${H.fmtDate(per.before_registration)}, so there is no return for it (if it began earlier, correct tax_registered_from on the company profile).`;

function taxData() {
  const lines = [], credits = [], inputs = [], unreviewed = [], unstated = [];
  for (const m of MODULES()) {
    if (!m.api) continue;
    if (typeof m.api.salesTaxLines === 'function') { const d = m.api.salesTaxLines() || {}; lines.push(...(d.lines || [])); credits.push(...(d.credits || [])); }
    // TAX-9: the tax paid on purchases, as the area that keeps them posts it; refunds give theirs back.
    if (typeof m.api.inputTaxLines === 'function') { const d = m.api.inputTaxLines() || {}; inputs.push(...(d.lines || [])); unreviewed.push(...(d.unreviewed || [])); unstated.push(...(d.unstated || [])); }
  }
  return { lines, credits, inputs, unreviewed, unstated };
}

/** TAX-2: what was charged and given back in a period, and what that leaves due. */
function figures(from, to, currency, data = taxData()) {
  const inP = (d) => d >= from && d <= to;
  const ls = data.lines.filter(l => l.currency === currency && inP(l.date));
  const cs = data.credits.filter(c => c.currency === currency && inP(c.date));
  const sum = (xs, k) => xs.reduce((n, x) => n + x[k], 0);
  const rates = {};
  for (const l of ls.filter(x => x.rate_bp > 0)) { const r = rates[l.rate_bp] = rates[l.rate_bp] || { rate_bp: l.rate_bp, base: 0, tax: 0, lines: 0 }; r.base += l.net; r.tax += l.tax; r.lines++; }
  const given = cs.filter(c => c.kind !== 'write_off');
  const writeOffs = cs.filter(c => c.kind === 'write_off');
  const collected = sum(ls, 'tax'), back = sum(given, 'tax');
  // TAX-9: tax paid on purchases in the period (the day the money moved), less what refunds gave back.
  const ins = (data.inputs || []).filter(x => x.currency === currency && inP(x.date));
  const bought = ins.filter(x => x.tax > 0), returned = ins.filter(x => x.tax < 0);
  const inputTax = sum(bought, 'tax'), inputBack = -sum(returned, 'tax'), claimed = inputTax - inputBack;
  const mine = (xs) => (xs || []).filter(x => x.currency === currency && inP(x.date));
  return { from, to, currency, gross: sum(ls, 'net'), nontaxable: sum(ls.filter(x => !x.rate_bp), 'net'), taxable: sum(ls.filter(x => x.rate_bp > 0), 'net'),
    by_rate: Object.values(rates).sort((a, b) => a.rate_bp - b.rate_bp), collected, credits_net: sum(given, 'net'), credits_tax: back,
    purchases_gross: sum(bought, 'gross'), input_tax: inputTax, refunds_gross: -sum(returned, 'gross'), input_back: inputBack, claimed, purchase_docs: bought.map(x => x.doc),
    due: collected - back - claimed, unreviewed: mine(data.unreviewed), unstated: mine(data.unstated),
    documents: [...new Set(ls.filter(x => x.tax).map(x => x.doc))].length, credit_docs: given.map(c => c.doc), write_offs: writeOffs.map(c => ({ doc: c.doc, invoice_id: c.invoice_id, total: c.total })) };
}

// A filing keeps what its return said. Purchases join it only when there were some, so a filing
// kept before tax on purchases existed keeps its hash.
const keptOf = (f) => ({ from: f.from, to: f.to, currency: f.currency, gross: f.gross, nontaxable: f.nontaxable, taxable: f.taxable, by_rate: f.by_rate.map(r => [r.rate_bp, r.base, r.tax]), collected: f.collected, credits_tax: f.credits_tax,
  ...(f.input_tax || f.input_back ? { purchases_gross: f.purchases_gross, input_tax: f.input_tax, input_back: f.input_back } : {}), due: f.due });
/** What is due, in words: a negative figure comes back from the agency. */
const dueWords = (due, currency) => (due < 0 ? `${money(-due, currency)} to come back` : `${money(due, currency)} due`);
const hashOf = (k) => crypto.createHash('sha256').update(JSON.stringify(k)).digest('hex').slice(0, 16);

const filingRows = () => { try { return db().prepare('SELECT * FROM tax_filing ORDER BY period_from, id').all(); } catch { return []; } };
const paymentRows = (filingId) => { try { return filingId ? db().prepare('SELECT * FROM tax_payment WHERE filing_id = ? ORDER BY paid_on, id').all(filingId) : db().prepare('SELECT * FROM tax_payment ORDER BY paid_on, id').all(); } catch { return []; } };

function filingView(id, data = taxData()) {
  const r = H.need('tax_filing', id, 'filing');
  const kept = JSON.parse(r.kept_json);
  const now = figures(r.period_from, r.period_to, r.currency, data);
  const pays = paymentRows(r.id);
  const paid = pays.reduce((n, p) => n + p.amount, 0);
  const change = now.due - kept.due;
  // TAX-6: a filing below zero is a refund: payments against it are money in, stored below zero.
  const balance = r.filed_amount - paid;
  return { ...r, name: `${r.label || `${r.period_from} to ${r.period_to}`}`, kept, computed_due_display: money(r.computed_due, r.currency), filed_amount_display: money(r.filed_amount, r.currency),
    refund: r.filed_amount < 0, paid, paid_display: money(paid, r.currency), paid_abs_display: money(Math.abs(paid), r.currency), balance, balance_display: money(balance, r.currency), balance_abs_display: money(Math.abs(balance), r.currency),
    payments: pays.map(p => ({ ...p, amount_display: money(p.amount, r.currency), refund: p.amount < 0 })),
    changed_since: hashOf(keptOf(now)) !== r.hash, change, change_display: money(change, r.currency),
    state: balance > 0 ? 'filed, not paid' : balance < 0 ? 'filed, refund not received' : r.filed_amount < 0 ? 'filed and refunded' : 'filed and paid' };
}

/** The return for a period: its own figures, plus changes to periods already filed, named. */
function taxReturn(a = {}) {
  const per = periodOf(a);
  const currency = a.currency ? String(a.currency).toUpperCase() : cur0();
  const data = taxData();
  // A period wholly before the registration counts from the day it began, after the period ends: nothing.
  const f = figures(per.before_registration || per.from, per.to, currency, data);
  const filed = filingRows().filter(r => r.currency === currency);
  const covering = filed.find(r => r.period_from <= per.from && r.period_to >= per.to) || null;
  const overlap = filed.filter(r => r.period_from <= per.to && r.period_to >= per.from);
  // TAX-4: a filed period the record now says differently about; the difference goes on the next return.
  const changes = filed.filter(r => r.period_to < per.from).map(r => filingView(r.id, data)).filter(v => v.change)
    .map(v => ({ filing_id: v.id, period: v.name, kept_due: v.kept.due, now_due: v.kept.due + v.change, change: v.change, change_display: v.change_display }));
  const changeTotal = changes.reduce((n, c) => n + c.change, 0);
  const notes = [];
  if (per.before_registration) notes.push(beforeRegistrationWords(per));
  if (per.registered_from) notes.push(`The company's ${H.locale().tax_label || 'tax'} registration began on ${H.fmtDate(per.registered_from)}, so this return starts that day; nothing before it is on a return.`);
  if (f.write_offs.length) notes.push(`${f.write_offs.length} invoice${f.write_offs.length === 1 ? ' was' : 's were'} written off in the period; the tax on ${f.write_offs.length === 1 ? 'it' : 'them'} stays in what is due. Bad-debt relief is a claim your accountant makes, not one these books assume.`);
  if (!f.collected && !f.credits_tax && !per.before_registration) notes.push(`No tax was charged in ${per.label}.`);
  if (f.input_tax || f.input_back) notes.push(`Tax on purchases counts in the period it was paid, the day the statement shows the money leaving${f.input_back ? '; a refund gives back the same share of its purchase\'s tax' : ''}.`);
  if (f.due < 0) notes.push(`More tax was paid on purchases than was charged: ${money(-f.due, currency)} comes back from the agency once the return is filed.`);
  if (f.unreviewed.length) notes.push(`${f.unreviewed.length} payment${f.unreviewed.length === 1 ? '' : 's'} out in ${per.label} ${f.unreviewed.length === 1 ? 'is' : 'are'} not reviewed yet, so any tax in ${f.unreviewed.length === 1 ? 'it' : 'them'} is not claimed here: ${f.unreviewed.slice(0, 6).map(t => t.id).join(', ')}${f.unreviewed.length > 6 ? '…' : ''}. Review them before filing.`);
  if (f.unstated.length) notes.push(`${f.unstated.length} purchase${f.unstated.length === 1 ? '' : 's'} in ${per.label} ${f.unstated.length === 1 ? 'does' : 'do'} not say whether ${f.unstated.length === 1 ? 'it carries' : 'they carry'} tax, so none is claimed for ${f.unstated.length === 1 ? 'it' : 'them'}: ${f.unstated.slice(0, 6).map(t => t.id).join(', ')}${f.unstated.length > 6 ? '…' : ''}. Review each with the tax its invoice or receipt prints, 0 when it prints none.`);
  if (per.to >= H.today()) notes.push(`${per.label} has not ended yet: these are the figures so far.`);
  if (changes.length) notes.push(`Periods already filed have changed since: ${changes.map(c => `${c.period} by ${c.change_display}`).join(', ')}. That difference belongs on this return, named, or on an amended one; your accountant decides which.`);
  return { period: per.label, from: per.from, to: per.to, currency, registered_from: per.registered_from || null, before_registration: !!per.before_registration,
    gross: f.gross, gross_display: money(f.gross, currency), nontaxable: f.nontaxable, nontaxable_display: money(f.nontaxable, currency), taxable: f.taxable, taxable_display: money(f.taxable, currency),
    by_rate: f.by_rate.map(r => ({ ...r, rate: pct(r.rate_bp), base_display: money(r.base, currency), tax_display: money(r.tax, currency) })),
    tax_collected: f.collected, tax_collected_display: money(f.collected, currency), credits_net: f.credits_net, credits_tax: f.credits_tax, credits_tax_display: money(f.credits_tax, currency), credit_docs: f.credit_docs,
    purchases_gross: f.purchases_gross, purchases_gross_display: money(f.purchases_gross, currency), tax_on_purchases: f.input_tax, tax_on_purchases_display: money(f.input_tax, currency),
    refunds_gross: f.refunds_gross, tax_back_on_refunds: f.input_back, tax_back_on_refunds_display: money(f.input_back, currency), tax_claimed: f.claimed, tax_claimed_display: money(f.claimed, currency), purchase_docs: f.purchase_docs,
    unreviewed_rows: f.unreviewed, tax_unstated_rows: f.unstated,
    due: f.due, due_display: money(f.due, currency), due_abs_display: money(Math.abs(f.due), currency), refund: f.due < 0, prior_changes: changes, prior_changes_total: changeTotal, due_with_changes: f.due + changeTotal, due_with_changes_display: money(f.due + changeTotal, currency),
    write_offs: f.write_offs, filed: covering ? filingView(covering.id, data) : null, overlaps: covering ? [] : overlap.map(r => r.id),
    ended: per.to < H.today(), notes,
    note: `${per.label}: ${money(f.taxable, currency)} of taxable sales${f.by_rate.length ? ` (${f.by_rate.map(r => `${pct(r.rate_bp)} on ${money(r.base, currency)}`).join(', ')})` : ''} and ${money(f.nontaxable, currency)} not taxed. Tax charged ${money(f.collected, currency)}${f.credits_tax ? `, less ${money(f.credits_tax, currency)} given back on credits` : ''}${f.claimed ? `, less ${money(f.claimed, currency)} paid on purchases (${money(f.input_tax, currency)} on ${money(f.purchases_gross, currency)} bought${f.input_back ? `, ${money(f.input_back, currency)} of it given back by refunds` : ''})` : ''}: ${dueWords(f.due, currency)}${changeTotal ? `, ${money(changeTotal, currency)} more for changes to filed periods` : ''}.${covering ? ` Filed as ${covering.id}.` : f.due && per.to < H.today() ? ' Not filed yet.' : ''}` };
}

function filings() {
  const data = taxData();
  const items = filingRows().map(r => filingView(r.id, data)).reverse();
  return { count: items.length, items };
}

const isoMonth = (d) => d.slice(0, 7);
/** TAX-7: the liability in the books beside what the record says is owed, and each month's standing. */
function liability({ as_of } = {}) {
  const day = as_of || H.today();
  const currency = cur0();
  const data = taxData();
  const lines = data.lines.filter(l => l.currency === currency && l.date <= day), credits = data.credits.filter(c => c.currency === currency && c.date <= day && c.kind !== 'write_off');
  const pays = paymentRows().filter(p => p.paid_on <= day && p.currency === currency);
  const ins = (data.inputs || []).filter(x => x.currency === currency && x.date <= day);
  const charged = lines.reduce((n, l) => n + l.tax, 0), back = credits.reduce((n, c) => n + c.tax, 0), paid = pays.reduce((n, p) => n + p.amount, 0);
  const claimed = ins.reduce((n, x) => n + x.tax, 0), refunded = -pays.filter(p => p.amount < 0).reduce((n, p) => n + p.amount, 0);
  const owed = charged - back - claimed - paid;
  const j = require('../core/index.js').journal({ to: day, currency });
  const books = j.entries.flatMap(e => e.lines).filter(l => l.account === 'Sales Tax Payable').reduce((n, l) => n + (l.credit || 0) - (l.debit || 0), 0);
  const filed = filingRows().filter(r => r.currency === currency);
  const months = [...new Set([...lines.map(l => isoMonth(l.date)), ...credits.map(c => isoMonth(c.date)), ...ins.map(x => isoMonth(x.date))])].sort().reverse()
    .filter(mo => !periodOf({ period: mo }).before_registration);   // TAX-10: nothing to return before the registration
  const rows = months.map(mo => {
    const per = periodOf({ period: mo });
    const f = figures(per.from, per.to, currency, data);
    const by = filed.find(r => r.period_from <= per.from && r.period_to >= per.to);
    const v = by ? filingView(by.id, data) : null;
    return { month: mo, label: per.label, due: f.due, due_display: money(f.due, currency), filing_id: by ? by.id : null, filed_display: v ? v.filed_amount_display : null, paid_display: v ? (v.refund ? `${v.paid_abs_display} back` : v.paid_display) : null,
      state: v ? (v.changed_since ? 'changed since filed' : v.state) : per.to >= H.today() ? 'this month, so far' : f.due ? 'not filed' : 'nothing due' };
  });
  const unfiled = rows.filter(r => r.state === 'not filed');
  return { as_of: day, currency, charged, charged_display: money(charged, currency), given_back: back, given_back_display: money(back, currency),
    claimed, claimed_display: money(claimed, currency), paid, paid_display: money(paid, currency), paid_out: paid + refunded, paid_out_display: money(paid + refunded, currency), refunded, refunded_display: money(refunded, currency),
    owed, owed_display: money(owed, currency), owed_abs_display: money(Math.abs(owed), currency), books, books_display: money(books, currency), ties: books === owed, months: rows,
    unfiled: unfiled.map(r => ({ month: r.month, label: r.label, due: r.due, due_display: r.due_display })),
    note: `${owed < 0 ? `${money(-owed, currency)} of sales tax is due back from the agency` : `${money(owed, currency)} of sales tax is owed`} as of ${day}: ${money(charged, currency)} charged, ${money(back, currency)} given back on credits${claimed ? `, ${money(claimed, currency)} paid on purchases` : ''}, ${money(paid + refunded, currency)} paid${refunded ? `, ${money(refunded, currency)} refunded` : ''}.`
      + (books === owed ? ' Sales Tax Payable in the books says the same.' : ` Sales Tax Payable in the books says ${money(books, currency)}: the ${money(books - owed, currency)} difference is an entry made to that account by hand.`)
      + (unfiled.length ? ` Not filed: ${unfiled.map(r => `${r.label} (${r.due_display})`).join(', ')}.` : '') };
}

/** For gl's checklist: tax for months ended by a day that no filing covers. */
function unfiledThrough(through) {
  try { return liability({ as_of: through }).unfiled.filter(u => periodOf({ period: u.month }).to <= through); } catch { return []; }
}

/** Payments to the tax agency, for bankrec to match to the statement row that shows them. */
function cashMovements() {
  return paymentRows().map(p => {
    const f = H.get('tax_filing', p.filing_id) || {};
    return { key: `salestax:payment:${p.id}`, kind: p.amount < 0 ? 'tax refund' : 'tax payment', id: p.id, date: p.paid_on, amount: -p.amount, currency: p.currency, customer: f.agency || null, reference: p.reference || null,
      label: `Sales tax ${p.amount < 0 ? 'refund' : 'payment'} ${p.id} · ${f.label || p.filing_id}${f.agency ? ' · ' + f.agency : ''}${p.reference ? ' · ' + p.reference : ''}` };
  });
}

/** A payment clears the liability; the money left the bank (Cash, which the bank reconciliation ties to the statement). A refund is the same the other way. */
function journalLines() {
  return paymentRows().map(p => p.amount < 0
    ? { date: p.paid_on, memo: `Sales tax refund ${p.id} · ${p.filing_id}${p.reference ? ' · ' + p.reference : ''}`, customer: null, currency: p.currency, source: p.id,
        lines: [{ account: 'Cash', debit: -p.amount }, { account: 'Sales Tax Payable', credit: -p.amount }] }
    : { date: p.paid_on, memo: `Sales tax payment ${p.id} · ${p.filing_id}${p.reference ? ' · ' + p.reference : ''}`, customer: null, currency: p.currency, source: p.id,
        lines: [{ account: 'Sales Tax Payable', debit: p.amount }, { account: 'Cash', credit: p.amount }] });
}

module.exports = { periodOf, beforeRegistrationWords, figures, keptOf, hashOf, taxReturn, filingView, filings, filingRows, liability, unfiledThrough, cashMovements, journalLines, pct };
