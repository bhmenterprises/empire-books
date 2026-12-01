// The Books screens: one page per company with this period's profit (cash or accrual), what customers owe,
// what the companies owe each other, the soundness checks and the bank check. Plain HTML, works on a phone.
import type { profitAndLoss, balanceSheet } from './reports.ts'

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
export const money = (cents: number) => `${cents < 0 ? '−' : ''}$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="theme-color" content="#0b1220"><title>${esc(title)}</title>
<style>
body{margin:0;font:15px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;background:#0b1220;color:#e5e7eb}
main{max-width:860px;margin:0 auto;padding:18px}
h1{font-size:22px;margin:4px 0 2px}h2{font-size:15px;text-transform:uppercase;letter-spacing:.05em;color:#94a3b8;margin:22px 0 8px}
a{color:#67e8f9}.muted{color:#94a3b8}.card{background:rgba(255,255,255,.04);border-radius:14px;padding:12px 14px;margin:8px 0}
table{width:100%;border-collapse:collapse}td{padding:5px 0;border-bottom:1px solid rgba(255,255,255,.06)}td.n{text-align:right;font-variant-numeric:tabular-nums}
.tabs a{display:inline-block;padding:6px 12px;border-radius:999px;background:rgba(255,255,255,.06);margin:0 6px 6px 0;text-decoration:none;color:#e5e7eb}
.tabs a.on{background:#0e7490}.big{font-size:26px;font-weight:600}.ok{color:#6ee7b7}.bad{color:#fca5a5}
button,input,select{font:inherit;border-radius:10px;border:1px solid #334155;background:#0f172a;color:#e5e7eb;padding:8px 10px}
button{background:#0e7490;border:0;cursor:pointer}.flash{background:#064e3b;padding:10px 14px;border-radius:10px}
</style></head><body><main>${body}</main></body></html>`
}

type PL = ReturnType<typeof profitAndLoss>
type BS = ReturnType<typeof balanceSheet>
export interface HomeView {
  company: string; companies: string[]; basis: 'cash' | 'accrual'; period: string; from: string; to: string
  pl: PL; sheet: BS; receivableCents: number; intercompany: Array<{ company: string; owesCents: number }>
  checks: { ok: boolean; problems: string[] }; bank: { inBankOnly: any[]; inBooksOnly: any[]; statementThrough: string }
  sync: Array<{ source: string; at: string; note: string }>; flash: string
}

const rows = (list: Array<{ name: string; cents: number }>) => list.length ? `<table>${list.map(r => `<tr><td>${esc(r.name)}</td><td class="n">${money(r.cents)}</td></tr>`).join('')}</table>` : '<p class="muted">None.</p>'

