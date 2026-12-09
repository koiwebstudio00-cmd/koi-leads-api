import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'node:test'
import type { IncomingMessage } from 'node:http'
import type { MachineCommand } from '../src/campaigns/machine-store.ts'
import { createApp } from '../src/app.ts'
import { readConfig } from '../src/config.ts'
import { createMetaAdsService } from '../src/statistics/meta-service.ts'
import { createMetaGraph, type AccountBundle, type ParsedInsight } from '../src/statistics/meta-graph.ts'
import { buildHierarchy, matchLeads } from '../src/statistics/meta-match.ts'
import { buildMetaReport } from '../src/statistics/meta-report.ts'
import { ApiError, type UserStore } from '../src/store.ts'

const workspace = '11111111-1111-4111-8111-111111111111'
const token = `EAA${'B'.repeat(40)}`
const secret = `app-secret-${'C'.repeat(16)}`
const from = '2026-11-01T03:00:00Z'
const to = '2026-12-01T03:00:00Z'
const user = { userId: 'member', membership: { role: 'operator', workspace_id: workspace, workspace_name: 'Koi' } } as UserStore
const baseConfig = {
  KOI_APP_ORIGIN: 'http://localhost:5173',
  KOI_SUPABASE_URL: 'https://avqhjbrcbgqhelfkcist.supabase.co',
  KOI_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test_only_not_real',
}

function insight(partial: Partial<ParsedInsight>): ParsedInsight {
  return {
    campaignId: '', campaignName: '', adsetId: '', adsetName: '', adId: '', adName: '', objective: '',
    spend: 0, impressions: 0, reach: 0, clicks: 0, results: 0, currency: 'ARS', date: '', ...partial,
  }
}
function bundle(partial: Partial<AccountBundle> & Pick<AccountBundle, 'id'>): AccountBundle {
  return {
    name: partial.id, currency: 'ARS', active: true, totals: null, daily: [], campaigns: [], adsets: [], ads: [],
    missing: [], truncated: false, failure: null, ...partial,
  }
}
function lead(id: string, source: string, extra: Record<string, string> = {}, product = 'cubiko', createdAt = '2026-11-06T15:00:00.000Z') {
  return { id, source, product, extra, createdAt }
}

test('lead matching uses import ids and ignores product alone or a repeated campaign name', () => {
  const tree = buildHierarchy({
    campaigns: [{ id: '111', name: 'Cubiko leads', currency: 'ARS' }, { id: '222', name: 'Toki', currency: 'ARS' }, { id: '333', name: 'toki', currency: 'ARS' }],
    adsets: [{ id: '21', name: 'Conjunto', campaignId: '111' }],
    ads: [{ id: '31', name: 'Anuncio', campaignId: '111', adsetId: '21' }],
  })
  const result = matchLeads([
    lead('11111111-1111-4111-8111-111111111112', 'web', { '4:ad_id': '31' }),
    lead('11111111-1111-4111-8111-111111111113', 'formulario', { '7:utm_campaign': '111' }, 'toki'),
    lead('11111111-1111-4111-8111-111111111114', 'Cubiko leads', {}, 'estudio', '2026-11-02T03:00:00.000Z'),
    lead('11111111-1111-4111-8111-111111111115', 'Toki'),
    lead('11111111-1111-4111-8111-111111111116', 'instagram'),
    lead('11111111-1111-4111-8111-111111111117', '', { campaign_id: '999999999' }),
    lead('11111111-1111-4111-8111-111111111118', 'referido', {}, 'toki'),
  ], tree)
  assert.equal(result.matchedById, 2)
  assert.equal(result.matchedByName, 1)
  assert.equal(result.metaSourcedUnmatched, 1)
  assert.equal(result.orphanIds, 1)
  assert.equal(result.matches.find(item => item.leadId.endsWith('112'))?.adId, '31')
  assert.equal(result.matches.find(item => item.leadId.endsWith('113'))?.how, 'id')
  assert.equal(result.matches.some(item => item.leadId.endsWith('118')), false)
})

