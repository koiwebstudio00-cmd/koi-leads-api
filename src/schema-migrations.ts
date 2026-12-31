import { readdir, readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { machineConnectionOptions } from './campaigns/machine-store.ts'

// Last migration that was applied by hand, before this runner existed.
// Everything up to and including this file is recorded, not executed, once
// public.koi_lead_ad_origins is present.
export const BASELINE_MIGRATION = '20261215120000_lead_ad_attribution.sql'
const LOCK_A = 8142026
const LOCK_B = 15120000

export type SqlClient = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>
}

export type MigrationFile = { name: string; sql: string }

export type MigrationReport = {
  outcome: 'applied' | 'locked' | 'failed'
  applied: string[]
  baselined: string[]
  executedBaseline: boolean
  failed?: string
  message?: string
}

export function safeMessage(error: unknown) {
  const message = error instanceof Error ? error.message : 'schema_migration_failed'
  return message.replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted]').slice(0, 500)
}

export function usesTransactionPooler(connection: string) {
  let url: URL
  try { url = new URL(connection) } catch { throw new Error('invalid_connection') }
  return url.port === '6543' || url.searchParams.get('pgbouncer') === 'true'
}

export function splitSql(source: string) {
  const statements: string[] = []
  let current = ''
  let i = 0
  let dollar: string | null = null
  while (i < source.length) {
    if (dollar) {
      if (source.startsWith(dollar, i)) {
        current += dollar
        i += dollar.length
        dollar = null
        continue
      }
      current += source[i]
      i++
      continue
    }
    if (source.startsWith('--', i)) {
      const end = source.indexOf('\n', i)
      const chunk = end === -1 ? source.slice(i) : source.slice(i, end + 1)
      current += chunk
      i += chunk.length
      continue
    }
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2)
      const chunk = end === -1 ? source.slice(i) : source.slice(i, end + 2)
      current += chunk
      i += chunk.length
      continue
    }
    if (source[i] === "'") {
      current += source[i]
      i++
      while (i < source.length) {
        current += source[i]
        if (source[i] === "'" && source[i + 1] === "'") {
          current += source[i + 1]
          i += 2
          continue
        }
        if (source[i] === "'") { i++; break }
        i++
      }
      continue
    }
    if (source[i] === '$') {
      const tag = /^\$[A-Za-z0-9_]*\$/.exec(source.slice(i))
      if (tag) {
        dollar = tag[0]
        current += dollar
        i += dollar.length
        continue
      }
    }
    if (source[i] === ';') {
      const statement = current.trim()
      if (statement) statements.push(statement)
      current = ''
      i++
      continue
    }
    current += source[i]
    i++
  }
  const tail = current.trim()
  if (tail) statements.push(tail)
  return statements
}

function sqlText(statement: string) {
  return statement.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ').trim()
}

export function executableStatements(sql: string) {
  return splitSql(sql).filter(statement => {
    const code = sqlText(statement)
    return code.length > 0 && !/^(begin|commit|rollback)\b/i.test(code)
  })
}

function asBoolean(value: unknown) {
  return value === true || value === 't' || value === 'true'
}

function emptyReport(outcome: MigrationReport['outcome'], extra: Partial<MigrationReport> = {}): MigrationReport {
  return { outcome, applied: [], baselined: [], executedBaseline: false, ...extra }
}

async function rollback(db: SqlClient) {
  try { await db.query('rollback') } catch { /* the transaction is already closed */ }
}

async function acquireLock(db: SqlClient, waitMs: number, sleep: (ms: number) => Promise<void>) {
  const started = Date.now()
  for (;;) {
    const result = await db.query('select pg_try_advisory_lock($1::int, $2::int) as locked', [LOCK_A, LOCK_B])
    if (asBoolean(result.rows[0]?.locked)) return true
    if (Date.now() - started >= waitMs) return false
    await sleep(Math.min(250, Math.max(waitMs - (Date.now() - started), 0)))
  }
}

