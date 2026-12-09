import type { AccountBundle, ParsedInsight } from './meta-graph.ts'
import { buildHierarchy, matchLeads, type LeadSnapshot } from './meta-match.ts'

export type ProductCounts = { cubiko: number; zyro: number; toki: number; estudio: number; unassigned: number }
export type MetaMetrics = {
  spend: number | null
  impressions: number
  reach: number | null
  clicks: number
  ctr: number | null
  cpc: number | null
  cpm: number | null
  results: number
  costPerResult: number | null
  matchedLeads: number
  costPerMatchedLead: number | null
  nameMatchedLeads: number
  inboxConsultations: number | null
  costPerInboxConsultation: number | null
  products: ProductCounts
}
export type MetaRow = MetaMetrics & {
  id: string
  name: string
  accountId: string
  accountName: string
  campaignId: string
  campaignName: string
  adsetId: string | null
  adsetName: string | null
  adId: string | null
  adName: string | null
  objective: string | null
}
export type DailyPoint = { date: string; spend: number | null; impressions: number; clicks: number; results: number; matchedLeads: number }
export type MetaGroup = { currency: string | null; accountIds: string[]; totals: MetaMetrics; daily: DailyPoint[]; campaigns: MetaRow[]; adsets: MetaRow[]; ads: MetaRow[] }
export type MetaMatching = {
  scanned: number
  truncated: boolean
  failed: boolean
  matched: number
  matchedById: number
  matchedByName: number
  metaSourcedUnmatched: number
  orphanIds: number
  inboxConsultations: number | null
  inboxUnmatched: number | null
  inboxAvailable: boolean
  gaps: string[]
}
export type MetaReport = {
  state: 'ready' | 'partial' | 'not_configured' | 'expired' | 'permission_required' | 'unavailable'
  notice: string
  updatedAt: string | null
  stale: boolean
  accounts: { id: string; name: string; currency: string | null; active: boolean | null }[]
  groups: MetaGroup[]
  matching: MetaMatching
}
type Level = 'campaign' | 'adset' | 'ad'
type Acc = {
  id: string
  name: string
  accountId: string
  accountName: string
  campaignId: string
  campaignName: string
  adsetId: string | null
  adsetName: string | null
  adId: string | null
  adName: string | null
  objective: string | null
  currency: string
  spend: number | null
  impressions: number
  reach: number | null
  clicks: number
  results: number
  leads: Set<string>
  nameLeads: Set<string>
  inbox: number
  products: ProductCounts
}
type InboxRow = { adId: string | null; campaignId: string | null; consultations: number }
type GroupAcc = { currency: string; accountIds: string[]; totals: Acc; campaigns: Acc[]; adsets: Acc[]; ads: Acc[]; daily: Map<string, DailyPoint> | null }

