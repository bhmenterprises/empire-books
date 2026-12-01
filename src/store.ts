// The books: one database holding a set of double-entry books for each company.
// Every entry has lines that balance (debits = credits) or it is refused. Entries come from the other
// apps (invoices and payments from the Revenue Engine, receipts from Receipts, Money Desk wins) and are
// keyed by where they came from, so pulling the same record twice never books it twice. When a record
// changes (an invoice voided, a receipt's amount fixed), the old entry is reversed and a new one booked,
// so history is never edited in place.
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

export class BooksError extends Error {
  code: string; status: number
  constructor(code: string, status = 400) { super(code); this.code = code; this.status = status }
}

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense'
export interface Account { company: string; code: string; name: string; type: AccountType }
export interface Line { account: string; debitCents?: number; creditCents?: number; memo?: string }
// basis: 'both' for entries every report uses; 'accrual' only for invoice-time entries (income when invoiced);
// 'cash' only for payment-time income (income when paid). Each basis's books balance on their own.
export type Basis = 'both' | 'accrual' | 'cash'
export interface EntryInput { company: string; date: string; memo: string; source: string; sourceRef: string; lines: Line[]; basis?: Basis }

// The chart of accounts each company starts with. Expense accounts follow the Receipts app's IRS
// Schedule C categories, so a receipt lands in the account of the same name.
export const CHART: Array<[string, string, AccountType]> = [
  ['1000', 'Bank', 'asset'], ['1010', 'Card payments on the way (Stripe)', 'asset'], ['1100', 'Customers owe us (receivable)', 'asset'],
  ['1500', 'Owed to us by our other companies', 'asset'],
  ['2100', 'Sales tax collected', 'liability'], ['2500', 'We owe our other companies', 'liability'],
  ['3000', "Owner's equity", 'equity'], ['3100', 'Owner draws and personal spending', 'equity'],
  ['4000', 'Sales and service income', 'income'], ['4100', 'Referral fee income', 'income'], ['4200', 'Vehicle and item sales (flips)', 'income'],
  ['5000', 'Cost of goods sold: parts and materials', 'expense'], ['5100', 'Cost of vehicles and items bought', 'expense'],
  ['6000', 'Car and truck expenses (fuel)', 'expense'], ['6010', 'Car and truck expenses (other)', 'expense'], ['6020', 'Supplies', 'expense'],
  ['6030', 'Office expense', 'expense'], ['6040', 'Advertising', 'expense'], ['6050', 'Software and subscriptions (other expense)', 'expense'],
  ['6060', 'Utilities', 'expense'], ['6070', 'Rent or lease', 'expense'], ['6080', 'Insurance (other than health)', 'expense'],
  ['6090', 'Legal and professional services', 'expense'], ['6100', 'Taxes and licenses', 'expense'], ['6110', 'Repairs and maintenance', 'expense'],
  ['6120', 'Travel', 'expense'], ['6130', 'Meals (usually 50% deductible)', 'expense'], ['6140', 'Contract labor', 'expense'],
  ['6150', 'Wages', 'expense'], ['6160', 'Bank and merchant fees (other expense)', 'expense'], ['6170', 'Other expense', 'expense'],
  ['6900', 'Uncategorized (review)', 'expense'],
]

let database: DatabaseSync | null = null
export function db(path = process.env.BOOKS_DB || '/var/lib/empire-books/books.sqlite'): DatabaseSync {
  if (database) return database
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  database = new DatabaseSync(path)
  database.exec(`
    pragma journal_mode = wal; pragma foreign_keys = on;
    create table if not exists accounts (company text not null, code text not null, name text not null, type text not null, primary key (company, code));
    create table if not exists entries (id text primary key, company text not null, date text not null, memo text not null, source text not null,
      source_ref text not null, basis text not null default 'both', fingerprint text not null, reverses text not null default '', reversed_by text not null default '', created_at text not null);
    create index if not exists entries_by_ref on entries(source, source_ref);
    create index if not exists entries_by_date on entries(company, date);
    create table if not exists lines (entry_id text not null references entries(id), account text not null, debit_cents integer not null default 0,
      credit_cents integer not null default 0, memo text not null default '');
    create index if not exists lines_by_entry on lines(entry_id);
    create table if not exists bank_lines (id text primary key, company text not null, account text not null default '1000', date text not null,
      description text not null, amount_cents integer not null, matched_line text not null default '', import_id text not null, fingerprint text not null unique);
    create table if not exists sync_state (source text primary key, at text not null, note text not null default '');
  `)
  return database
}
export function resetForTests() { database?.close(); database = null }

const DAY = /^\d{4}-\d{2}-\d{2}$/
const clean = (v: unknown, n = 200) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

