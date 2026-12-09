import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { z } from 'zod'
import type { MachineCommand } from '../campaigns/machine-store.ts'
import { ApiError, type UserStore } from '../store.ts'
import { createMetaGraph, MetaGraphError, type AccountBundle } from './meta-graph.ts'
import { buildMetaReport, notConfiguredReport, type MetaReport } from './meta-report.ts'

const day = 86_400_000
const querySchema = z.object({
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
  refresh: z.literal('1').optional(),
  account: z.string().regex(/^(?:act_)?\d{3,20}$/).optional(),
}).strict()
const inboxSchema = z.object({
  rows: z.array(z.object({
    adId: z.string().nullable(), campaignId: z.string().nullable(), consultations: z.number().nonnegative(),
  }).passthrough()),
}).passthrough()
type Cached = { at: number; bundles: AccountBundle[]; updatedAt: string | null }
export type MetaAdsService = (req: IncomingMessage, url: URL, store: UserStore) => Promise<MetaReport>

export function createMetaAdsService(options: {
  accessToken?: string
  accountIds: string[]
  appSecret?: string
  graphVersion: string
  workspaceId?: string
  inbox?: { command: MachineCommand; profileId: string; workspaceId: string }
  fetcher?: typeof fetch
  now?: () => number
}): MetaAdsService {
  const now = options.now ?? Date.now
  const cache = new Map<string, Cached>()
  type Loaded = { cached: Cached; problem: MetaGraphError['kind'] | null; stale: boolean }
  const pending = new Map<string, Promise<Loaded>>()
  const graph = options.accessToken
    ? createMetaGraph({ token: options.accessToken, appSecret: options.appSecret, version: options.graphVersion, fetcher: options.fetcher })
    : null

  return async (req, url, store) => {
    if (req.method !== 'GET') throw new ApiError(405, 'Método no permitido.')
    if (!graph || !options.accessToken || !options.accountIds.length) return notConfiguredReport()
    const client = graph
    const accessToken = options.accessToken
    if (!options.workspaceId || store.membership.workspace_id !== options.workspaceId) {
      throw new ApiError(403, 'Esta integración pertenece a otro espacio.')
    }
    const dates = querySchema.parse(Object.fromEntries(url.searchParams))
    const start = Date.parse(dates.from)
    const end = Date.parse(dates.to)
    if (end <= start || end - start > 366 * day) throw new ApiError(422, 'Elegí un período de hasta 366 días.')
    if ((start - 3 * 3600_000) % day !== 0 || (end - 3 * 3600_000) % day !== 0) {
      throw new ApiError(422, 'Elegí días completos según el horario de Argentina.')
    }
    const since = new Date(start - 3 * 3600_000).toISOString().slice(0, 10)
    const until = new Date(end - 1 - 3 * 3600_000).toISOString().slice(0, 10)
    const account = dates.account?.startsWith('act_') ? dates.account : dates.account ? `act_${dates.account}` : ''
    const accountIds = account ? options.accountIds.filter(id => id === account) : options.accountIds
    if (!accountIds.length) throw new ApiError(422, 'Esa cuenta no está configurada.')
    const tokenHash = createHash('sha256').update(accessToken).digest('hex').slice(0, 12)
    const key = [options.workspaceId, tokenHash, accountIds.join(','), since, until].join('/')

    const recall = () => {
      const hit = cache.get(key)
      if (!hit) return null
      cache.delete(key)
      cache.set(key, hit)
      return hit
    }
    const remember = (hit: Cached) => {
      cache.delete(key)
      cache.set(key, hit)
      while (cache.size > 30) {
        const oldest = cache.keys().next().value
        if (!oldest) break
        cache.delete(oldest)
      }
    }
    const load = async (): Promise<Loaded> => {
      const hit = recall()
      const age = hit ? now() - hit.at : Infinity
      if (hit && age >= 0 && age < (dates.refresh ? 15_000 : 5 * 60_000)) return { cached: hit, problem: null, stale: false }
      const current = pending.get(key)
      if (current) {
        try { return await current }
        catch { /* A concurrent miss is retried below. */ }
      }
      const run = (async (): Promise<Loaded> => {
        const bundles = await client.readAccounts(accountIds, since, until, AbortSignal.timeout(20_000))
        const failed = bundles.length > 0 && bundles.every(bundle => bundle.failure)
        const previous = recall()
        if (failed && previous) return { cached: previous, problem: 'unavailable', stale: true }
        const stored = { at: now(), bundles, updatedAt: failed ? null : new Date(now()).toISOString() }
        if (!failed) remember(stored)
        return { cached: stored, problem: null, stale: false }
      })()
      pending.set(key, run)
      try { return await run }
      catch (error) {
        const previous = recall()
        const kind = error instanceof MetaGraphError ? error.kind : 'unavailable'
        if (previous) return { cached: previous, problem: kind, stale: true }
        return { cached: { at: now(), bundles: [], updatedAt: null }, problem: kind, stale: false }
      } finally { pending.delete(key) }
    }

    const loaded = await load()
    let leads: Awaited<ReturnType<NonNullable<UserStore['leadSources']>>>['leads'] = []
    const leadScan = { truncated: false, failed: !store.leadSources }
    if (store.leadSources) {
      try {
        const page = await store.leadSources(dates.from, dates.to)
        leads = page.leads
        leadScan.truncated = page.truncated
      } catch { leadScan.failed = true }
    }
    let inboxRows: { adId: string | null; campaignId: string | null; consultations: number }[] | null = null
    let inboxState: 'ok' | 'unavailable' | 'failed' = 'unavailable'
    if (options.inbox && store.membership.workspace_id === options.inbox.workspaceId) {
      inboxState = 'ok'
      try {
        const raw = await options.inbox.command('attribution', {
          from: dates.from, to: dates.to, actorId: store.userId,
          workspaceId: options.inbox.workspaceId, profileId: options.inbox.profileId,
        })
        const parsed = inboxSchema.safeParse(raw)
        if (!parsed.success) inboxState = 'failed'
        else inboxRows = parsed.data.rows
      } catch { inboxState = 'failed' }
    }
    return buildMetaReport({
      bundles: loaded.cached.bundles, leads, leadScan, inboxRows, inboxState, since, until,
      updatedAt: loaded.cached.updatedAt, stale: loaded.stale,
      problem: loaded.problem === 'rate' ? 'unavailable' : loaded.problem,
    })
  }
}
