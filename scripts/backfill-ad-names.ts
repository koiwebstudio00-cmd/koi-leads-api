// Optional local helper. Deploy does not run this file.
// The inbox ingest worker resolves headline-only ad names on its own when
// META_ACCESS_TOKEN is set, and skips that lookup when the token is absent.
// Uses the inbox ingest database login. Does not print the token.
//
// META_ACCESS_TOKEN=... KOI_INBOX_INGEST_DATABASE_URL=... KOI_DATABASE_CA_FILE=... \
//   node --env-file-if-exists=.env.inbox-worker scripts/backfill-ad-names.ts
import { Pool } from 'pg'
import { adAccountFallback } from '../src/ads/ad-account.ts'
import { backfillUnresolvedAds } from '../src/ads/backfill-ad-names.ts'
import { fetchMetaAd } from '../src/ads/meta-ad.ts'
import { machineConnectionOptions, type MachineCommand } from '../src/campaigns/machine-store.ts'

const database = process.env.KOI_INBOX_INGEST_DATABASE_URL
const token = process.env.META_ACCESS_TOKEN?.trim()
if (!database || !token) throw new Error('Se necesitan KOI_INBOX_INGEST_DATABASE_URL y META_ACCESS_TOKEN.')
const pool = new Pool({ ...machineConnectionOptions(database, process.env.KOI_DATABASE_CA_FILE), max: 1, application_name: 'koi-ad-name-backfill' })
const command: MachineCommand = async <T>(action: string, data: Record<string, unknown>) => {
  const result = await pool.query<{ result: T }>('select koi_private.inbox_command($1,$2::jsonb) result', [action, JSON.stringify(data)])
  return result.rows[0]!.result
}
try {
  const report = await backfillUnresolvedAds(command, adId => fetchMetaAd(adId, token), adAccountFallback(), 50)
  console.log(JSON.stringify({ event: 'ad_name_backfill', pending: report.pending, updated: report.updated }))
} finally {
  await pool.end()
}