// Hosted studio installations have two names with provider-assigned timestamps.
// Require both the operator's reviewed history and the corresponding schema.
const studioBaseline = '20261215183000_koi_studio_tasks_owner_agenda.sql'
async function confirmedStudio(db:SqlClient) {
  const check=await db.query(`select
    exists(select from supabase_migrations.schema_migrations where name in ('lead_ad_account_link','koi_lead_ad_account_link'))
    and exists(select from supabase_migrations.schema_migrations where name='koi_studio_tasks_owner_agenda')
    and exists(select from information_schema.columns where table_schema='public' and table_name='koi_lead_ad_origins' and column_name='ad_account_id' and data_type='text')
    and to_regprocedure('koi_private.meta_ad_account_id(text)') is not null
    and to_regprocedure('koi_private.apply_meta_ad_names(uuid,jsonb)') is not null
    and to_regprocedure('koi_private.unresolved_ad_ids(uuid,integer)') is not null
    and to_regclass('public.koi_tasks') is not null
    and to_regclass('public.koi_task_sections') is not null
    and to_regclass('public.koi_task_label_links') is not null
    and to_regprocedure('public.koi_studio_task_command(text,jsonb)') is not null
    and to_regprocedure('koi_private.owner_agenda_worker(text,jsonb)') is not null
    and to_regrole('koi_campaign_worker') is not null
    as ready`)
  return asBoolean(check.rows[0]?.ready)
}
export async function migrate(db: SqlClient, files: MigrationFile[], options: { studioBaseline?:boolean, lockWaitMs?: number, sleep?: (ms: number) => Promise<void> } = {}): Promise<MigrationReport> {
  const ordered = [...files].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  const acquired = await acquireLock(db, options.lockWaitMs ?? 0, options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))
  if (!acquired) return emptyReport('locked')
  try {
    if(options.studioBaseline && !await confirmedStudio(db))return emptyReport('failed',{failed:studioBaseline,message:'studio_history_or_schema_mismatch'})
    await db.query(`create table if not exists public.koi_schema_migrations (
      filename text primary key,
      applied_at timestamptz not null default now()
    )`)
    const existing = await db.query('select filename from public.koi_schema_migrations')
    const applied = new Set(existing.rows.map(row => String(row.filename)))
    const baselined: string[] = []
    let executedBaseline = false
    if (options.studioBaseline) {
      const existingPilot=await db.query("select to_regclass('koi_private.prospect_candidates') is not null as present")
      if(asBoolean(existingPilot.rows[0]?.present)!==applied.has('20261216120000_prospeccion.sql'))
        return emptyReport('failed',{failed:studioBaseline,message:'pilot_ledger_mismatch'})
      await db.query('begin')
      try {
        for(const f of ordered.filter(f=>f.name<=studioBaseline && !applied.has(f.name))){
          await db.query('insert into public.koi_schema_migrations (filename) values ($1) on conflict do nothing',[f.name])
          applied.add(f.name)
          baselined.push(f.name)
        }
        await db.query('commit')
      }catch(error){
        await rollback(db)
        return emptyReport('failed',{failed:studioBaseline,message:safeMessage(error)})
      }
    } else if (applied.size === 0) {
      const historical = ordered.filter(file => file.name <= BASELINE_MIGRATION)
      await db.query('begin')
      try {
        const check = await db.query(`select to_regclass('public.koi_lead_ad_origins') is not null as present`)
        const present = asBoolean(check.rows[0]?.present)
        if (!present) {
          const baseline = historical.find(file => file.name === BASELINE_MIGRATION)
          if (!baseline) throw new Error('baseline_migration_missing')
          for (const statement of executableStatements(baseline.sql)) await db.query(statement)
          executedBaseline = true
        }
        for (const file of historical) {
          await db.query('insert into public.koi_schema_migrations (filename) values ($1) on conflict do nothing', [file.name])
          baselined.push(file.name)
          applied.add(file.name)
        }
        await db.query('commit')
      } catch (error) {
        await rollback(db)
        return emptyReport('failed', { failed: BASELINE_MIGRATION, message: safeMessage(error) })
      }
    }
    const newly: string[] = []
    for (const file of ordered) {
      if (file.name <= BASELINE_MIGRATION || applied.has(file.name)) continue
      await db.query('begin')
      try {
        for (const statement of executableStatements(file.sql)) await db.query(statement)
        await db.query('insert into public.koi_schema_migrations (filename) values ($1)', [file.name])
        await db.query('commit')
        newly.push(file.name)
        applied.add(file.name)
      } catch (error) {
        await rollback(db)
        return { outcome: 'failed', applied: newly, baselined, executedBaseline, failed: file.name, message: safeMessage(error) }
      }
    }
    return { outcome: 'applied', applied: newly, baselined, executedBaseline }
  } catch (error) {
    return emptyReport('failed', { message: safeMessage(error) })
  } finally {
    await db.query('select pg_advisory_unlock($1::int, $2::int)', [LOCK_A, LOCK_B]).catch(() => {})
  }
}

