import { createHmac } from 'node:crypto'

export class MetaGraphError extends Error {
  readonly kind: 'expired' | 'permission' | 'rate' | 'unavailable'
  constructor(kind: 'expired' | 'permission' | 'rate' | 'unavailable') {
    super('Meta Ads no respondió')
    this.kind = kind
  }
}
export type ParsedInsight = {
  campaignId: string
  campaignName: string
  adsetId: string
  adsetName: string
  adId: string
  adName: string
  objective: string
  spend: number | null
  impressions: number
  reach: number | null
  clicks: number
  results: number
  currency: string
  date: string
}
export type AccountBundle = {
  id: string
  name: string
  currency: string
  active: boolean | null
  totals: ParsedInsight | null
  daily: ParsedInsight[]
  campaigns: ParsedInsight[]
  adsets: ParsedInsight[]
  ads: ParsedInsight[]
  missing: string[]
  truncated: boolean
  failure: 'permission' | 'unavailable' | null
}
type Slice = { rows: ParsedInsight[]; missing: boolean; truncated: boolean; kind: MetaGraphError['kind'] | null }

const LEAD_ACTIONS = [
  'onsite_conversion.lead_grouped', 'lead', 'offsite_conversion.fb_pixel_lead', 'onsite_web_lead',
  'offsite_conversion.lead', 'onsite_conversion.messaging_conversation_started_7d',
]
const fields = [
  'campaign_id', 'campaign_name', 'adset_id', 'adset_name', 'ad_id', 'ad_name', 'objective',
  'spend', 'impressions', 'reach', 'clicks', 'actions', 'account_currency',
].join(',')

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
}
function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}
function amount(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) return Number(value)
  return null
}
function count(value: unknown) {
  const number = amount(value)
  return number === null ? null : Math.round(number)
}
function leadResults(actions: unknown) {
  const values = new Map<string, number>()
  if (!Array.isArray(actions)) return 0
  for (const item of actions) {
    const row = asObject(item)
    if (!row) continue
    const value = count(row.value)
    if (text(row.action_type) && value !== null) values.set(text(row.action_type), value)
  }
  for (const type of LEAD_ACTIONS) {
    const value = values.get(type)
    if (value) return value
  }
  return 0
}
export function parseInsight(raw: unknown): ParsedInsight | null {
  const row = asObject(raw)
  if (!row) return null
  const impressions = count(row.impressions)
  const clicks = count(row.clicks)
  if (impressions === null || clicks === null) return null
  const currency = text(row.account_currency)
  const date = text(row.date_start)
  return {
    campaignId: text(row.campaign_id), campaignName: text(row.campaign_name), adsetId: text(row.adset_id),
    adsetName: text(row.adset_name), adId: text(row.ad_id), adName: text(row.ad_name), objective: text(row.objective),
    spend: row.spend === undefined ? null : amount(row.spend), impressions, reach: row.reach === undefined ? null : count(row.reach),
    clicks, results: leadResults(row.actions), currency: /^[A-Z]{3}$/.test(currency) ? currency : '',
    date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '',
  }
}
function problemFrom(status: number, body: unknown) {
  const code = Number(asObject(asObject(body)?.error)?.code)
  if (code === 190 || code === 102 || status === 401) return new MetaGraphError('expired')
  if (code === 10 || code === 200 || code === 294 || status === 403) return new MetaGraphError('permission')
  if (status === 429 || [4, 17, 32, 613, 80000, 80003, 80004].includes(code)) return new MetaGraphError('rate')
  return new MetaGraphError('unavailable')
}
function sanitizeNext(raw: string, proof?: string) {
  let url: URL
  try { url = new URL(raw) } catch { return null }
  if (url.protocol !== 'https:' || url.hostname !== 'graph.facebook.com' || url.username || url.password || url.port) return null
  url.searchParams.delete('access_token')
  if (proof) url.searchParams.set('appsecret_proof', proof)
  else url.searchParams.delete('appsecret_proof')
  return url.href
}
function emptyBundle(id: string, failure: AccountBundle['failure']): AccountBundle {
  return {
    id, name: id, currency: '', active: null, totals: null, daily: [], campaigns: [], adsets: [], ads: [],
    missing: ['totals', 'daily', 'campaigns', 'adsets', 'ads'], truncated: false, failure,
  }
}

