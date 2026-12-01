// How each record from the other apps becomes entries in the books.
//   Invoice sent (Revenue Engine)      accrual: customers owe us total / income subtotal + sales tax collected
//   Payment received                   accrual: bank (or Stripe on the way) / customers owe us
//                                      cash:    bank / income + sales tax, in the invoice's proportions
//   Payment taken by another company   (e.g. PSA's card payments run through AI Solutions' Stripe)
//                                      this company: owed to us by that company, instead of bank
//                                      that company: Stripe on the way / we owe this company
//   Receipt confirmed (Receipts)       expense account of its category (business share) + owner draws
//                                      (personal share) / bank
//   Money Desk win                     bank / flip sales for money in; cost of items bought / bank for money out
import { accountFor, ensureCompany, type EntryInput, syncEntry } from './store.ts'

export interface RevenueCompany { id: string; name: string; processedBy: string }
export interface RevenueInvoice { id: string; companyId: string; number: string; kind: string; status: string; issueDate: string; subtotalCents: number; taxCents: number; totalCents: number }
export interface RevenuePayment { id: string; invoiceId: string; amountCents: number; date: string; method: string }
export interface ReceiptRecord { id: string; company: string; status: string; vendor: string; date: string; totalCents: number; category: string; businessPercent: number }
export interface DeskWin { id: string; play: string; summary: string; moneyIn: number; moneyOut: number; finishedAt: string }

const BOOKED_STATUSES = new Set(['sent', 'paid'])
const CARD = /card|stripe|online|tap|link/i

// Company names differ a little between apps ("AI Solutions" vs "AI Solutions LLC"); match on the main words.
export function sameCompany(a: string, b: string) {
  const key = (s: string) => s.toLowerCase().replace(/\b(llc|inc|co|company|the)\b|[^a-z0-9]/g, '')
  return key(a) === key(b) && key(a) !== ''
}
export function canonical(name: string, known: string[]) { return known.find(k => sameCompany(k, name)) || name }

// Split a payment between income and sales tax in the invoice's proportions; tax gets the rounding remainder last.
export function splitPayment(amount: number, invoice: RevenueInvoice) {
  if (!invoice.totalCents || !invoice.taxCents) return { income: amount, tax: 0 }
  const tax = Math.round(amount * invoice.taxCents / invoice.totalCents)
  return { income: amount - tax, tax }
}

export function invoiceEntry(invoice: RevenueInvoice, company: string): EntryInput | null {
  if (invoice.kind !== 'invoice' || !BOOKED_STATUSES.has(invoice.status) || invoice.totalCents <= 0) return null
  return { company, date: invoice.issueDate, memo: `Invoice ${invoice.number}`, source: 'revenue:invoice', sourceRef: invoice.id, basis: 'accrual', lines: [
    { account: '1100', debitCents: invoice.totalCents }, { account: '4000', creditCents: invoice.subtotalCents }, { account: '2100', creditCents: invoice.taxCents },
  ] }
}

// The entries one payment makes, in each company it touches.
export function paymentEntries(payment: RevenuePayment, invoice: RevenueInvoice, company: string, processor: string): EntryInput[] {
  if (payment.amountCents <= 0 || invoice.kind !== 'invoice') return []
  const viaOther = Boolean(processor) && !sameCompany(processor, company) && CARD.test(payment.method)
  const money = viaOther ? '1500' : CARD.test(payment.method) ? '1010' : '1000'
  const memo = `Payment on invoice ${invoice.number}${viaOther ? ` (taken by ${processor})` : ''}`
  const { income, tax } = splitPayment(payment.amountCents, invoice)
  const out: EntryInput[] = [
    { company, date: payment.date, memo, source: 'revenue:payment', sourceRef: payment.id, basis: 'accrual', lines: [{ account: money, debitCents: payment.amountCents }, { account: '1100', creditCents: payment.amountCents }] },
    { company, date: payment.date, memo, source: 'revenue:payment', sourceRef: `${payment.id}:cash`, basis: 'cash', lines: [{ account: money, debitCents: payment.amountCents }, { account: '4000', creditCents: income }, { account: '2100', creditCents: tax }] },
  ]
  if (viaOther) out.push({ company: processor, date: payment.date, memo: `Took a card payment for ${company} (invoice ${invoice.number})`, source: 'revenue:payment', sourceRef: `${payment.id}:processor`,
    lines: [{ account: '1010', debitCents: payment.amountCents }, { account: '2500', creditCents: payment.amountCents }] })
  return out
}

