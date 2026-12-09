// Leads store a free-text source plus leftover import columns in extra.
// There is no campaign, ad or UTM column. Matching uses those strings only.
export type LeadSnapshot = {
  id: string
  source: string
  product: string
  extra: Record<string, unknown>
  createdAt: string
}
export type Hierarchy = {
  campaigns: Map<string, { id: string; name: string; currency: string | null }>
  adsets: Map<string, { id: string; campaignId: string }>
  ads: Map<string, { id: string; campaignId: string; adsetId: string }>
  names: Map<string, string>
  duplicateIds: number
}
export type LeadMatch = {
  leadId: string
  how: 'id' | 'name'
  campaignId: string
  adsetId: string | null
  adId: string | null
  product: string
  createdAt: string
}
export type MatchSummary = {
  matches: LeadMatch[]
  scanned: number
  matchedById: number
  matchedByName: number
  metaSourcedUnmatched: number
  orphanIds: number
}
type Level = 'ad' | 'adset' | 'campaign'
const META_SOURCES = new Set([
  'facebook', 'fb', 'instagram', 'ig', 'meta', 'facebook_ads', 'fb_ads', 'instagram_ads', 'ig_ads',
  'meta_ads', 'facebook_lead_ads', 'lead_ad', 'lead_ads', 'publicidad_meta', 'publicidad_facebook', 'publicidad_instagram',
])
const SOURCE_KEYS = new Set(['utm_source', 'source', 'origen', 'fuente', 'plataforma', 'medio'])
const NAME_KEYS = new Set(['utm_campaign', 'campana', 'campana_nombre', 'campaign', 'campaign_name', 'nombre_campana', 'nombre_de_campana'])
const AD_KEYS = new Set(['ad_id', 'adid', 'meta_ad_id', 'fb_ad_id', 'anuncio_id', 'id_anuncio', 'utm_content', 'utm_id'])
const ADSET_KEYS = new Set(['adset_id', 'ad_set_id', 'adsetid', 'conjunto_id', 'id_conjunto', 'meta_adset_id'])
const CAMPAIGN_KEYS = new Set(['campaign_id', 'campaignid', 'meta_campaign_id', 'fb_campaign_id', 'id_campana', 'utm_campaign'])
const rank: Record<Level, number> = { ad: 3, adset: 2, campaign: 1 }

