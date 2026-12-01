// Pulls everything from the other apps on this server and brings the books in line. Runs every 30 minutes
// and on "Sync now". Each app is read on its own: one that's down is noted and the others still sync.
import { applyReceipts, applyRevenue, applyWins } from './posting.ts'
import { companies, markSynced } from './store.ts'

export interface SyncSettings {
  revenueUrl?: string; revenueSecret?: string; receiptsUrl?: string; receiptsSecret?: string
  deskUrl?: string; deskKey?: string; moneyWingCompany?: string
}
export function syncSettings(env = process.env): SyncSettings {
  return {
    revenueUrl: env.REVENUE_ENGINE_URL || 'http://127.0.0.1:10100', revenueSecret: env.REVENUE_PROXY_SECRET || '',
    receiptsUrl: env.RECEIPTS_URL || 'http://127.0.0.1:10200', receiptsSecret: env.RECEIPTS_PROXY_SECRET || '',
    deskUrl: env.MONEY_DESK_URL || 'http://127.0.0.1:8710', deskKey: env.MONEY_DESK_KEY || '',
    moneyWingCompany: env.BOOKS_MONEY_WING_COMPANY || 'AI Solutions',
  }
}

const today = () => new Date().toISOString().slice(0, 10)
async function getJson(url: string, headers: Record<string, string>, fetchImpl: typeof fetch) {
  const r = await fetchImpl(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(15_000) })
  if (!r.ok) throw new Error(r.status === 403 || r.status === 401 ? 'refused the shared secret' : `answered ${r.status}`)
  return r.json() as Promise<any>
}

export async function syncAll(settings = syncSettings(), fetchImpl: typeof fetch = fetch) {
  const report: Record<string, string> = {}
  if (settings.revenueSecret) {
    try {
      const data = await getJson(`${settings.revenueUrl}/revenue/api/ledger`, { 'x-revenue-proxy-secret': settings.revenueSecret, 'x-revenue-role': 'platform_admin', 'x-revenue-user': 'books' }, fetchImpl)
      const counts = applyRevenue(data, today())
      report.revenue = describe(counts); markSynced('revenue', report.revenue)
    } catch (error) { report.revenue = `The Revenue Engine ${(error as Error).message}.`; markSynced('revenue', report.revenue) }
  } else report.revenue = 'Not linked.'
  if (settings.receiptsSecret) {
    try {
      const data = await getJson(`${settings.receiptsUrl}/receipts/api/ledger`, { 'x-receipts-proxy-secret': settings.receiptsSecret, 'x-receipts-role': 'platform_admin', 'x-receipts-user': 'books' }, fetchImpl)
      const counts = applyReceipts(data.receipts || [], companies(), today())
      report.receipts = describe(counts); markSynced('receipts', report.receipts)
    } catch (error) { report.receipts = `Receipts ${(error as Error).message}.`; markSynced('receipts', report.receipts) }
  } else report.receipts = 'Not linked.'
  if (settings.deskKey) {
    try {
      const wins = await getJson(`${settings.deskUrl}/api/wins?limit=500`, { 'x-desk-key': settings.deskKey }, fetchImpl)
      const counts = applyWins((Array.isArray(wins) ? wins : []).map((w: any) => ({ id: String(w.id ?? w.run_id ?? `${w.play}:${w.finished_at}`), play: String(w.play || ''), summary: String(w.summary || ''), moneyIn: Number(w.money_in || 0), moneyOut: Number(w.money_out || 0), finishedAt: String(w.finished_at || '') })).filter((w: any) => w.finishedAt), settings.moneyWingCompany || 'AI Solutions', today())
      report.moneyDesk = describe(counts); markSynced('money desk', report.moneyDesk)
    } catch (error) { report.moneyDesk = `The Money Desk ${(error as Error).message}.`; markSynced('money desk', report.moneyDesk) }
  } else report.moneyDesk = 'Not linked.'
  return report
}

function describe(counts: Record<string, number>) {
  const words: Record<string, string> = { booked: 'booked', rebooked: 'corrected', reversed: 'reversed', same: 'unchanged' }
  const parts = Object.entries(counts).filter(([k, n]) => n && k !== 'none').map(([k, n]) => `${n} ${words[k] || k}`)
  return parts.length ? parts.join(', ') + '.' : 'Nothing to book yet.'
}