const dayMs = 86_400_000
const round = (value: number) => Math.round(value * 1e6) / 1e6
export function argentinaDay(iso: string) {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? new Date(ms - 3 * 3600_000).toISOString().slice(0, 10) : null
}
function emptyProducts(): ProductCounts {
  return { cubiko: 0, zyro: 0, toki: 0, estudio: 0, unassigned: 0 }
}
function addProduct(target: ProductCounts, product: string) {
  if (product === 'cubiko' || product === 'zyro' || product === 'toki' || product === 'estudio') target[product] += 1
  else target.unassigned += 1
}
function shell(currency: string): Acc {
  return {
    id: '', name: '', accountId: '', accountName: '', campaignId: '', campaignName: '', adsetId: null, adsetName: null,
    adId: null, adName: null, objective: null, currency, spend: 0, impressions: 0, reach: null, clicks: 0, results: 0,
    leads: new Set(), nameLeads: new Set(), inbox: 0, products: emptyProducts(),
  }
}
function addMoney(current: number | null, value: number | null) {
  if (current === null || value === null) return null
  return round(current + value)
}
function absorb(target: Acc, row: ParsedInsight, keepReach: boolean) {
  target.spend = addMoney(target.spend, row.spend)
  target.impressions += row.impressions
  target.clicks += row.clicks
  target.results += row.results
  target.reach = keepReach ? row.reach : null
  if (!target.objective && row.objective) target.objective = row.objective
}
function accFrom(row: ParsedInsight, bundle: AccountBundle, level: Level, reach: number | null): Acc {
  const currency = bundle.currency || row.currency
  const campaignName = row.campaignName || row.campaignId
  const base = shell(currency)
  base.accountId = bundle.id
  base.accountName = bundle.name
  base.campaignId = row.campaignId
  base.campaignName = campaignName
  base.objective = row.objective || null
  base.spend = row.spend
  base.impressions = row.impressions
  base.reach = reach
  base.clicks = row.clicks
  base.results = row.results
  if (level === 'campaign') {
    base.id = row.campaignId
    base.name = campaignName
  } else if (level === 'adset') {
    base.id = row.adsetId
    base.name = row.adsetName || row.adsetId
    base.adsetId = row.adsetId
    base.adsetName = row.adsetName || row.adsetId
  } else {
    base.id = row.adId
    base.name = row.adName || row.adId
    base.adsetId = row.adsetId
    base.adsetName = row.adsetName || row.adsetId
    base.adId = row.adId
    base.adName = row.adName || row.adId
  }
  return base
}
function put(map: Map<string, Acc>, blocked: Set<string>, id: string, acc: Acc) {
  if (!id || blocked.has(id)) return
  if (map.has(id)) { map.delete(id); blocked.add(id); return }
  map.set(id, acc)
}
function rowsOf(bundle: AccountBundle, level: Level): Acc[] {
  const source = level === 'campaign' ? bundle.campaigns : level === 'adset' ? bundle.adsets : bundle.ads
  const missing = bundle.missing.includes(level === 'campaign' ? 'campaigns' : level === 'adset' ? 'adsets' : 'ads')
  if (!missing) return source.map(row => accFrom(row, bundle, level, row.reach))
  if (level === 'ad' || bundle.ads.length === 0) return []
  const grouped = new Map<string, Acc>()
  for (const row of bundle.ads) {
    const id = level === 'campaign' ? row.campaignId : row.adsetId
    const current = grouped.get(id)
    if (!current) {
      const created = accFrom(row, bundle, level, null)
      created.reach = null
      grouped.set(id, created)
    } else absorb(current, row, false)
  }
  return [...grouped.values()]
}
function metrics(acc: Acc, inboxKnown: boolean): MetaMetrics {
  const matchedLeads = acc.leads.size
  const inbox = inboxKnown ? acc.inbox : null
  return {
    spend: acc.spend, impressions: acc.impressions, reach: acc.reach, clicks: acc.clicks,
    ctr: acc.impressions > 0 ? round(acc.clicks / acc.impressions * 100) : null,
    cpc: acc.spend !== null && acc.clicks > 0 ? round(acc.spend / acc.clicks) : null,
    cpm: acc.spend !== null && acc.impressions > 0 ? round(acc.spend / acc.impressions * 1000) : null,
    results: acc.results,
    costPerResult: acc.spend !== null && acc.results > 0 ? round(acc.spend / acc.results) : null,
    matchedLeads,
    costPerMatchedLead: acc.spend !== null && matchedLeads > 0 ? round(acc.spend / matchedLeads) : null,
    nameMatchedLeads: acc.nameLeads.size,
    inboxConsultations: inbox,
    costPerInboxConsultation: acc.spend !== null && inbox ? round(acc.spend / inbox) : null,
    products: acc.products,
  }
}
function toRow(acc: Acc, inboxKnown: boolean): MetaRow {
  return {
    ...metrics(acc, inboxKnown), id: acc.id, name: acc.name, accountId: acc.accountId, accountName: acc.accountName,
    campaignId: acc.campaignId, campaignName: acc.campaignName, adsetId: acc.adsetId, adsetName: acc.adsetName,
    adId: acc.adId, adName: acc.adName, objective: acc.objective,
  }
}
function bySpend(a: MetaRow, b: MetaRow) {
  return (b.spend ?? -1) - (a.spend ?? -1) || a.name.localeCompare(b.name, 'es')
}
function eachDay(since: string, until: string) {
  const days: string[] = []
  let cursor = Date.parse(`${since}T00:00:00Z`)
  const end = Date.parse(`${until}T00:00:00Z`)
  if (!Number.isFinite(cursor) || !Number.isFinite(end) || end < cursor) return days
  for (let guard = 0; guard < 400 && cursor <= end; guard++) {
    days.push(new Date(cursor).toISOString().slice(0, 10))
    cursor += dayMs
  }
  return days
}
function rememberLead(acc: Acc | undefined, leadId: string, how: 'id' | 'name', product: string) {
  if (!acc || acc.leads.has(leadId)) return
  acc.leads.add(leadId)
  if (how === 'name') acc.nameLeads.add(leadId)
  addProduct(acc.products, product)
}
const emptyMatching = (gaps: string[]): MetaMatching => ({
  scanned: 0, truncated: false, failed: false, matched: 0, matchedById: 0, matchedByName: 0, metaSourcedUnmatched: 0,
  orphanIds: 0, inboxConsultations: null, inboxUnmatched: null, inboxAvailable: false, gaps,
})

