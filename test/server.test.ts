import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { db, resetForTests } from '../src/store.ts'
import { createBooksServer, periodRange } from '../src/server.ts'

const SECRET = 's'.repeat(40)
const env = { NODE_ENV: 'production', BOOKS_PROXY_SECRET: SECRET, REVENUE_PROXY_SECRET: 'r'.repeat(40), RECEIPTS_PROXY_SECRET: 'p'.repeat(40), MONEY_DESK_KEY: 'desk', REVENUE_ENGINE_URL: 'http://rev', RECEIPTS_URL: 'http://rcp', MONEY_DESK_URL: 'http://desk' }
const month = new Date().toISOString().slice(0, 7)
const asked: string[] = []
const fakeApps = (async (url: string, init: any) => {
  asked.push(`${url} ${JSON.stringify(init.headers)}`)
  const json = (b: unknown) => new Response(JSON.stringify(b))
  if (url === 'http://rev/revenue/api/ledger') return init.headers['x-revenue-proxy-secret'] === 'r'.repeat(40) ? json({
    companies: [{ id: 'c1', name: 'BHM Enterprises', processedBy: '' }],
    invoices: [{ id: 'i1', companyId: 'c1', number: 'BHM-1001', kind: 'invoice', status: 'paid', issueDate: `${month}-02`, subtotalCents: 200000, taxCents: 0, totalCents: 200000 }],
    payments: [{ id: 'p1', invoiceId: 'i1', amountCents: 200000, date: `${month}-05`, method: 'check' }] }) : new Response('{}', { status: 403 })
  if (url === 'http://rcp/receipts/api/ledger') return json({ receipts: [{ id: 'r1', company: 'BHM Enterprises', status: 'confirmed', vendor: 'Staples', date: `${month}-03`, totalCents: 5000, category: 'Office expense', businessPercent: 100 }] })
  if (url.startsWith('http://desk/api/wins')) throw new Error('connect ECONNREFUSED')
  return new Response('{}', { status: 404 })
}) as any

let base = ''
let server: any
before(async () => {
  resetForTests(); db(':memory:')
  server = createBooksServer({ env, fetchImpl: fakeApps })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())
const admin = { 'x-books-proxy-secret': SECRET, 'x-books-role': 'platform_admin' }

test('nothing opens without the shared secret and an administrator', async () => {
  assert.equal((await fetch(`${base}/books`)).status, 403)
  assert.equal((await fetch(`${base}/books`, { headers: { 'x-books-proxy-secret': SECRET, 'x-books-role': 'member' } })).status, 403)
  assert.equal((await fetch(`${base}/healthz`)).status, 200)
})

test('Sync now books the apps\' records; a Money Desk that is down is noted and the rest still syncs', async () => {
  const r = await fetch(`${base}/books/sync`, { method: 'POST', headers: { ...admin, 'content-type': 'application/x-www-form-urlencoded' }, body: 'back=/books', redirect: 'manual' })
  assert.equal(r.status, 303)
  const msg = decodeURIComponent(r.headers.get('location')!)
  assert.match(msg, /Invoices: 3 booked\./)
  assert.match(msg, /Receipts: 1 booked\./)
  assert.match(msg, /Money Desk: The Money Desk connect ECONNREFUSED\./)
  const home = await (await fetch(`${base}/books?company=BHM%20Enterprises&basis=cash`, { headers: admin })).text()
  assert.match(home, /\$1,950\.00/)
  assert.match(home, /The books balance, on both bases/)
  const summary = await (await fetch(`${base}/books/api/summary`, { headers: admin })).json()
  assert.deepEqual(summary.companies[0].month, { cash: 195000, accrual: 195000 })
  assert.equal(summary.checks.ok, true)
})

test('a bank statement upload matches, and the journal downloads for the accountant', async () => {
  const boundary = 'xyz'
  const csv = `Date,Description,Amount\n${month.slice(5)}/06/${month.slice(0, 4)},DEPOSIT,2000.00\n${month.slice(5)}/09/${month.slice(0, 4)},BANK FEE,-15.00\n`
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="company"\r\n\r\nBHM Enterprises\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="s.csv"\r\nContent-Type: text/csv\r\n\r\n${csv}\r\n--${boundary}--\r\n`
  const r = await fetch(`${base}/books/statement`, { method: 'POST', headers: { ...admin, 'content-type': `multipart/form-data; boundary=${boundary}` }, body, redirect: 'manual' })
  assert.match(decodeURIComponent(r.headers.get('location')!), /2 new lines, 1 matched to the books/)
  const home = await (await fetch(`${base}/books?company=BHM%20Enterprises`, { headers: admin })).text()
  assert.match(home, /BANK FEE/)
  const journal = await (await fetch(`${base}/books/journal.csv?company=BHM%20Enterprises&basis=cash`, { headers: admin })).text()
  assert.match(journal, /^Date,Memo,From,Account,Account name,Debit,Credit\n/)
  assert.match(journal, /"Receipt: Staples",receipts:receipt,6030,"Office expense",50\.00,0\.00/)
  assert.doesNotMatch(journal, /,1100,/, 'the cash journal has no receivable lines')
})

test('periods', () => {
  assert.deepEqual(periodRange('last-month', new Date('2026-03-15T12:00:00Z')), { from: '2026-02-01', to: '2026-02-28' })
  assert.deepEqual(periodRange('month', new Date('2026-12-15T12:00:00Z')), { from: '2026-12-01', to: '2026-12-31' })
})
