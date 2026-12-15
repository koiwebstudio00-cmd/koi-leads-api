// Koi's only Meta ad account (America/Argentina/Tucuman). META_AD_ACCOUNT_ID overrides it.
export const DEFAULT_META_AD_ACCOUNT_ID = '1824736395281654'

export function normalizeAdAccountId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const stripped = value.trim().replace(/^act_/i, '')
  return /^[0-9]{5,32}$/.test(stripped) ? stripped : null
}

export function adAccountFallback(env: Record<string, string | undefined> = process.env) {
  return normalizeAdAccountId(env.META_AD_ACCOUNT_ID) ?? DEFAULT_META_AD_ACCOUNT_ID
}

export function fillAdAccounts(value: unknown, fallback = adAccountFallback()): unknown {
  if (!fallback || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(item => fillAdAccounts(item, fallback))
  const record = value as Record<string, unknown>
  const next: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(record)) {
    if ((key === 'adOrigin' || key === 'ad_origin') && child && typeof child === 'object' && !Array.isArray(child)) {
      const origin = child as Record<string, unknown>
      const id = typeof origin.id === 'string' ? origin.id : ''
      const account = normalizeAdAccountId(origin.adAccountId)
      next[key] = id && !account && origin.kind !== 'organic' && origin.kind !== 'unknown'
        ? { ...origin, adAccountId: fallback }
        : { ...origin, ...(account ? { adAccountId: account } : {}) }
    } else if (child && typeof child === 'object') {
      next[key] = fillAdAccounts(child, fallback)
    } else {
      next[key] = child
    }
  }
  return next
}
