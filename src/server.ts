// Books server. It listens only on this machine (127.0.0.1). Funding OS passes /books/ pages through to it
// after checking the sign-in (administrators only), with a shared secret so nothing else can reach it.
// Jarvis reads /books/api/summary the same way.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { importStatement, unmatched } from './bank.ts'
import { homePage, page } from './pages.ts'
import { balanceSheet, checks, intercompany, profitAndLoss, receivables } from './reports.ts'
import { BooksError, companies, db, syncStatus } from './store.ts'
import { syncAll, syncSettings } from './sync.ts'

const MESSAGES: Record<string, string> = {
  empty_statement: 'That file has no transactions in it.', statement_columns_not_found: "Couldn't find the date, description and amount columns in that file.",
  company_required: 'Pick a company first.', file_too_large: 'That file is over 5 MB.',
}
const friendly = (error: unknown) => error instanceof BooksError ? (MESSAGES[error.code] || error.code) : 'Something went wrong.'

function secretOk(request: IncomingMessage, env = process.env) {
  if (env.BOOKS_AUTH_MODE === 'local_open' && env.NODE_ENV !== 'production') return true
  const expected = Buffer.from(String(env.BOOKS_PROXY_SECRET || ''))
  const given = Buffer.from(String(request.headers['x-books-proxy-secret'] || ''))
  return expected.length >= 32 && expected.length === given.length && timingSafeEqual(expected, given)
}
const admin = (request: IncomingMessage, env = process.env) => (env.BOOKS_AUTH_MODE === 'local_open' && env.NODE_ENV !== 'production') || ['platform_admin', 'local_open'].includes(String(request.headers['x-books-role'] || ''))
function sameOrigin(request: IncomingMessage) {
  const origin = request.headers.origin
  if (!origin) return true
  try { return new URL(String(origin)).host === String(request.headers['x-forwarded-host'] || request.headers.host || '') } catch { return false }
}

const SECURITY = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin' }
const send = (r: ServerResponse, status: number, html: string) => { r.writeHead(status, { ...SECURITY, 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" }); r.end(html) }
const sendJson = (r: ServerResponse, status: number, body: unknown) => { r.writeHead(status, { ...SECURITY, 'content-type': 'application/json' }); r.end(JSON.stringify(body)) }
const redirect = (r: ServerResponse, to: string) => { r.writeHead(303, { location: to, 'cache-control': 'no-store' }); r.end() }

async function readBody(request: IncomingMessage, max = 5_000_000) {
  const chunks: Buffer[] = []; let size = 0
  for await (const chunk of request) { size += (chunk as Buffer).length; if (size > max) throw new BooksError('file_too_large', 413); chunks.push(chunk as Buffer) }
  return Buffer.concat(chunks)
}
// The CSV file and the company from a plain upload form (multipart), without a library.
function formParts(body: Buffer, contentType: string) {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType)
  const out: Record<string, string> = {}
  if (!boundary) return out
  for (const part of body.toString('utf8').split(`--${boundary[1] || boundary[2]}`)) {
    const name = /name="([^"]+)"/.exec(part)?.[1]
    const start = part.indexOf('\r\n\r\n')
    if (name && start >= 0) out[name] = part.slice(start + 4).replace(/\r\n$/, '')
  }
  return out
}

export function periodRange(period: string, now = new Date()) {
  const y = now.getUTCFullYear(), m = now.getUTCMonth()
  const day = (d: Date) => d.toISOString().slice(0, 10)
  if (period === 'last-month') return { from: day(new Date(Date.UTC(y, m - 1, 1))), to: day(new Date(Date.UTC(y, m, 0))) }
  if (period === 'year') return { from: `${y}-01-01`, to: `${y}-12-31` }
  if (period === 'last-year') return { from: `${y - 1}-01-01`, to: `${y - 1}-12-31` }
  return { from: day(new Date(Date.UTC(y, m, 1))), to: day(new Date(Date.UTC(y, m + 1, 0))) }
}

// For Jarvis: this month and this year per company, both bases, plus the checks. Totals only.
export function summary(now = new Date()) {
  const month = periodRange('month', now), year = periodRange('year', now)
  return {
    companies: companies().map(company => ({
      company,
      month: { cash: profitAndLoss(company, month.from, month.to, 'cash').profitCents, accrual: profitAndLoss(company, month.from, month.to, 'accrual').profitCents },
      year: { cash: profitAndLoss(company, year.from, year.to, 'cash').profitCents, accrual: profitAndLoss(company, year.from, year.to, 'accrual').profitCents },
      receivableCents: receivables(company), unmatchedBankLines: unmatched(company).inBankOnly.length,
    })),
    intercompany: intercompany(), checks: checks(), sync: syncStatus(),
  }
}