test('report keeps reach at each level, splits currencies and prices matched leads apart from Meta results', () => {
  const totals = insight({ spend: 1000, impressions: 200, reach: 150, clicks: 10, results: 4 })
  const shared = insight({ campaignId: '111', campaignName: 'Cubiko leads', adsetId: '21', adsetName: 'Conjunto', spend: 1000, impressions: 200, reach: 80, clicks: 10, results: 4, objective: 'OUTCOME_LEADS' })
  const report = buildMetaReport({
    bundles: [
      bundle({
        id: 'act_100', name: 'Koi ARS', totals, daily: [insight({ ...totals, date: '2026-11-06', spend: 1000 })],
        campaigns: [insight({ ...shared, reach: 150 })], adsets: [shared], ads: [insight({ ...shared, adId: '31', adName: 'Anuncio', reach: 80 })],
      }),
      bundle({
        id: 'act_200', name: 'Koi USD', currency: 'USD',
        totals: insight({ spend: 20, impressions: 40, reach: 30, clicks: 2, results: 1, currency: 'USD' }),
        campaigns: [insight({ campaignId: '444', campaignName: 'Zyro', spend: 20, impressions: 40, reach: 30, clicks: 2, results: 1, currency: 'USD' })],
      }),
    ],
    leads: [
      lead('11111111-1111-4111-8111-111111111112', 'web', { '4:ad_id': '31' }),
      lead('11111111-1111-4111-8111-111111111114', 'Cubiko leads', {}, 'estudio', '2026-11-02T03:00:00.000Z'),
    ],
    leadScan: { truncated: false, failed: false },
    inboxRows: [{ adId: '31', campaignId: '111', consultations: 2 }, { adId: 'nope', campaignId: null, consultations: 1 }],
    inboxState: 'ok', since: '2026-11-01', until: '2026-11-30', updatedAt: '2026-11-20T00:00:00.000Z', stale: false, problem: null,
  })
  assert.equal(report.state, 'ready')
  const ars = report.groups.find(group => group.currency === 'ARS')
  const usd = report.groups.find(group => group.currency === 'USD')
  assert.ok(ars && usd)
  assert.equal(ars.totals.spend, 1000)
  assert.equal(ars.totals.reach, 150)
  assert.equal(ars.totals.ctr, 5)
  assert.equal(ars.totals.cpc, 100)
  assert.equal(ars.totals.cpm, 5000)
  assert.equal(ars.totals.results, 4)
  assert.equal(ars.totals.costPerResult, 250)
  assert.equal(ars.totals.matchedLeads, 2)
  assert.equal(ars.totals.costPerMatchedLead, 500)
  assert.equal(ars.totals.inboxConsultations, 2)
  assert.equal(ars.totals.costPerInboxConsultation, 500)
  assert.equal(ars.totals.products.cubiko, 1)
  assert.equal(ars.totals.products.estudio, 1)
  assert.equal(ars.ads[0]?.reach, 80)
  assert.equal(ars.ads[0]?.matchedLeads, 1)
  assert.equal(ars.campaigns[0]?.matchedLeads, 2)
  assert.equal(ars.daily.find(point => point.date === '2026-11-06')?.matchedLeads, 1)
  assert.equal(ars.daily.find(point => point.date === '2026-11-02')?.spend, 0)
  assert.equal(ars.daily.length, 30)
  assert.equal(usd.totals.spend, 20)
  assert.equal(usd.totals.matchedLeads, 0)
  assert.equal(report.matching.inboxUnmatched, 1)
  assert.equal(report.groups.reduce((sum, group) => sum + (group.totals.spend ?? 0), 0), 1020)
})