export function notConfiguredReport(): MetaReport {
  return {
    state: 'not_configured', updatedAt: null, stale: false, accounts: [], groups: [],
    notice: 'Falta configurar Meta Ads en el servidor (META_ACCESS_TOKEN y META_AD_ACCOUNT_IDS).',
    matching: emptyMatching(['El permiso de lectura es ads_read. Sin esas variables el panel no consulta la cuenta publicitaria.']),
  }
}

export function buildMetaReport(input: {
  bundles: AccountBundle[]
  leads: LeadSnapshot[]
  leadScan: { truncated: boolean; failed: boolean }
  inboxRows: InboxRow[] | null
  inboxState: 'ok' | 'unavailable' | 'failed'
  since: string
  until: string
  updatedAt: string | null
  stale: boolean
  problem: 'expired' | 'permission' | 'unavailable' | null
}): MetaReport {
  const accounts = input.bundles.map(bundle => ({
    id: bundle.id, name: bundle.name, currency: bundle.currency || null, active: bundle.active,
  }))
  const failures = input.bundles.filter(bundle => bundle.failure)
  const hardEmpty = input.bundles.length === 0
  const allFailed = input.bundles.length > 0 && failures.length === input.bundles.length
  let state: MetaReport['state'] = 'ready'
  if (input.problem === 'expired' && hardEmpty) state = 'expired'
  else if ((input.problem === 'permission' && hardEmpty) || (allFailed && failures.every(bundle => bundle.failure === 'permission'))) state = 'permission_required'
  else if ((input.problem === 'unavailable' && hardEmpty) || allFailed) state = 'unavailable'
  else if (input.stale || input.problem || input.bundles.some(bundle => bundle.failure || bundle.missing.length || bundle.truncated)) state = 'partial'

  const campaignAcc = new Map<string, Acc>()
  const adsetAcc = new Map<string, Acc>()
  const adAcc = new Map<string, Acc>()
  const blocked = new Set<string>()
  const groups = new Map<string, GroupAcc>()
  for (const bundle of input.bundles.filter(bundle => !bundle.failure)) {
    const currency = bundle.currency || bundle.campaigns[0]?.currency || bundle.ads[0]?.currency || ''
    const group: GroupAcc = groups.get(currency) ?? {
      currency, accountIds: [], totals: shell(currency), campaigns: [], adsets: [], ads: [], daily: new Map<string, DailyPoint>(),
    }
    groups.set(currency, group)
    group.accountIds.push(bundle.id)
    const campaigns = rowsOf(bundle, 'campaign')
    const adsets = rowsOf(bundle, 'adset')
    const ads = rowsOf(bundle, 'ad')
    for (const row of campaigns) put(campaignAcc, blocked, row.id, row)
    for (const row of adsets) put(adsetAcc, blocked, row.id, row)
    for (const row of ads) put(adAcc, blocked, row.id, row)
    group.campaigns.push(...campaigns)
    group.adsets.push(...adsets)
    group.ads.push(...ads)
    if (!bundle.missing.includes('totals')) {
      if (bundle.totals) {
        group.totals.spend = addMoney(group.totals.spend, bundle.totals.spend)
        group.totals.impressions += bundle.totals.impressions
        group.totals.clicks += bundle.totals.clicks
        group.totals.results += bundle.totals.results
      }
      group.totals.reach = group.accountIds.length === 1 ? bundle.totals?.reach ?? 0 : null
    } else if (campaigns.length) {
      group.totals.reach = null
      for (const row of campaigns) {
        group.totals.spend = addMoney(group.totals.spend, row.spend)
        group.totals.impressions += row.impressions
        group.totals.clicks += row.clicks
        group.totals.results += row.results
      }
    } else {
      group.totals.spend = null
      group.totals.reach = null
    }
    if (bundle.missing.includes('daily') || group.daily === null) group.daily = null
    else for (const point of bundle.daily) {
      const current = group.daily.get(point.date) ?? { date: point.date, spend: 0, impressions: 0, clicks: 0, results: 0, matchedLeads: 0 }
      current.spend = addMoney(current.spend, point.spend)
      current.impressions += point.impressions
      current.clicks += point.clicks
      current.results += point.results
      group.daily.set(point.date, current)
    }
  }

  const tree = buildHierarchy({
    campaigns: [...campaignAcc.values()].map(row => ({ id: row.id, name: row.name, currency: row.currency || null })),
    adsets: [...adsetAcc.values()].map(row => ({ id: row.id, name: row.name, campaignId: row.campaignId })),
    ads: [...adAcc.values()].map(row => ({ id: row.id, name: row.name, campaignId: row.campaignId, adsetId: row.adsetId ?? '' })),
  })
  const matched = input.leadScan.failed ? null : matchLeads(input.leads, tree)
  if (matched) for (const lead of matched.matches) {
    const campaign = campaignAcc.get(lead.campaignId)
    const adset = lead.adsetId ? adsetAcc.get(lead.adsetId) : undefined
    const ad = lead.adId ? adAcc.get(lead.adId) : undefined
    rememberLead(ad, lead.leadId, lead.how, lead.product)
    rememberLead(adset, lead.leadId, lead.how, lead.product)
    rememberLead(campaign, lead.leadId, lead.how, lead.product)
    const currency = campaign?.currency || ad?.currency || ''
    const group = groups.get(currency)
    if (group && !group.totals.leads.has(lead.leadId)) {
      rememberLead(group.totals, lead.leadId, lead.how, lead.product)
      const day = argentinaDay(lead.createdAt)
      if (group.daily && day) {
        const point = group.daily.get(day) ?? { date: day, spend: 0, impressions: 0, clicks: 0, results: 0, matchedLeads: 0 }
        point.matchedLeads += 1
        group.daily.set(day, point)
      }
    }
  }

  let inboxMatched = 0
  let inboxUnmatched = 0
  if (input.inboxState === 'ok' && input.inboxRows) {
    for (const row of input.inboxRows) {
      const ad = row.adId ? adAcc.get(row.adId) : undefined
      const adset = ad?.adsetId ? adsetAcc.get(ad.adsetId) : undefined
      const campaign = ad?.campaignId ? campaignAcc.get(ad.campaignId) : row.campaignId ? campaignAcc.get(row.campaignId) : undefined
      if (!campaign && !ad) { inboxUnmatched += row.consultations; continue }
      inboxMatched += row.consultations
      if (ad) ad.inbox += row.consultations
      if (adset) adset.inbox += row.consultations
      if (campaign) {
        campaign.inbox += row.consultations
        const group = groups.get(campaign.currency)
        if (group) group.totals.inbox += row.consultations
      }
    }
  }
  const inboxKnown = input.inboxState === 'ok'

  const rendered: MetaGroup[] = [...groups.values()].map(group => {
    const days = group.daily
    const daily = days ? eachDay(input.since, input.until).map(date => days.get(date) ?? { date, spend: 0, impressions: 0, clicks: 0, results: 0, matchedLeads: 0 }) : []
    return {
      currency: group.currency || null,
      accountIds: group.accountIds,
      totals: metrics(group.totals, inboxKnown),
      daily, campaigns: group.campaigns.map(row => toRow(row, inboxKnown)).sort(bySpend),
      adsets: group.adsets.map(row => toRow(row, inboxKnown)).sort(bySpend),
      ads: group.ads.map(row => toRow(row, inboxKnown)).sort(bySpend),
    }
  }).sort((a, b) => (a.currency ?? '').localeCompare(b.currency ?? ''))

  const gaps = [
    'Los leads no tienen columnas de campaña, anuncio ni UTM. El cruce usa el origen y las columnas extra de una importación cuando traen un id de Meta.',
    'Un nombre de campaña cuenta solo si es único en el período y coincide con el origen o con utm_campaign.',
    'El resultado de Meta es un solo tipo de acción (formulario, pixel o conversación iniciada), no la suma: Meta suele repetir el mismo evento.',
    'El alcance es el del período en cada nivel. No se suma entre anuncios, cuentas ni días.',
    'La inversión sigue la zona horaria de la cuenta publicitaria. El período elegido usa días de Argentina.',
  ]
  if (input.inboxState === 'unavailable') gaps.push('No se cruzan las consultas de WhatsApp: la atribución de Inbox no está disponible en este proceso.')
  if (input.inboxState === 'failed') gaps.push('No se pudieron leer las consultas atribuidas de WhatsApp.')
  if (input.leadScan.failed) gaps.push('No se pudieron leer los leads del período.')
  if (input.leadScan.truncated) gaps.push('Se leyeron solo los primeros 10.000 leads del período.')
  if (matched?.orphanIds) gaps.push(`${matched.orphanIds} lead(s) citan un id de Meta sin entrega en el período.`)
  if (matched?.metaSourcedUnmatched) gaps.push(`${matched.metaSourcedUnmatched} lead(s) tienen origen Meta pero no un id que coincida con una campaña del período.`)
  if (matched?.matchedByName) gaps.push(`${matched.matchedByName} lead(s) se asignaron por nombre de campaña, no por id.`)
  if (tree.duplicateIds) gaps.push('Hay identificadores repetidos entre cuentas; esos anuncios no se cruzan con leads.')
  if (input.bundles.some(bundle => bundle.missing.length || bundle.truncated || bundle.failure)) gaps.push('Faltan algunos desgloses de Meta. Esas filas pueden estar incompletas.')
  if ([...groups.values()].some(group => group.accountIds.length > 1)) gaps.push('Hay más de una cuenta en la misma moneda: el alcance total no se suma.')

  const notices: Record<MetaReport['state'], string> = {
    not_configured: notConfiguredReport().notice,
    expired: 'El token de Meta venció o fue revocado. Renová META_ACCESS_TOKEN con un token de larga duración o de usuario del sistema.',
    permission_required: 'El token no puede leer la cuenta publicitaria. Hace falta ads_read y que el usuario del sistema vea esa cuenta.',
    unavailable: 'Meta Ads no respondió. Volvé a intentar en unos minutos.',
    partial: [
      input.stale ? 'Meta Ads no respondió. Mostramos la última consulta guardada.' : '',
      input.problem === 'expired' ? 'El token está vencido: estos números no se actualizan hasta renovarlo.' : '',
      input.problem === 'permission' ? 'El token ya no tiene permiso de lectura.' : '',
      !input.stale && input.problem !== 'expired' && input.problem !== 'permission' ? 'La consulta a Meta quedó incompleta. Mostramos lo que sí llegó.' : '',
    ].filter(Boolean).join(' '),
    ready: rendered.every(group => group.campaigns.length === 0 && group.ads.length === 0) ? 'No hubo entrega de anuncios en el período.' : '',
  }
  return {
    state, notice: notices[state], updatedAt: input.updatedAt, stale: input.stale, accounts, groups: rendered,
    matching: {
      scanned: input.leadScan.failed ? 0 : input.leads.length,
      truncated: input.leadScan.truncated, failed: input.leadScan.failed,
      matched: matched?.matches.length ?? 0, matchedById: matched?.matchedById ?? 0, matchedByName: matched?.matchedByName ?? 0,
      metaSourcedUnmatched: matched?.metaSourcedUnmatched ?? 0, orphanIds: matched?.orphanIds ?? 0,
      inboxConsultations: inboxKnown ? inboxMatched : null, inboxUnmatched: inboxKnown ? inboxUnmatched : null,
      inboxAvailable: inboxKnown, gaps,
    },
  }
}