export function createMetaGraph(options: { token: string; appSecret?: string; version: string; fetcher?: typeof fetch }) {
  const fetcher = options.fetcher ?? fetch
  const proof = options.appSecret ? createHmac('sha256', options.appSecret).update(options.token).digest('hex') : undefined
  async function request(url: URL, signal: AbortSignal) {
    if (proof) url.searchParams.set('appsecret_proof', proof)
    const response = await fetcher(url, {
      headers: { Authorization: `Bearer ${options.token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    })
    const body: unknown = await response.json().catch(() => null)
    if (!response.ok) throw problemFrom(response.status, body)
    return body
  }
  function endpoint(path: string) {
    return new URL(`https://graph.facebook.com/${options.version}/${path.replace(/^\//, '')}`)
  }
  async function insights(accountId: string, query: Record<string, string>, signal: AbortSignal): Promise<Slice> {
    const rows: ParsedInsight[] = []
    let next: string | null = null
    let truncated = false
    try {
      for (let page = 0; page < 20; page++) {
        const url = next ? new URL(next) : endpoint(`${accountId}/insights`)
        if (!next) for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
        const body = asObject(await request(url, signal))
        const data = Array.isArray(body?.data) ? body.data : null
        if (!data) return { rows, missing: true, truncated, kind: 'unavailable' }
        for (const item of data) {
          const row = parseInsight(item)
          if (row) rows.push(row)
          else truncated = true
        }
        const candidate = text(asObject(body?.paging)?.next)
        if (!candidate) return { rows, missing: false, truncated, kind: null }
        next = sanitizeNext(candidate, proof)
        if (!next) return { rows, missing: true, truncated: true, kind: 'unavailable' }
      }
      return { rows, missing: false, truncated: true, kind: null }
    } catch (error) {
      if (error instanceof MetaGraphError && error.kind === 'expired') throw error
      if (rows.length) return { rows, missing: true, truncated: true, kind: error instanceof MetaGraphError ? error.kind : 'unavailable' }
      return { rows, missing: true, truncated: false, kind: error instanceof MetaGraphError ? error.kind : 'unavailable' }
    }
  }
  async function readAccount(accountId: string, since: string, until: string, signal: AbortSignal): Promise<AccountBundle> {
    const timeRange = JSON.stringify({ since, until })
    const base = { time_range: timeRange, use_account_attribution_setting: 'true', limit: '100', fields }
    const profileUrl = endpoint(accountId)
    profileUrl.searchParams.set('fields', 'name,currency,account_status')
    const [profileResult, totals, daily, campaigns, adsets, ads] = await Promise.all([
      request(profileUrl, signal).then(
        body => ({ body, kind: null as MetaGraphError['kind'] | null }),
        error => {
          if (error instanceof MetaGraphError && error.kind === 'expired') throw error
          return { body: null, kind: error instanceof MetaGraphError ? error.kind : 'unavailable' as const }
        },
      ),
      insights(accountId, { ...base, level: 'account' }, signal),
      insights(accountId, { ...base, level: 'account', time_increment: '1' }, signal),
      insights(accountId, { ...base, level: 'campaign' }, signal),
      insights(accountId, { ...base, level: 'adset' }, signal),
      insights(accountId, { ...base, level: 'ad' }, signal),
    ])
    const profile = asObject(profileResult.body)
    const slices = { totals, daily, campaigns, adsets, ads }
    const missing = Object.entries(slices).filter(([, slice]) => slice.missing).map(([name]) => name)
    const kinds = [profileResult.kind, totals.kind, daily.kind, campaigns.kind, ads.kind, adsets.kind].filter((kind): kind is 'permission' | 'unavailable' | 'rate' => kind === 'permission' || kind === 'unavailable' || kind === 'rate')
    const failure = missing.length === 5 && kinds.includes('permission') ? 'permission' : missing.length === 5 ? 'unavailable' : null
    const currency = text(profile?.currency)
    return {
      id: accountId,
      name: text(profile?.name) || accountId,
      currency: /^[A-Z]{3}$/.test(currency) ? currency : totals.rows[0]?.currency || campaigns.rows[0]?.currency || '',
      active: profile?.account_status === undefined ? null : profile.account_status === 1,
      totals: totals.rows[0] ?? null,
      daily: daily.rows.filter(row => row.date >= since && row.date <= until),
      campaigns: campaigns.rows.filter(row => row.campaignId),
      adsets: adsets.rows.filter(row => row.adsetId && row.campaignId),
      ads: ads.rows.filter(row => row.adId && row.adsetId && row.campaignId),
      missing, truncated: Object.values(slices).some(slice => slice.truncated), failure,
    }
  }
  return {
    async readAccounts(accountIds: string[], since: string, until: string, signal: AbortSignal) {
      const bundles: AccountBundle[] = []
      for (const accountId of accountIds) {
        try { bundles.push(await readAccount(accountId, since, until, signal)) }
        catch (error) {
          if (error instanceof MetaGraphError && error.kind === 'expired') throw error
          bundles.push(emptyBundle(accountId, error instanceof MetaGraphError && error.kind === 'permission' ? 'permission' : 'unavailable'))
        }
      }
      return bundles
    },
  }
}
