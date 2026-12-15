import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import {
  BASELINE_MIGRATION, executableStatements, migrate, readMigrationFiles, runSchemaMigrations, safeMessage,
  splitSql, usesTransactionPooler, type SqlClient,
} from '../src/schema-migrations.ts'

const OLD = '20261101000000_old.sql'
const PENDING = '20261215143000_lead_ad_account_link.sql'
const LATER = '20261215150000_later.sql'

function clientFor(db: PGlite): SqlClient {
  return {
    async query(text, params) {
      const result = await db.query(text, params)
      return { rows: result.rows as Array<Record<string, unknown>> }
    },
  }
}

async function present(db: PGlite, name: string) {
  const result = await db.query<{ present: boolean }>('select to_regclass($1) is not null as present', [name])
  return result.rows[0]?.present === true
}

async function recorded(db: PGlite) {
  const result = await db.query<{ filename: string }>('select filename from public.koi_schema_migrations order by filename')
  return result.rows.map(row => row.filename)
}

async function advisoryLocks(db: PGlite) {
  const result = await db.query<{ n: number }>("select count(*)::int as n from pg_locks where locktype = 'advisory'")
  return result.rows[0]?.n ?? 0
}

const history = (baselineSql: string, pendingSql: string) => [
  { name: OLD, sql: 'create table public.old_ran (id int);' },
  { name: BASELINE_MIGRATION, sql: baselineSql },
  { name: PENDING, sql: pendingSql },
]

test('rejects a transaction pooler and redacts connection strings', () => {
  assert.equal(usesTransactionPooler('postgres://migrator:local@127.0.0.1:6543/postgres'), true)
  assert.equal(usesTransactionPooler('postgres://migrator:local@127.0.0.1:5432/postgres?pgbouncer=true'), true)
  assert.equal(usesTransactionPooler('postgres://migrator:local@127.0.0.1:5432/postgres'), false)
  assert.equal(safeMessage(new Error('failed postgres://migrator:secret@db/postgres')), 'failed [redacted]')
})

test('a missing migration url does not throw', async () => {
  const lines: string[] = []
  const original = console.error
  console.error = (line?: unknown) => { lines.push(String(line)) }
  try {
    await runSchemaMigrations({})
    await runSchemaMigrations({}, { announceMissing: false })
    await runSchemaMigrations({ KOI_MIGRATION_DATABASE_URL: 'postgres://migrator:local@127.0.0.1:6543/postgres' })
  } finally {
    console.error = original
  }
  assert.equal(lines.length, 2)
  assert.match(lines[0] ?? '', /missing_KOI_MIGRATION_DATABASE_URL/)
  assert.match(lines[1] ?? '', /transaction_pooler/)
})

test('baseline marks history without executing it, then applies only newer files', async () => {
  const db = new PGlite()
  await db.exec('create table public.koi_lead_ad_origins (id int)')
  const report = await migrate(clientFor(db), history(
    'create table public.baseline_ran (id int);',
    'create table public.pending_ran (id int); insert into public.pending_ran values (1);',
  ))
  assert.equal(report.outcome, 'applied')
  assert.equal(report.executedBaseline, false)
  assert.deepEqual(report.baselined, [OLD, BASELINE_MIGRATION])
  assert.deepEqual(report.applied, [PENDING])
  assert.equal(await present(db, 'public.old_ran'), false)
  assert.equal(await present(db, 'public.baseline_ran'), false)
  assert.equal(await present(db, 'public.pending_ran'), true)
  assert.deepEqual(await recorded(db), [OLD, BASELINE_MIGRATION, PENDING])
  assert.equal(await advisoryLocks(db), 0)
  await db.close()
})

test('baseline runs the checked migration when its table is missing and still skips older files', async () => {
  const db = new PGlite()
  const report = await migrate(clientFor(db), history(
    'create table public.koi_lead_ad_origins (id int);',
    'create table public.pending_ran (id int);',
  ))
  assert.equal(report.outcome, 'applied')
  assert.equal(report.executedBaseline, true)
  assert.equal(await present(db, 'public.koi_lead_ad_origins'), true)
  assert.equal(await present(db, 'public.pending_ran'), true)
  assert.equal(await present(db, 'public.old_ran'), false)
  assert.deepEqual(await recorded(db), [OLD, BASELINE_MIGRATION, PENDING])
  await db.close()
})

