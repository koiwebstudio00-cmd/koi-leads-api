import { normalizeAdAccountId } from './ad-account.ts'

export type MetaAdDetails = {
  adId: string
  name: string | null
  campaignId: string | null
  campaignName: string | null
  adSetId: string | null
  adSetName: string | null
  headline: string | null
  body: string | null
  imageUrl: string | null
  accountId: string | null
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function text(value: unknown, max: number) {
  const raw = typeof value === 'string' ? value.trim() : ''
  return raw ? raw.slice(0, max) : null
}
export function paidAdId(metadata: Record<string, unknown> | null | undefined) {
  const meta = metadata ?? {}
  const ad = record(meta.adAttribution ?? meta.ad)
  const referral = record(meta.referral)
  const fromReferral = referral.source_type === 'ad' ? text(referral.source_id, 32) : null
  const fromFlat = meta.ctwa_source_type === 'ad' ? text(meta.ctwa_source_id, 32) : null
  const id = text(ad.adId, 32) || fromReferral || fromFlat
  return id && /^[0-9]{1,32}$/.test(id) ? id : null
}
export function metadataHasAccount(metadata: Record<string, unknown> | null | undefined) {
  const ad = record((metadata ?? {}).adAttribution ?? (metadata ?? {}).ad)
  return Boolean(normalizeAdAccountId(ad.adAccountId) || normalizeAdAccountId(ad.ad_account_id))
}
// Zernio copies the creative headline into adAttribution.name when the ad is not synced.
// That shared title is not an ad name, so enrichment still has to run.
export function metadataHasDistinctAdName(metadata: Record<string, unknown> | null | undefined) {
  const meta = metadata ?? {}
  const ad = record(meta.adAttribution ?? meta.ad)
  const referral = record(meta.referral)
  const name = text(ad.name, 250)
  const headline = text(referral.headline, 500) || text(meta.ctwa_headline, 500)
  return Boolean(name && name !== headline)
}
export function metadataHasCreativeName(metadata: Record<string, unknown> | null | undefined) {
  const meta = metadata ?? {}
  const ad = record(meta.adAttribution ?? meta.ad)
  const referral = record(meta.referral)
  return Boolean(text(ad.name, 250) || text(ad.campaignName, 250) || text(referral.headline, 500) || text(meta.ctwa_headline, 500))
}
export function parseMetaAd(adId: string, payload: unknown): MetaAdDetails | null {
  if (!/^[0-9]{1,32}$/.test(adId)) return null
  const ad = record(payload)
  if (text(ad.id, 32) && text(ad.id, 32) !== adId) return null
  const error = record(ad.error)
  if (error.message || error.code) return null
  const campaign = record(ad.campaign)
  const adset = record(ad.adset)
  const creative = record(ad.creative)
  return {
    adId,
    name: text(ad.name, 250),
    campaignId: text(campaign.id, 200),
    campaignName: text(campaign.name, 250),
    adSetId: text(adset.id, 200),
    adSetName: text(adset.name, 250),
    headline: text(creative.title, 500),
    body: text(creative.body, 2000),
    imageUrl: text(creative.image_url, 2000) || text(creative.thumbnail_url, 2000),
    accountId: normalizeAdAccountId(ad.account_id),
  }
}
export async function fetchMetaAd(adId: string, token: string, fetcher: typeof fetch = fetch): Promise<MetaAdDetails | null> {
  if (!/^[0-9]{1,32}$/.test(adId) || !token.trim()) return null
  const url = new URL(`https://graph.facebook.com/v21.0/${adId}`)
  url.searchParams.set('fields', 'id,name,account_id,campaign{id,name},adset{id,name},creative{title,body,image_url,thumbnail_url}')
  url.searchParams.set('access_token', token)
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(4000), redirect: 'error' })
    if (!response.ok) return null
    return parseMetaAd(adId, await response.json())
  } catch {
    return null
  }
}
