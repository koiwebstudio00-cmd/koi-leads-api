import type { MachineCommand } from '../campaigns/machine-store.ts'
import { fetchMetaAd, type MetaAdDetails } from './meta-ad.ts'

export async function backfillUnresolvedAds(command: MachineCommand, resolveAd: (adId: string) => Promise<MetaAdDetails | null>, fallbackAdAccountId: string | null, limit = 10) {
  const ids = await command<string[]>('list_unresolved_ads', { limit })
  const pending = Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : []
  let updated = 0
  for (const adId of pending) {
    const details = await resolveAd(adId)
    if (!details?.name && !details?.campaignName && !details?.adSetName) continue
    await command('apply_ad_names', {
      adId,
      name: details.name,
      campaignId: details.campaignId,
      campaignName: details.campaignName,
      adSetId: details.adSetId,
      adSetName: details.adSetName,
      headline: details.headline,
      body: details.body,
      imageUrl: details.imageUrl,
      adAccountId: details.accountId || fallbackAdAccountId,
    })
    updated += 1
  }
  return { pending: pending.length, updated }
}

export async function resolveStoredAd(adId: string, token: string) {
  return fetchMetaAd(adId, token)
}