test('a second run skips files that are already recorded', async () => {
  const db = new PGlite()
  await db.exec('create table public.koi_lead_ad_origins (id int)')
  const files = history(
    'create table public.baseline_ran (id int);',
    'create table public.once (id int); insert into public.once values (1);',
  )
  const first = await migrate(clientFor(db), files)
  const second = await migrate(clientFor(db), [
    ...files,
    { name: LATER, sql: 'create table public.later_ran (id int);' },
  ])
  const count = await db.query<{ n: number }>('select count(*)::int as n from public.once')
  assert.equal(first.outcome, 'applied')
  assert.deepEqual(second.applied, [LATER])
  assert.equal(second.baselined.length, 0)
  assert.equal(count.rows[0]?.n, 1)
  assert.equal(await present(db, 'public.baseline_ran'), false)
  assert.equal(await present(db, 'public.later_ran'), true)
  const third = await migrate(clientFor(db), [...files, { name: LATER, sql: 'insert into public.once values (2);' }])
  const again = await db.query<{ n: number }>('select count(*)::int as n from public.once')
  assert.deepEqual(third.applied, [])
  assert.equal(again.rows[0]?.n, 1)
  await db.close()
})

test('a failed migration rolls back, stops the queue, and leaves the lock free', async () => {
  const db = new PGlite()
  await db.exec('create table public.koi_lead_ad_origins (id int)')
  const report = await migrate(clientFor(db), [
    ...history('create table public.baseline_ran (id int);', 'create table public.kept (id int); insert into public.missing(id) values (1);'),
    { name: LATER, sql: 'create table public.later_ran (id int);' },
  ])
  assert.equal(report.outcome, 'failed')
  assert.equal(report.failed, PENDING)
  assert.equal(report.applied.length, 0)
  assert.equal(await present(db, 'public.kept'), false)
  assert.equal(await present(db, 'public.later_ran'), false)
  assert.equal(await present(db, 'public.baseline_ran'), false)
  assert.deepEqual(await recorded(db), [OLD, BASELINE_MIGRATION])
  assert.equal(await advisoryLocks(db), 0)
  await db.close()
})

test('does not apply files when the advisory lock is already held', async () => {
  const seen: string[] = []
  const db: SqlClient = {
    async query(text) {
      seen.push(text)
      if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: false }] }
      throw new Error('ran without the lock')
    },
  }
  const report = await migrate(db, [{ name: PENDING, sql: 'create table public.nope (id int);' }])
  assert.equal(report.outcome, 'locked')
  assert.deepEqual(report.applied, [])
  assert.equal(seen.length, 1)
  assert.match(seen[0] ?? '', /pg_try_advisory_lock/)
})

test('the account-link migration is applied once through the runner and can be executed again', async () => {
  const db = new PGlite()
  await db.exec(`create role anon; create role authenticated; create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth,public to anon,authenticated; grant execute on function auth.uid() to anon,authenticated;
    create publication supabase_realtime;`)
  const directory = new URL('../supabase/migrations/', import.meta.url)
  const names = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort()
  for (const name of names) {
    if (name >= PENDING) continue
    await db.exec(await readFile(new URL(name, directory), 'utf8'))
  }
  const pending = await readFile(new URL(PENDING, directory), 'utf8')
  const statements = executableStatements(pending)
  assert.equal(statements.some(statement => /^(begin|commit|rollback)\b/i.test(statement)), false)
  assert.equal(statements.some(statement => statement.includes('add column if not exists ad_account_id')), true)
  assert.equal(statements.some(statement => statement.includes('remember_lead_origin') && statement.includes('on conflict')), true)
  assert.ok(splitSql(pending).length > statements.length)

  const files = (await readMigrationFiles(directory)).filter(file => file.name <= PENDING)
  const first = await migrate(clientFor(db), files)
  assert.equal(first.outcome, 'applied', first.message)
  assert.equal(first.executedBaseline, false)
  assert.equal(first.baselined.includes(BASELINE_MIGRATION), true)
  assert.equal(first.baselined.includes(OLD) || first.baselined.includes('20261105025724_koi_foundation.sql'), true)
  assert.deepEqual(first.applied, [PENDING])
  const column = await db.query<{ column_name: string }>(
    `select column_name from information_schema.columns
     where table_schema = 'public' and table_name = 'koi_lead_ad_origins' and column_name = 'ad_account_id'`)
  assert.equal(column.rows[0]?.column_name, 'ad_account_id')
  const patched = await db.query<{ patched: boolean }>(
    `select strpos(pg_get_functiondef('koi_private.inbox_row(public.koi_inbox_conversations,uuid)'::regprocedure), 'touch.ad_account_id') > 0 as patched`)
  assert.equal(patched.rows[0]?.patched, true)

  const second = await migrate(clientFor(db), files)
  assert.deepEqual(second.applied, [])
  await db.exec(pending)
  const still = await db.query<{ column_name: string }>(
    `select column_name from information_schema.columns
     where table_schema = 'public' and table_name = 'koi_lead_ad_origins' and column_name = 'ad_account_id'`)
  assert.equal(still.rows[0]?.column_name, 'ad_account_id')
  await db.close()
})