test('graph client pages without keeping the token in the url and prefers one lead action', async () => {
  const calls: URL[] = []
  let campaignPage = 0
  const graph = createMetaGraph({
    token, appSecret: secret, version: 'v25.0',
    fetcher: async (input, init) => {
      const url = new URL(input instanceof URL ? input : String(input))
      calls.push(url)
      assert.equal((init?.headers as Record<string, string>).Authorization, `Bearer ${token}`)
      assert.equal(url.href.includes(token), false)
      assert.equal(url.href.includes(secret), false)
      assert.equal(url.searchParams.get('appsecret_proof'), createHmac('sha256', secret).update(token).digest('hex'))
      if (!url.pathname.endsWith('/insights')) return Response.json({ name: 'Koi', currency: 'ARS', account_status: 1 })
      const level = url.searchParams.get('level')
      const row = { spend: '15.5', impressions: '100', reach: '80', clicks: '5', account_currency: 'ARS', actions: [{ action_type: 'lead', value: '2' }, { action_type: 'onsite_conversion.messaging_conversation_started_7d', value: '9' }] }
      if (url.searchParams.get('after') === 'cursor') {
        assert.equal(url.searchParams.get('access_token'), null)
        return Response.json({ data: [{ ...row, campaign_id: '222', campaign_name: 'Dos', spend: '4.5' }] })
      }
      if (level === 'campaign') {
        campaignPage += 1
        assert.equal(campaignPage, 1)
        return Response.json({ data: [{ ...row, campaign_id: '111', campaign_name: 'Uno' }], paging: { next: `https://graph.facebook.com/v25.0/act_100/insights?access_token=${token}&after=cursor` } })
      }
      if (url.searchParams.get('time_increment') === '1') return Response.json({ data: [{ ...row, date_start: '2026-11-01', date_stop: '2026-11-01' }] })
      return Response.json({ data: [row] })
    },
  })
  const [account] = await graph.readAccounts(['act_100'], '2026-11-01', '2026-11-30', AbortSignal.timeout(5_000))
  assert.equal(account?.name, 'Koi')
  assert.equal(account?.campaigns.length, 2)
  assert.equal(account?.campaigns.reduce((sum, row) => sum + (row.spend ?? 0), 0), 20)
  assert.equal(account?.totals?.results, 2)
  assert.ok(calls.length >= 6)
})

test('meta stats caches insights, hides an expired token and joins fresh leads', async () => {
  let clock = 1_000_000
  let mode: 'ok' | 'expired' | 'down' = 'ok'
  let reads = 0
  const service = createMetaAdsService({
    accessToken: token, accountIds: ['act_100'], appSecret: secret, graphVersion: 'v25.0', workspaceId: workspace, now: () => clock,
    inbox: { command: (async () => ({ rows: [{ adId: '31', adName: null, campaignId: '111', campaignName: 'Cubiko leads', consultations: 2 }] })) as MachineCommand, profileId: 'profile', workspaceId: workspace },
    fetcher: async (input, init) => {
      reads += 1
      const url = new URL(String(input))
      assert.equal(url.href.includes(token), false)
      assert.equal((init?.headers as Record<string, string>).Authorization, `Bearer ${token}`)
      if (mode === 'expired') return Response.json({ error: { code: 190, message: `Invalid token ${token}` } }, { status: 400 })
      if (mode === 'down') throw new Error(`network ${token}`)
      const row = { campaign_id: '111', campaign_name: 'Cubiko leads', adset_id: '21', adset_name: 'Conjunto', ad_id: '31', ad_name: 'Anuncio', objective: 'OUTCOME_LEADS', spend: '1000', impressions: '200', reach: '150', clicks: '10', account_currency: 'ARS', actions: [{ action_type: 'lead', value: '4' }, { action_type: 'onsite_conversion.messaging_conversation_started_7d', value: '9' }] }
      if (!url.pathname.endsWith('/insights')) return Response.json({ name: 'Koi Ads', currency: 'ARS', account_status: 1, id: 'act_100' })
      if (url.searchParams.get('time_increment') === '1') return Response.json({ data: [{ ...row, date_start: '2026-11-06', date_stop: '2026-11-06', spend: '1000' }] })
      if (url.searchParams.get('level') === 'ad') return Response.json({ data: [{ ...row, reach: '80' }] })
      return Response.json({ data: [row] })
    },
  })
  const leads = [
    lead('11111111-1111-4111-8111-111111111112', 'web', { '4:ad_id': '31' }),
    lead('11111111-1111-4111-8111-111111111116', 'facebook'),
  ]
  const store = { ...user, leadSources: async () => ({ leads, truncated: false }) } as UserStore
  const url = new URL(`http://test/api/crm/stats/meta?from=${from}&to=${to}`)
  const first = await service({ method: 'GET' } as IncomingMessage, url, store)
  assert.equal(first.state, 'ready')
  assert.equal(first.groups[0]?.totals.results, 4)
  assert.equal(first.groups[0]?.totals.matchedLeads, 1)
  assert.equal(first.groups[0]?.totals.costPerMatchedLead, 1000)
  assert.equal(first.groups[0]?.ads[0]?.reach, 80)
  assert.equal(first.matching.metaSourcedUnmatched, 1)
  assert.equal(first.matching.inboxConsultations, 2)
  assert.equal(JSON.stringify(first).includes(token), false)
  const after = reads
  clock += 1_000
  await service({ method: 'GET' } as IncomingMessage, url, store)
  assert.equal(reads, after)
  clock += 20_000
  await service({ method: 'GET' } as IncomingMessage, new URL(url.href + '&refresh=1'), store)
  assert.ok(reads > after)
  mode = 'down'
  clock += 400_000
  const stale = await service({ method: 'GET' } as IncomingMessage, url, store)
  assert.equal(stale.state, 'partial')
  assert.equal(stale.stale, true)
  assert.equal(stale.groups[0]?.totals.spend, 1000)
  assert.match(stale.notice, /última consulta/)
  assert.equal(JSON.stringify(stale).includes(token), false)
  mode = 'expired'
  const expired = createMetaAdsService({
    accessToken: token, accountIds: ['act_100'], graphVersion: 'v25.0', workspaceId: workspace,
    fetcher: async () => Response.json({ error: { code: 190, message: `bad ${token}` } }, { status: 400 }),
  })
  const dead = await expired({ method: 'GET' } as IncomingMessage, url, store)
  assert.equal(dead.state, 'expired')
  assert.equal(dead.groups.length, 0)
  assert.equal(JSON.stringify(dead).includes(token), false)
  await assert.rejects(service({ method: 'GET' } as IncomingMessage, url, { ...store, membership: { ...store.membership, workspace_id: '22222222-2222-4222-8222-222222222222' } }), /otro espacio/)
  await assert.rejects(service({ method: 'POST' } as IncomingMessage, url, store), /Método/)
  await assert.rejects(service({ method: 'GET' } as IncomingMessage, new URL('http://test/api/crm/stats/meta?from=2026-11-01T04:00:00Z&to=2026-11-03T03:00:00Z'), store), /días completos/)
  const open = createMetaAdsService({ accountIds: [], graphVersion: 'v25.0' })
  assert.equal((await open({ method: 'GET' } as IncomingMessage, url, store)).state, 'not_configured')
})