export function journalCsv(company: string, from: string, to: string, basis: string) {
  const rows = db().prepare(`select e.date, e.memo, e.source, l.account, a.name, l.debit_cents, l.credit_cents from entries e join lines l on l.entry_id = e.id
    join accounts a on a.company = e.company and a.code = l.account where e.company = ? and e.date >= ? and e.date <= ? and e.basis in ('both', ?) order by e.date, e.created_at`).all(company, from, to, basis === 'cash' ? 'cash' : 'accrual') as any[]
  const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`
  return ['Date,Memo,From,Account,Account name,Debit,Credit', ...rows.map(r => [r.date, q(r.memo), r.source, r.account, q(r.name), (r.debit_cents / 100).toFixed(2), (r.credit_cents / 100).toFixed(2)].join(','))].join('\n') + '\n'
}

export function createBooksServer({ env = process.env, fetchImpl = fetch as typeof fetch } = {}) {
  return createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://books.local')
    const path = url.pathname.replace(/\/+$/, '') || '/'
    const method = request.method || 'GET'
    if (path === '/healthz') return sendJson(response, 200, { ok: true })
    if (!secretOk(request, env)) return send(response, 403, page('Books', '<h1>Not here</h1>'))
    if (!path.startsWith('/books')) return send(response, 404, page('Not found', '<h1>Not found</h1>'))
    if (!admin(request, env)) return send(response, 403, page('Books', '<h1>Only an administrator can open the books.</h1>'))
    if (method === 'POST' && !sameOrigin(request)) return send(response, 403, 'Blocked: this form came from another website.')
    try {
      if (method === 'GET' && path === '/books/api/summary') return sendJson(response, 200, summary())
      if (method === 'GET' && path === '/books') {
        const list = companies()
        const company = list.includes(url.searchParams.get('company') || '') ? String(url.searchParams.get('company')) : list[0] || ''
        if (!company) return send(response, 200, page('Books', '<h1>Books</h1><p>Nothing in the books yet. They fill in from the Revenue Engine, Receipts and the Money Desk.</p><form method="post" action="/books/sync"><button>Sync now</button></form>'))
        const basis = url.searchParams.get('basis') === 'accrual' ? 'accrual' : 'cash'
        const period = ['month', 'last-month', 'year', 'last-year'].includes(url.searchParams.get('period') || '') ? String(url.searchParams.get('period')) : 'month'
        const { from, to } = periodRange(period)
        return send(response, 200, homePage({ company, companies: list, basis, period, from, to, pl: profitAndLoss(company, from, to, basis), sheet: balanceSheet(company, to, basis),
          receivableCents: receivables(company), intercompany: intercompany(), checks: checks(), bank: unmatched(company), sync: syncStatus(), flash: url.searchParams.get('msg') || '' }))
      }
      if (method === 'POST' && path === '/books/sync') {
        const form = new URLSearchParams((await readBody(request, 10_000)).toString('utf8'))
        const report = await syncAll(syncSettings(env), fetchImpl)
        const back = String(form.get('back') || '/books')
        return redirect(response, `${back.startsWith('/books') ? back : '/books'}${back.includes('?') ? '&' : '?'}msg=${encodeURIComponent(`Synced. Invoices: ${report.revenue} Receipts: ${report.receipts} Money Desk: ${report.moneyDesk}`)}`)
      }
      if (method === 'POST' && path === '/books/statement') {
        const form = formParts(await readBody(request), String(request.headers['content-type'] || ''))
        const company = String(form.company || '')
        if (!companies().includes(company)) throw new BooksError('company_required')
        const r = importStatement(company, String(form.file || ''))
        return redirect(response, `/books?company=${encodeURIComponent(company)}&msg=${encodeURIComponent(`Statement added: ${r.added} new lines${r.skipped ? ` (${r.skipped} already here)` : ''}, ${r.matched} matched to the books.`)}`)
      }
      if (method === 'GET' && path === '/books/journal.csv') {
        const company = String(url.searchParams.get('company') || '')
        const from = String(url.searchParams.get('from') || '0000-01-01'), to = String(url.searchParams.get('to') || '9999-12-31')
        response.writeHead(200, { ...SECURITY, 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="journal-${company.replace(/[^A-Za-z0-9]+/g, '-')}-${from}-${to}.csv"` })
        return response.end(journalCsv(company, from, to, String(url.searchParams.get('basis') || 'accrual')))
      }
      return send(response, 404, page('Not found', '<h1>Not found</h1>'))
    } catch (error) {
      if (path === '/books/statement' || path === '/books/sync') return redirect(response, `/books?msg=${encodeURIComponent(friendly(error))}`)
      return send(response, (error as BooksError).status || 500, page('Books', `<h1>${friendly(error)}</h1>`))
    }
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  db()
  const port = Number(process.env.BOOKS_PORT || 10300)
  createBooksServer().listen(port, '127.0.0.1', () => console.log(`Books listening on 127.0.0.1:${port}`))
  const run = () => syncAll().then(r => console.log('sync', JSON.stringify(r))).catch(e => console.error('sync failed', e))
  setTimeout(run, 20_000)
  setInterval(run, 30 * 60_000)
}