export function migrationsDirectory() {
  return new URL('../supabase/migrations/', import.meta.url)
}

export async function readMigrationFiles(directory = migrationsDirectory()) {
  let names: string[]
  try { names = await readdir(directory) } catch { throw new Error('migrations_directory_missing') }
  const files: MigrationFile[] = []
  for (const name of names.filter(name => /^\d{14}_.+\.sql$/.test(name)).sort()) {
    files.push({ name, sql: await readFile(new URL(name, directory), 'utf8') })
  }
  return files
}

function logReport(report: MigrationReport) {
  if (report.outcome === 'failed') {
    console.error(JSON.stringify({ event: 'schema_migration_failed', filename: report.failed ?? null, message: report.message ?? 'schema_migration_failed' }))
    return
  }
  if (report.outcome === 'locked') {
    console.error(JSON.stringify({ event: 'schema_migrations_locked' }))
    return
  }
  console.log(JSON.stringify({ event: 'schema_migrations_applied', baselined: report.baselined.length, executedBaseline: report.executedBaseline, applied: report.applied }))
}

export async function runSchemaMigrations(env: Record<string, string | undefined>, options: { announceMissing?: boolean } = {}) {
  const connection = env.KOI_MIGRATION_DATABASE_URL?.trim()
  if (!connection) {
    if (options.announceMissing !== false) console.error(JSON.stringify({ event: 'schema_migrations_skipped', reason: 'missing_KOI_MIGRATION_DATABASE_URL' }))
    return
  }
  let client: Client | undefined
  try {
    if (usesTransactionPooler(connection)) {
      console.error(JSON.stringify({ event: 'schema_migrations_skipped', reason: 'transaction_pooler' }))
      return
    }
    const settings = machineConnectionOptions(connection, env.KOI_DATABASE_CA_FILE)
    client = new Client({
      connectionString: settings.connectionString,
      ssl: settings.ssl,
      connectionTimeoutMillis: settings.connectionTimeoutMillis,
      statement_timeout: 120_000,
      query_timeout: 130_000,
      application_name: 'koi-schema-migrations',
    })
    client.on('error', () => console.error(JSON.stringify({ event: 'schema_migrations_connection_error' })))
    await client.connect()
    const sql: SqlClient = {
      async query(text, params) {
        const result = await client!.query(text, params as never[])
        return { rows: result.rows as Array<Record<string, unknown>> }
      },
    }
    const report=await migrate(sql,await readMigrationFiles(),{studioBaseline:true,lockWaitMs:15_000})
    logReport(report)
    return report.outcome==='applied'
  } catch (error) {
    console.error(JSON.stringify({ event: 'schema_migrations_failed', message: safeMessage(error) }))
  } finally {
    await client?.end().catch(() => {})
  }
}