test('meta configuration rejects a partial token without echoing it', () => {
  assert.equal(readConfig(baseConfig).META_ACCESS_TOKEN, undefined)
  assert.throws(() => readConfig({ ...baseConfig, META_ACCESS_TOKEN: token }), error => error instanceof Error && !error.message.includes(token) && error.message.includes('META_ACCESS_TOKEN'))
  const configured = readConfig({ ...baseConfig, META_ACCESS_TOKEN: token, META_AD_ACCOUNT_IDS: 'act_100, 200', META_WORKSPACE_ID: workspace, META_GRAPH_VERSION: 'v25.0' })
  assert.deepEqual(configured.META_AD_ACCOUNT_IDS, ['act_100', 'act_200'])
  assert.throws(() => readConfig({ ...baseConfig, META_ACCESS_TOKEN: token, META_AD_ACCOUNT_IDS: 'act_100', META_GRAPH_VERSION: 'v20.0', META_WORKSPACE_ID: workspace }), /META_GRAPH_VERSION/)
  assert.equal(readConfig({ ...baseConfig, META_APP_SECRET: secret }).META_APP_SECRET, secret)
})

test('meta route requires a session and returns the report', async () => {
  const service = createMetaAdsService({
    accessToken: token, accountIds: ['act_100'], graphVersion: 'v25.0', workspaceId: workspace,
    fetcher: async input => {
      const url = new URL(String(input))
      const row = { spend: '0', impressions: '0', reach: '0', clicks: '0', account_currency: 'ARS' }
      if (!url.pathname.endsWith('/insights')) return Response.json({ name: 'Koi', currency: 'ARS', account_status: 1 })
      return Response.json({ data: url.searchParams.get('level') === 'account' && !url.searchParams.get('time_increment') ? [row] : [] })
    },
  })
  const server = createApp({ origin: 'http://localhost:5173', authorize: async header => { if (header !== 'valid') throw new ApiError(401, 'Sesión inválida'); return { ...user, leadSources: async () => ({ leads: [], truncated: false }) } as UserStore }, metaAds: service })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  try {
    const path = `http://127.0.0.1:${address.port}/api/crm/stats/meta?from=${from}&to=${to}`
    assert.equal((await fetch(path)).status, 401)
    const response = await fetch(path, { headers: { Authorization: 'Bearer valid' } })
    const body = await response.json() as { state: string; accounts: { name: string }[] }
    assert.equal(response.status, 200)
    assert.equal(body.state, 'ready')
    assert.equal(body.accounts[0]?.name, 'Koi')
    assert.equal(JSON.stringify(body).includes(token), false)
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
