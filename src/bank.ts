// Checking the books against the bank. Brandon downloads each account's statement as a CSV once a month
// and drops it in. Each bank line is matched to a booked money movement of the same amount within 5 days.
// What's left over is the useful part: money in the bank the books don't know about, and booked money
// the bank never saw.
import { createHash, randomUUID } from 'node:crypto'
import { BooksError, clean, db } from './store.ts'

// Bank CSVs differ: find the date, description and amount columns by their headers; a debit/credit pair works too.
export function parseCsv(text: string) {
  const rows: string[][] = []
  for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
    if (!raw.trim()) continue
    const cells: string[] = []; let cell = '', quoted = false
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]
      if (quoted) { if (ch === '"' && raw[i + 1] === '"') { cell += '"'; i++ } else if (ch === '"') quoted = false; else cell += ch }
      else if (ch === '"') quoted = true
      else if (ch === ',') { cells.push(cell); cell = '' }
      else cell += ch
    }
    cells.push(cell); rows.push(cells.map(c => c.trim()))
  }
  if (rows.length < 2) throw new BooksError('empty_statement')
  const head = rows[0].map(h => h.toLowerCase())
  const find = (...names: RegExp[]) => head.findIndex(h => names.some(n => n.test(h)))
  const date = find(/^(posted |transaction |post )?date/, /date/), desc = find(/desc|memo|payee|details|name/)
  const amount = find(/^amount/, /amount/), debit = find(/debit|withdraw|money out/), credit = find(/credit|deposit|money in/)
  if (date < 0 || desc < 0 || (amount < 0 && (debit < 0 || credit < 0))) throw new BooksError('statement_columns_not_found')
  const money = (v: string) => { const neg = /^\(.*\)$/.test(v) || /^-/.test(v); const n = Math.round(Number(v.replace(/[$,()\s-]/g, '')) * 100); return Number.isFinite(n) ? (neg ? -n : n) : NaN }
  const day = (v: string) => {
    const m = v.match(/^(\d{4})-(\d{2})-(\d{2})/) || null
    if (m) return `${m[1]}-${m[2]}-${m[3]}`
    const us = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/)
    return us ? `${us[3].length === 2 ? `20${us[3]}` : us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}` : ''
  }
  return rows.slice(1).map(r => {
    const cents = amount >= 0 ? money(r[amount] || '') : (money(r[credit] || '0') || 0) - Math.abs(money(r[debit] || '0') || 0)
    return { date: day(r[date] || ''), description: clean(r[desc], 200), amountCents: cents }
  }).filter(r => r.date && Number.isFinite(r.amountCents) && r.amountCents !== 0)
}

export function importStatement(company: string, text: string, account = '1000') {
  const lines = parseCsv(text)
  const importId = randomUUID()
  let added = 0, skipped = 0
  const insert = db().prepare('insert or ignore into bank_lines(id, company, account, date, description, amount_cents, import_id, fingerprint) values (?,?,?,?,?,?,?,?)')
  const seen = new Map<string, number>()
  for (const l of lines) {
    const base = `${company}|${account}|${l.date}|${l.amountCents}|${l.description}`
    const n = (seen.get(base) || 0) + 1; seen.set(base, n)   // two identical lines on one statement are two real lines
    const r = insert.run(randomUUID(), company, account, l.date, l.description, l.amountCents, importId, createHash('sha256').update(`${base}|${n}`).digest('hex'))
    if (r.changes) added++; else skipped++
  }
  const matched = match(company)
  return { added, skipped, matched }
}

// Match bank lines to booked money movements (bank and Stripe accounts) of the same amount within 5 days.
export function match(company: string) {
  const open = db().prepare("select * from bank_lines where company = ? and matched_line = '' order by date").all(company) as any[]
  const used = new Set((db().prepare("select matched_line from bank_lines where company = ? and matched_line <> ''").all(company) as any[]).map(r => String(r.matched_line)))
  const candidates = db().prepare(`select l.rowid id, e.date, l.debit_cents - l.credit_cents cents from lines l join entries e on e.id = l.entry_id
    where e.company = ? and l.account in ('1000', '1010') and e.basis in ('both', 'accrual') and e.reverses = '' and e.reversed_by = ''`).all(company) as any[]
  let matched = 0
  const days = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000
  for (const line of open) {
    const hit = candidates.filter(c => !used.has(String(c.id)) && Number(c.cents) === Number(line.amount_cents) && days(c.date, line.date) <= 5)
      .sort((a, b) => days(a.date, line.date) - days(b.date, line.date))[0]
    if (!hit) continue
    used.add(String(hit.id))
    db().prepare('update bank_lines set matched_line = ? where id = ?').run(String(hit.id), line.id)
    matched++
  }
  return matched
}

export function unmatched(company: string) {
  const inBankOnly = (db().prepare("select date, description, amount_cents from bank_lines where company = ? and matched_line = '' order by date desc limit 100").all(company) as any[])
    .map(r => ({ date: r.date, description: r.description, amountCents: Number(r.amount_cents) }))
  const lastBank = (db().prepare('select max(date) d, min(date) f from bank_lines where company = ?').get(company) as any)
  if (!lastBank?.d) return { inBankOnly, inBooksOnly: [], statementThrough: '' }
  const used = new Set((db().prepare("select matched_line from bank_lines where company = ? and matched_line <> ''").all(company) as any[]).map(r => String(r.matched_line)))
  const inBooksOnly = (db().prepare(`select l.rowid id, e.date, e.memo, l.debit_cents - l.credit_cents cents from lines l join entries e on e.id = l.entry_id
    where e.company = ? and l.account = '1000' and e.basis in ('both', 'accrual') and e.reverses = '' and e.reversed_by = '' and e.date >= ? and e.date <= ? order by e.date desc limit 100`).all(company, lastBank.f, lastBank.d) as any[])
    .filter(r => !used.has(String(r.id))).map(r => ({ date: r.date, description: r.memo, amountCents: Number(r.cents) }))
  return { inBankOnly, inBooksOnly, statementThrough: String(lastBank.d) }
}