export function receiptEntry(receipt: ReceiptRecord, company: string): EntryInput | null {
  if (receipt.status !== 'confirmed' || receipt.totalCents <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(receipt.date)) return null
  const personal = receipt.category === 'Personal (not deductible)'
  const share = personal ? 0 : Math.max(0, Math.min(100, Number(receipt.businessPercent ?? 100)))
  const business = Math.round(receipt.totalCents * share / 100)
  return { company, date: receipt.date, memo: `Receipt: ${receipt.vendor || 'unknown store'}`, source: 'receipts:receipt', sourceRef: receipt.id, lines: [
    { account: accountFor(company, receipt.category), debitCents: business }, { account: '3100', debitCents: receipt.totalCents - business, memo: 'personal share' },
    { account: '1000', creditCents: receipt.totalCents },
  ] }
}

export function winEntries(win: DeskWin, company: string): EntryInput[] {
  const date = String(win.finishedAt || '').slice(0, 10)
  const cents = (n: number) => Math.round(Number(n || 0) * 100)
  const out: EntryInput[] = []
  if (cents(win.moneyIn) > 0) out.push({ company, date, memo: `Money Desk: ${win.summary || win.play}`, source: 'moneydesk:win', sourceRef: `${win.id}:in`, lines: [{ account: '1000', debitCents: cents(win.moneyIn) }, { account: '4200', creditCents: cents(win.moneyIn) }] })
  if (cents(win.moneyOut) > 0) out.push({ company, date, memo: `Money Desk: ${win.summary || win.play} (cost)`, source: 'moneydesk:win', sourceRef: `${win.id}:out`, lines: [{ account: '5100', debitCents: cents(win.moneyOut) }, { account: '1000', creditCents: cents(win.moneyOut) }] })
  return out
}

// Bring the books in line with everything the apps hold right now. Records that disappeared are reversed.
export function applyRevenue(data: { companies: RevenueCompany[]; invoices: RevenueInvoice[]; payments: RevenuePayment[] }, today: string) {
  const counts: Record<string, number> = {}
  const tally = (r: string) => { counts[r] = (counts[r] || 0) + 1 }
  const companyName = new Map(data.companies.map(c => [c.id, ensureCompany(c.name)]))
  const processorOf = new Map(data.companies.map(c => [c.id, c.processedBy ? ensureCompany(canonical(c.processedBy, data.companies.map(x => x.name))) : '']))
  const invoices = new Map(data.invoices.map(i => [i.id, i]))
  for (const invoice of data.invoices) {
    const company = companyName.get(invoice.companyId)
    if (company) tally(syncEntry('revenue:invoice', invoice.id, company, invoiceEntry(invoice, company), today))
  }
  for (const payment of data.payments) {
    const invoice = invoices.get(payment.invoiceId)
    const company = invoice && companyName.get(invoice.companyId)
    if (!invoice || !company) continue
    const processor = processorOf.get(invoice.companyId) || ''
    const wanted = paymentEntries(payment, invoice, company, processor)
    const byRef = new Map(wanted.map(e => [e.sourceRef, e]))
    for (const ref of [payment.id, `${payment.id}:cash`, `${payment.id}:processor`]) {
      const entry = byRef.get(ref)
      if (entry) tally(syncEntry('revenue:payment', ref, entry.company, entry, today))
      else if (processor) tally(syncEntry('revenue:payment', ref, processor, null, today))
    }
  }
  return counts
}

export function applyReceipts(receipts: ReceiptRecord[], knownCompanies: string[], today: string) {
  const counts: Record<string, number> = {}
  for (const receipt of receipts) {
    if (!receipt.company || /^Unassigned/.test(receipt.company)) continue
    const company = ensureCompany(canonical(receipt.company, knownCompanies))
    const r = syncEntry('receipts:receipt', receipt.id, company, receiptEntry(receipt, company), today)
    counts[r] = (counts[r] || 0) + 1
  }
  return counts
}

// Which company each Money Desk play's money belongs to. Junk and unwanted cars are a Power Source revenue
// stream (Brandon, Nov 30); every other play goes to the default company (AI Solutions unless set otherwise).
export const PLAY_COMPANY: Record<string, string> = {
  'junk-car-sweep': 'Power Source Automotive', 'car-deal-hunter': 'Power Source Automotive', 'car-listing-sweep': 'Power Source Automotive',
}
export const companyForPlay = (play: string, fallback: string) => PLAY_COMPANY[play] || fallback

export function applyWins(wins: DeskWin[], fallbackCompany: string, today: string) {
  const counts: Record<string, number> = {}
  for (const win of wins) {
    const name = ensureCompany(canonical(companyForPlay(win.play, fallbackCompany), [...new Set([fallbackCompany, ...Object.values(PLAY_COMPANY)])]))
    const wanted = new Map(winEntries(win, name).map(e => [e.sourceRef, e]))
    for (const ref of [`${win.id}:in`, `${win.id}:out`]) { const r = syncEntry('moneydesk:win', ref, name, wanted.get(ref) || null, today); counts[r] = (counts[r] || 0) + 1 }
  }
  return counts
}
