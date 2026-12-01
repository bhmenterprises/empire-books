import assert from 'node:assert/strict'
import test, { beforeEach } from 'node:test'
import { db, ensureCompany, postManual, resetForTests, syncEntry } from '../src/store.ts'
import { applyReceipts, applyRevenue, applyWins, canonical, splitPayment } from '../src/posting.ts'
import { balanceSheet, checks, intercompany, profitAndLoss, receivables } from '../src/reports.ts'
import { importStatement, parseCsv, unmatched } from '../src/bank.ts'

beforeEach(() => { resetForTests(); db(':memory:') })
const TODAY = '2026-11-30'
const COMPANIES = [{ id: 'c_bhm', name: 'BHM Enterprises', processedBy: '' }, { id: 'c_psa', name: 'Power Source Automotive', processedBy: 'AI Solutions' }, { id: 'c_ais', name: 'AI Solutions', processedBy: '' }]
const inv = (over: any = {}) => ({ id: 'i1', companyId: 'c_bhm', number: 'BHM-1001', kind: 'invoice', status: 'sent', issueDate: '2026-11-03', subtotalCents: 100000, taxCents: 5500, totalCents: 105500, ...over })

test('an entry that does not balance is refused and nothing is saved', () => {
  ensureCompany('BHM Enterprises')
  assert.throws(() => postManual({ company: 'BHM Enterprises', date: '2026-11-01', memo: 'x', lines: [{ account: '1000', debitCents: 500 }, { account: '3000', creditCents: 400 }] }), /entry_does_not_balance/)
  assert.throws(() => postManual({ company: 'BHM Enterprises', date: '2026-11-01', memo: 'x', lines: [{ account: '9999', debitCents: 500 }, { account: '3000', creditCents: 500 }] }), /unknown_account/)
  assert.equal((db().prepare('select count(*) n from entries').get() as any).n, 0)
})

test('an invoice counts as income when sent (accrual) and when paid (cash); sales tax is not income', () => {
  applyRevenue({ companies: COMPANIES, invoices: [inv()], payments: [] }, TODAY)
  assert.equal(profitAndLoss('BHM Enterprises', '2026-11-01', '2026-11-30', 'accrual').incomeCents, 100000)
  assert.equal(profitAndLoss('BHM Enterprises', '2026-11-01', '2026-11-30', 'cash').incomeCents, 0)
  assert.equal(receivables('BHM Enterprises'), 105500)
  applyRevenue({ companies: COMPANIES, invoices: [inv({ status: 'paid' })], payments: [{ id: 'p1', invoiceId: 'i1', amountCents: 105500, date: '2026-11-20', method: 'check' }] }, TODAY)
  const cash = profitAndLoss('BHM Enterprises', '2026-11-01', '2026-11-30', 'cash')
  assert.equal(cash.incomeCents, 100000)
  assert.equal(receivables('BHM Enterprises'), 0)
  assert.equal(balanceSheet('BHM Enterprises', TODAY, 'cash').rows.find((r: any) => r.code === '2100')!.cents, 5500)
  assert.deepEqual(checks(), { ok: true, problems: [] })
})

test('a partial payment splits income and tax in the invoice proportions', () => {
  assert.deepEqual(splitPayment(50000, inv() as any), { income: 47393, tax: 2607 })
  assert.deepEqual(splitPayment(50000, inv({ taxCents: 0, totalCents: 100000 }) as any), { income: 50000, tax: 0 })
})

