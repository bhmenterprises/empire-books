// Reports from the books: profit and loss, balance sheet and the checks that prove the books are sound.
// Every report takes a basis: 'cash' (income when paid) or 'accrual' (income when invoiced).
import { accounts, companies, db, type Basis } from './store.ts'

type ReportBasis = Exclude<Basis, 'both'>
const SIGN: Record<string, number> = { asset: 1, expense: 1, liability: -1, equity: -1, income: -1 }

function balances(company: string, basis: ReportBasis, { from = '0000-00-00', to = '9999-12-31' } = {}) {
  const rows = db().prepare(`select l.account, sum(l.debit_cents) d, sum(l.credit_cents) c from lines l join entries e on e.id = l.entry_id
    where e.company = ? and e.basis in ('both', ?) and e.date >= ? and e.date <= ? group by l.account`).all(company, basis, from, to) as any[]
  return new Map(rows.map(r => [String(r.account), { debit: Number(r.d), credit: Number(r.c) }]))
}

export function profitAndLoss(company: string, from: string, to: string, basis: ReportBasis) {
  const b = balances(company, basis, { from, to })
  const pick = (type: string) => accounts(company).filter(a => a.type === type).map(a => {
    const x = b.get(a.code) || { debit: 0, credit: 0 }
    return { code: a.code, name: a.name, cents: (x.debit - x.credit) * SIGN[type] }
  }).filter(r => r.cents !== 0)
  const income = pick('income'), expenses = pick('expense')
  const incomeCents = income.reduce((t, r) => t + r.cents, 0), expenseCents = expenses.reduce((t, r) => t + r.cents, 0)
  return { company, from, to, basis, income, expenses, incomeCents, expenseCents, profitCents: incomeCents - expenseCents }
}

export function balanceSheet(company: string, asOf: string, basis: ReportBasis) {
  const b = balances(company, basis, { to: asOf })
  const rows = accounts(company).map(a => { const x = b.get(a.code) || { debit: 0, credit: 0 }; return { ...a, cents: (x.debit - x.credit) * SIGN[a.type] } }).filter(r => r.cents !== 0)
  const sum = (type: string) => rows.filter(r => r.type === type).reduce((t, r) => t + r.cents, 0)
  const earnings = sum('income') - sum('expense')
  return { company, asOf, basis, rows, assetsCents: sum('asset'), liabilitiesCents: sum('liability'), equityCents: sum('equity') + earnings, earningsCents: earnings }
}

// The checks: every company's books balance on both bases, and what companies owe each other matches.
export function checks() {
  const problems: string[] = []
  for (const company of companies()) {
    for (const basis of ['cash', 'accrual'] as const) {
      const b = balances(company, basis)
      let d = 0, c = 0
      for (const x of b.values()) { d += x.debit; c += x.credit }
      if (d !== c) problems.push(`${company} (${basis}): debits and credits differ by ${(d - c) / 100}`)
      const sheet = balanceSheet(company, '9999-12-31', basis)
      if (sheet.assetsCents !== sheet.liabilitiesCents + sheet.equityCents) problems.push(`${company} (${basis}): the balance sheet doesn't balance`)
    }
  }
  const total = (code: string) => Number((db().prepare(`select coalesce(sum(l.debit_cents - l.credit_cents), 0) n from lines l join entries e on e.id = l.entry_id where l.account = ? and e.basis in ('both', 'accrual')`).get(code) as any).n)
  const owedTo = total('1500'), owedBy = -total('2500')
  if (owedTo !== owedBy) problems.push(`What our companies say they're owed ($${(owedTo / 100).toFixed(2)}) doesn't match what they say they owe ($${(owedBy / 100).toFixed(2)})`)
  return { ok: problems.length === 0, problems }
}

// What each company owes the others right now (from "we owe our other companies" entries).
export function intercompany() {
  const rows = db().prepare(`select e.company, sum(l.credit_cents - l.debit_cents) owed from lines l join entries e on e.id = l.entry_id
    where l.account = '2500' and e.basis in ('both', 'accrual') group by e.company having owed <> 0`).all() as any[]
  return rows.map(r => ({ company: String(r.company), owesCents: Number(r.owed) }))
}

export function receivables(company: string) {
  const b = balances(company, 'accrual').get('1100') || { debit: 0, credit: 0 }
  return b.debit - b.credit
}