export function ensureCompany(company: string) {
  const name = clean(company, 80)
  if (!name) throw new BooksError('company_required')
  const insert = db().prepare('insert or ignore into accounts(company, code, name, type) values (?,?,?,?)')
  for (const [code, label, type] of CHART) insert.run(name, code, label, type)
  return name
}
export const companies = () => (db().prepare('select distinct company from accounts order by company').all() as any[]).map(r => String(r.company))
export const accounts = (company: string): Account[] => (db().prepare('select * from accounts where company = ? order by code').all(company) as any[]).map(r => ({ company: r.company, code: r.code, name: r.name, type: r.type }))
export function accountFor(company: string, name: string) {
  const row = db().prepare('select code from accounts where company = ? and name = ?').get(company, name) as any
  return row ? String(row.code) : '6900'
}

// Same content in = same fingerprint, so a record pulled again with no change books nothing.
function fingerprint(input: EntryInput) {
  return createHash('sha256').update(JSON.stringify([input.company, input.date, input.basis || 'both', input.lines.map(l => [l.account, l.debitCents || 0, l.creditCents || 0])])).digest('hex').slice(0, 24)
}

function insertEntry(input: EntryInput, extra: { reverses?: string } = {}) {
  const debits = input.lines.reduce((t, l) => t + (l.debitCents || 0), 0)
  const credits = input.lines.reduce((t, l) => t + (l.creditCents || 0), 0)
  if (!DAY.test(input.date)) throw new BooksError('bad_date')
  if (debits !== credits || debits <= 0) throw new BooksError('entry_does_not_balance')
  for (const l of input.lines) {
    if ((l.debitCents || 0) < 0 || (l.creditCents || 0) < 0 || !Number.isInteger(l.debitCents || 0) || !Number.isInteger(l.creditCents || 0)) throw new BooksError('bad_amount')
    if (!db().prepare('select 1 from accounts where company = ? and code = ?').get(input.company, l.account)) throw new BooksError('unknown_account')
  }
  const id = randomUUID()
  if (!['both', 'accrual', 'cash'].includes(input.basis || 'both')) throw new BooksError('bad_basis')
  db().prepare('insert into entries(id, company, date, memo, source, source_ref, basis, fingerprint, reverses, created_at) values (?,?,?,?,?,?,?,?,?,?)')
    .run(id, input.company, input.date, clean(input.memo, 300), input.source, input.sourceRef, input.basis || 'both', fingerprint(input), extra.reverses || '', new Date().toISOString())
  const line = db().prepare('insert into lines(entry_id, account, debit_cents, credit_cents, memo) values (?,?,?,?,?)')
  for (const l of input.lines) if ((l.debitCents || 0) || (l.creditCents || 0)) line.run(id, l.account, l.debitCents || 0, l.creditCents || 0, clean(l.memo, 200))
  return id
}

const linesOf = (id: string) => (db().prepare('select account, debit_cents, credit_cents, memo from lines where entry_id = ?').all(id) as any[])
  .map(r => ({ account: String(r.account), debitCents: Number(r.debit_cents), creditCents: Number(r.credit_cents), memo: String(r.memo) }))
const liveEntries = (source: string, sourceRef: string, company?: string) => (db().prepare(`select * from entries where source = ? and source_ref = ? and reverses = '' and reversed_by = ''${company ? ' and company = ?' : ''}`)
  .all(...[source, sourceRef, ...(company ? [company] : [])]) as any[])

function reverse(entry: any, date: string, why: string) {
  const id = insertEntry({ company: entry.company, date, memo: `Reverses: ${entry.memo} (${why})`, source: entry.source, sourceRef: entry.source_ref, basis: entry.basis,
    lines: linesOf(entry.id).map(l => ({ account: l.account, debitCents: l.creditCents, creditCents: l.debitCents, memo: l.memo })) }, { reverses: entry.id })
  db().prepare('update entries set reversed_by = ? where id = ?').run(id, entry.id)
  return id
}

// Book what a source record should look like now. Unchanged: nothing happens. Changed: the old entry is
// reversed and the new one booked. null (the record is gone, voided or not ready): the old one is reversed.
export function syncEntry(source: string, sourceRef: string, company: string, want: EntryInput | null, today: string) {
  const run = () => {
    const live = liveEntries(source, sourceRef, company)
    if (want && live.length === 1 && live[0].fingerprint === fingerprint(want)) return 'same'
    for (const entry of live) reverse(entry, today >= entry.date ? today : entry.date, want ? 'changed' : 'removed')
    if (!want) return live.length ? 'reversed' : 'none'
    insertEntry(want)
    return live.length ? 'rebooked' : 'booked'
  }
  db().exec('begin')
  try { const result = run(); db().exec('commit'); return result } catch (error) { db().exec('rollback'); throw error }
}

export function postManual(input: Omit<EntryInput, 'source' | 'sourceRef'>) {
  ensureCompany(input.company)
  return insertEntry({ ...input, source: 'manual', sourceRef: randomUUID() })
}

export const markSynced = (source: string, note = '') => db().prepare('insert or replace into sync_state(source, at, note) values (?,?,?)').run(source, new Date().toISOString(), clean(note, 300))
export const syncStatus = () => (db().prepare('select * from sync_state order by source').all() as any[]).map(r => ({ source: r.source, at: r.at, note: r.note }))
export { linesOf, insertEntry, clean, DAY }