test('a PSA card payment taken through AI Solutions leaves PSA owed by AI Solutions, and the two sides match', () => {
  const psaInvoice = inv({ id: 'i2', companyId: 'c_psa', number: 'PSA-2001', status: 'paid', subtotalCents: 40000, taxCents: 2200, totalCents: 42200 })
  applyRevenue({ companies: COMPANIES, invoices: [psaInvoice], payments: [{ id: 'p2', invoiceId: 'i2', amountCents: 42200, date: '2026-11-10', method: 'card (Stripe)' }] }, TODAY)
  assert.equal(balanceSheet('Power Source Automotive', TODAY, 'accrual').rows.find((r: any) => r.code === '1500')!.cents, 42200)
  assert.equal(balanceSheet('Power Source Automotive', TODAY, 'accrual').rows.find((r: any) => r.code === '1000'), undefined, 'the money never hit PSA\'s bank')
  assert.deepEqual(intercompany(), [{ company: 'AI Solutions', owesCents: 42200 }])
  assert.equal(profitAndLoss('AI Solutions', '2026-11-01', '2026-11-30', 'cash').incomeCents, 0, 'passing money through is not AI Solutions income')
  assert.deepEqual(checks(), { ok: true, problems: [] })
})

test('pulling the same records again books nothing; a voided invoice is reversed, never edited', () => {
  applyRevenue({ companies: COMPANIES, invoices: [inv()], payments: [] }, TODAY)
  assert.deepEqual(applyRevenue({ companies: COMPANIES, invoices: [inv()], payments: [] }, TODAY), { same: 1 })
  assert.deepEqual(applyRevenue({ companies: COMPANIES, invoices: [inv({ totalCents: 110000, subtotalCents: 104500 })], payments: [] }, TODAY), { rebooked: 1 })
  assert.deepEqual(applyRevenue({ companies: COMPANIES, invoices: [inv({ status: 'void' })], payments: [] }, TODAY), { reversed: 1 })
  assert.equal(profitAndLoss('BHM Enterprises', '2026-11-01', '2026-11-30', 'accrual').incomeCents, 0)
  assert.equal((db().prepare('select count(*) n from entries').get() as any).n, 4, 'original, its reversal, the new one, its reversal')
  assert.deepEqual(checks(), { ok: true, problems: [] })
})

test('a receipt books its business share to its category and the rest to owner draws; estimates and drafts book nothing', () => {
  applyReceipts([
    { id: 'r1', company: 'Power Source Automotive LLC', status: 'confirmed', vendor: 'NAPA', date: '2026-11-05', totalCents: 12000, category: 'Cost of goods sold: parts and materials', businessPercent: 100 },
    { id: 'r2', company: 'BHM Enterprises', status: 'confirmed', vendor: 'Culvers', date: '2026-11-06', totalCents: 2000, category: 'Meals (usually 50% deductible)', businessPercent: 50 },
    { id: 'r3', company: 'BHM Enterprises', status: 'review', vendor: 'x', date: '2026-11-06', totalCents: 999, category: 'Supplies', businessPercent: 100 },
    { id: 'r4', company: 'Unassigned (pick a company)', status: 'confirmed', vendor: 'x', date: '2026-11-06', totalCents: 999, category: 'Supplies', businessPercent: 100 },
  ], ['Power Source Automotive', 'BHM Enterprises'], TODAY)
  assert.deepEqual(profitAndLoss('Power Source Automotive', '2026-11-01', '2026-11-30', 'cash').expenses, [{ code: '5000', name: 'Cost of goods sold: parts and materials', cents: 12000 }])
  const bhm = profitAndLoss('BHM Enterprises', '2026-11-01', '2026-11-30', 'accrual')
  assert.equal(bhm.expenseCents, 1000)
  assert.equal(balanceSheet('BHM Enterprises', TODAY, 'accrual').rows.find((r: any) => r.code === '3100')!.cents, -1000)
  applyRevenue({ companies: COMPANIES, invoices: [inv({ id: 'e1', kind: 'estimate' }), inv({ id: 'd1', status: 'draft' })], payments: [] }, TODAY)
  assert.equal(receivables('BHM Enterprises'), 0)
  assert.equal(canonical('AI Solutions, LLC', ['AI Solutions']), 'AI Solutions')
  assert.deepEqual(checks(), { ok: true, problems: [] })
})