export function homePage(v: HomeView) {
  const link = (over: Record<string, string>) => `/books?${new URLSearchParams({ company: v.company, basis: v.basis, period: v.period, ...over })}`
  const periods: Array<[string, string]> = [['month', 'This month'], ['last-month', 'Last month'], ['year', 'This year'], ['last-year', 'Last year']]
  return page(`Books · ${v.company}`, `
${v.flash ? `<p class="flash">${esc(v.flash)}</p>` : ''}
<h1>Books</h1><p class="muted">${esc(v.from)} to ${esc(v.to)} · ${v.basis === 'cash' ? 'cash basis (income when paid)' : 'accrual basis (income when invoiced)'}</p>
<div class="tabs">${v.companies.map(c => `<a class="${c === v.company ? 'on' : ''}" href="${esc(link({ company: c }))}">${esc(c)}</a>`).join('')}</div>
<div class="tabs">${periods.map(([k, label]) => `<a class="${k === v.period ? 'on' : ''}" href="${esc(link({ period: k }))}">${label}</a>`).join('')}
<a class="${v.basis === 'cash' ? 'on' : ''}" href="${esc(link({ basis: 'cash' }))}">Cash</a><a class="${v.basis === 'accrual' ? 'on' : ''}" href="${esc(link({ basis: 'accrual' }))}">Accrual</a></div>
<div class="card"><div class="muted">Profit</div><div class="big ${v.pl.profitCents < 0 ? 'bad' : 'ok'}">${money(v.pl.profitCents)}</div>
<div class="muted">Income ${money(v.pl.incomeCents)} · Expenses ${money(v.pl.expenseCents)}</div></div>
<h2>Income</h2><div class="card">${rows(v.pl.income)}</div>
<h2>Expenses</h2><div class="card">${rows(v.pl.expenses)}</div>
<h2>Right now</h2><div class="card"><table>
<tr><td>Customers owe ${esc(v.company)}</td><td class="n">${money(v.receivableCents)}</td></tr>
<tr><td>Everything ${esc(v.company)} has (assets)</td><td class="n">${money(v.sheet.assetsCents)}</td></tr>
<tr><td>Everything it owes (liabilities)</td><td class="n">${money(v.sheet.liabilitiesCents)}</td></tr>
<tr><td>Owner's share (equity)</td><td class="n">${money(v.sheet.equityCents)}</td></tr></table></div>
<h2>Between the companies</h2><div class="card">${v.intercompany.length ? `<table>${v.intercompany.map(r => `<tr><td>${esc(r.company)} owes the other companies</td><td class="n">${money(r.owesCents)}</td></tr>`).join('')}</table><p class="muted">For example, card payments for Power Source that came in through AI Solutions' Stripe.</p>` : '<p class="muted">Nobody owes anybody.</p>'}</div>
<h2>Checks</h2><div class="card">${v.checks.ok ? '<p class="ok">The books balance, on both bases, and what the companies owe each other matches.</p>' : `<ul class="bad">${v.checks.problems.map(p => `<li>${esc(p)}</li>`).join('')}</ul>`}</div>
<h2>Bank check</h2><div class="card">
${v.bank.statementThrough ? `<p class="muted">Statements through ${esc(v.bank.statementThrough)}.</p>
<p><b>In the bank, not in the books</b> (${v.bank.inBankOnly.length})</p>${v.bank.inBankOnly.length ? `<table>${v.bank.inBankOnly.slice(0, 25).map(r => `<tr><td>${esc(r.date)} · ${esc(r.description)}</td><td class="n">${money(r.amountCents)}</td></tr>`).join('')}</table>` : '<p class="muted">None.</p>'}
<p><b>In the books, not in the bank</b> (${v.bank.inBooksOnly.length})</p>${v.bank.inBooksOnly.length ? `<table>${v.bank.inBooksOnly.slice(0, 25).map(r => `<tr><td>${esc(r.date)} · ${esc(r.description)}</td><td class="n">${money(r.amountCents)}</td></tr>`).join('')}</table>` : '<p class="muted">None.</p>'}` : '<p class="muted">No bank statement yet. Download this account\'s statement as a CSV file from the bank and add it here.</p>'}
<form method="post" action="/books/statement" enctype="multipart/form-data"><input type="hidden" name="company" value="${esc(v.company)}">
<input type="file" name="file" accept=".csv,text/csv" required> <button>Add statement</button></form></div>
<h2>Kept up to date</h2><div class="card">${v.sync.length ? `<table>${v.sync.map(s => `<tr><td>${esc(s.source)}</td><td class="muted">${esc(s.note)} ${esc(s.at.slice(0, 16).replace('T', ' '))} UTC</td></tr>`).join('')}</table>` : '<p class="muted">Not synced yet.</p>'}
<form method="post" action="/books/sync"><input type="hidden" name="back" value="${esc(link({}))}"><button>Sync now</button></form>
<p class="muted"><a href="${esc(`/books/journal.csv?${new URLSearchParams({ company: v.company, from: v.from, to: v.to, basis: v.basis })}`)}">Download the journal (CSV) for the accountant</a></p></div>
<p class="muted">Cash or accrual: ask your accountant which one you file with. Not tax advice.</p>`)
}