export function fold(value: string) {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/ /g, '_')
}
function stripKey(key: string) {
  return key.replace(/^\d+:/, '')
}
function tokens(value: string) {
  const trimmed = value.trim()
  if (!trimmed) return []
  return [trimmed, ...trimmed.split(/[^A-Za-z0-9]+/).filter(part => part.length > 0)]
}
function numericId(value: string) {
  return /^\d{6,20}$/.test(value.trim())
}
function extraEntries(extra: Record<string, unknown>) {
  const entries: { key: string; value: string }[] = []
  for (const [rawKey, rawValue] of Object.entries(extra)) {
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number' && typeof rawValue !== 'boolean') continue
    const value = String(rawValue).trim()
    if (!value) continue
    entries.push({ key: fold(stripKey(rawKey)), value })
  }
  return entries
}
function remember<T>(map: Map<string, T>, id: string, value: T, duplicates: Set<string>) {
  if (!id) return
  if (map.has(id)) { duplicates.add(id); map.delete(id); return }
  if (duplicates.has(id)) return
  map.set(id, value)
}
export function buildHierarchy(input: {
  campaigns: { id: string; name: string; currency: string | null }[]
  adsets: { id: string; name: string; campaignId: string }[]
  ads: { id: string; name: string; campaignId: string; adsetId: string }[]
}): Hierarchy {
  const duplicates = new Set<string>()
  const campaigns = new Map<string, { id: string; name: string; currency: string | null }>()
  const adsets = new Map<string, { id: string; campaignId: string }>()
  const ads = new Map<string, { id: string; campaignId: string; adsetId: string }>()
  for (const campaign of input.campaigns) remember(campaigns, campaign.id, campaign, duplicates)
  for (const adset of input.adsets) if (adset.campaignId) remember(adsets, adset.id, adset, duplicates)
  for (const ad of input.ads) if (ad.campaignId && ad.adsetId) remember(ads, ad.id, ad, duplicates)
  const names = new Map<string, string>()
  const repeated = new Set<string>()
  for (const campaign of campaigns.values()) {
    const name = fold(campaign.name)
    if (name.length < 4) continue
    if (names.has(name) || repeated.has(name)) { names.delete(name); repeated.add(name); continue }
    names.set(name, campaign.id)
  }
  return { campaigns, adsets, ads, names, duplicateIds: duplicates.size }
}
function known(tree: Hierarchy, level: Level, id: string) {
  if (level === 'ad') return tree.ads.has(id)
  if (level === 'adset') return tree.adsets.has(id)
  return tree.campaigns.has(id)
}
function metaSource(source: string, entries: { key: string; value: string }[]) {
  if (/fbclid/i.test(source)) return true
  const values = [source]
  for (const entry of entries) {
    if (entry.key === 'fbclid') return true
    if (SOURCE_KEYS.has(entry.key)) values.push(entry.value)
  }
  return values.some(value => tokens(value).some(token => META_SOURCES.has(fold(token))))
}
export function matchLeads(leads: LeadSnapshot[], tree: Hierarchy): MatchSummary {
  const summary: MatchSummary = { matches: [], scanned: leads.length, matchedById: 0, matchedByName: 0, metaSourcedUnmatched: 0, orphanIds: 0 }
  for (const lead of leads) {
    const entries = extraEntries(lead.extra)
    let best: { level: Level; id: string } | null = null
    let orphan = false
    const consider = (level: Level, id: string, fromKey: boolean) => {
      const trimmed = id.trim()
      if (!trimmed) return
      if (known(tree, level, trimmed)) {
        if (!best || rank[level] > rank[best.level]) best = { level, id: trimmed }
        return
      }
      if (fromKey && numericId(trimmed)) orphan = true
    }
    const scanTokens = (value: string, level: Level | null, fromKey: boolean) => {
      for (const token of tokens(value)) {
        if (tree.ads.has(token)) consider('ad', token, false)
        else if (tree.adsets.has(token)) consider('adset', token, false)
        else if (tree.campaigns.has(token)) consider('campaign', token, false)
        else if (level && fromKey) consider(level, token, true)
      }
    }
    scanTokens(lead.source, null, false)
    for (const entry of entries) {
      const level = AD_KEYS.has(entry.key) ? 'ad' : ADSET_KEYS.has(entry.key) ? 'adset' : CAMPAIGN_KEYS.has(entry.key) ? 'campaign' : null
      scanTokens(entry.value, level, level !== null)
    }
    if (best) {
      const chosen: { level: Level; id: string } = best
      const ad = chosen.level === 'ad' ? tree.ads.get(chosen.id) : undefined
      const adset = chosen.level === 'adset' ? tree.adsets.get(chosen.id) : ad ? tree.adsets.get(ad.adsetId) : undefined
      const campaignId = ad?.campaignId ?? adset?.campaignId ?? (chosen.level === 'campaign' ? chosen.id : '')
      if (!campaignId || !tree.campaigns.has(campaignId)) { summary.orphanIds++; continue }
      summary.matches.push({
        leadId: lead.id, how: 'id', campaignId, adsetId: ad?.adsetId ?? adset?.id ?? null,
        adId: ad?.id ?? null, product: lead.product, createdAt: lead.createdAt,
      })
      summary.matchedById++
      continue
    }
    if (orphan) { summary.orphanIds++; continue }
    const nameValues = [lead.source]
    for (const entry of entries) if (NAME_KEYS.has(entry.key) && !numericId(entry.value)) nameValues.push(entry.value)
    const campaignId = nameValues.map(value => tree.names.get(fold(value))).find((id): id is string => Boolean(id))
    if (campaignId) {
      summary.matches.push({
        leadId: lead.id, how: 'name', campaignId, adsetId: null, adId: null, product: lead.product, createdAt: lead.createdAt,
      })
      summary.matchedByName++
      continue
    }
    if (metaSource(lead.source, entries)) summary.metaSourcedUnmatched++
  }
  return summary
}