test('junk and unwanted car wins are Power Source income; other plays go to the default company', () => {
  applyWins([
    { id: 'run_1', play: 'junk-car-sweep', summary: 'Junk Civic', moneyIn: 600, moneyOut: 300, finishedAt: '2026-11-30T16:00:00Z' },
    { id: 'run_2', play: 'car-deal-hunter', summary: 'Unwanted Malibu', moneyIn: 2500, moneyOut: 1200, finishedAt: '2026-11-29T16:00:00Z' },
    { id: 'run_3', play: 'house-wholesale', summary: 'Assignment fee', moneyIn: 5000, moneyOut: 0, finishedAt: '2026-11-28T16:00:00Z' },
  ], 'AI Solutions', TODAY)
  assert.equal(profitAndLoss('Power Source Automotive', '2026-11-01', '2026-11-30', 'cash').profitCents, 30000 + 130000)
  assert.equal(profitAndLoss('AI Solutions', '2026-11-01', '2026-11-30', 'cash').profitCents, 500000)
  assert.deepEqual(checks(), { ok: true, problems: [] })
})

test('Money Desk wins book flip sales and their cost', () => {
  applyWins([{ id: 'run_7', play: 'item-deal', summary: 'Mower flip', moneyIn: 600, moneyOut: 300, finishedAt: '2026-11-30T16:00:00Z' }], 'AI Solutions', TODAY)
  const pl = profitAndLoss('AI Solutions', '2026-11-01', '2026-11-30', 'cash')
  assert.deepEqual([pl.incomeCents, pl.expenseCents, pl.profitCents], [60000, 30000, 30000])
  assert.deepEqual(applyWins([{ id: 'run_7', play: 'item-deal', summary: 'Mower flip', moneyIn: 600, moneyOut: 300, finishedAt: '2026-11-30T16:00:00Z' }], 'AI Solutions', TODAY), { same: 2 })
})

test('a bank statement is matched to the books; what only one side has is listed', () => {
  applyRevenue({ companies: COMPANIES, invoices: [inv({ status: 'paid' })], payments: [{ id: 'p1', invoiceId: 'i1', amountCents: 105500, date: '2026-11-20', method: 'check' }] }, TODAY)
  applyReceipts([{ id: 'r9', company: 'BHM Enterprises', status: 'confirmed', vendor: 'Staples', date: '2026-11-12', totalCents: 4599, category: 'Office expense', businessPercent: 100 }], ['BHM Enterprises'], TODAY)
  const csv = 'Posted Date,Description,Debit,Credit\n11/22/2026,MOBILE DEPOSIT,,"1,055.00"\n11/13/2026,STAPLES 0042,45.99,\n11/15/2026,MONTHLY FEE,12.00,\n'
  assert.deepEqual(parseCsv(csv).map((r: any) => [r.date, r.amountCents]), [['2026-11-22', 105500], ['2026-11-13', -4599], ['2026-11-15', -1200]])
  assert.deepEqual(importStatement('BHM Enterprises', csv), { added: 3, skipped: 0, matched: 2 })
  assert.deepEqual(importStatement('BHM Enterprises', csv), { added: 0, skipped: 3, matched: 0 }, 'the same statement twice adds nothing')
  const left = unmatched('BHM Enterprises')
  assert.deepEqual(left.inBankOnly, [{ date: '2026-11-15', description: 'MONTHLY FEE', amountCents: -1200 }])
  assert.deepEqual(left.inBooksOnly, [])
  assert.throws(() => parseCsv('a,b\n1,2'), /statement_columns_not_found/)
})

test('syncEntry is all-or-nothing', () => {
  ensureCompany('BHM Enterprises')
  assert.throws(() => syncEntry('x', 'r', 'BHM Enterprises', { company: 'BHM Enterprises', date: '2026-11-01', memo: 'bad', source: 'x', sourceRef: 'r', lines: [{ account: '1000', debitCents: 1 }] }, TODAY), /entry_does_not_balance/)
  assert.equal((db().prepare('select count(*) n from entries').get() as any).n, 0)
})
