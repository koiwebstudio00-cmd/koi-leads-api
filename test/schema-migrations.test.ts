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

test('Radar v2 reconciles recorded filenames, rolls back a failed file and replays safely', async (t) => {
  const db = new PGlite()
  t.after(() => db.close())
  await db.exec(`create role anon; create role authenticated; create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth,public to anon,authenticated; grant execute on function auth.uid() to anon,authenticated;`)
  const files = await readMigrationFiles()
  const pilot = '20261216120000'
  const old = files.filter(f=>f.name<'20261216200000')
  const client = clientFor(db)
  for(const file of old.filter(f=>f.name<pilot))await db.exec(file.sql)
  const {execFileSync} = await import('node:child_process')
  const legacy = old.map(file=>process.env.KOI_TEST_LEGACY==='1' && /^202612161[23]/.test(file.name)
    ? {...file, sql:execFileSync('git',['show','5dad68e:supabase/migrations/'+file.name],{encoding:'utf8'})}
    : file)
  const setup=await migrate(client,legacy)
  assert.equal(setup.outcome,'applied',setup.message)
  const user='11111111-1111-4111-8111-111111111111'
  const space='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  await db.exec(`insert into auth.users values('${user}');
    insert into koi_workspaces(id,name) values('${space}','Prueba');
    insert into koi_workspace_members values('${space}','${user}','admin',now());
    select set_config('request.jwt.claim.sub','${user}',false)`)
  const ready=async()=> (await db.query<{ok:boolean}>("select to_regprocedure('public.koi_radar_v2(text,jsonb)') is not null as ok")).rows[0]?.ok
  assert.equal(await ready(),false)
  if(process.env.KOI_TEST_LEGACY==='1'){
    for(const op of ['metrics','meetings'])await assert.rejects(db.query("select koi_prospect($1,'{}')",[op]),{code:'PT409'})
  }
  const target='20261216210000_radar_reconcile.sql'
  const broken=await migrate(client,files.map(f=>f.name===target?{...f,sql:f.sql+'\nselect 1/0;'}:f))
  assert.equal(broken.failed,target,broken.message)
  assert.ok((await recorded(db)).includes('20261216200000_radar_activity.sql'))
  assert.ok(!(await recorded(db)).includes(target))
  assert.equal(await ready(),false)
  const fixed=await migrate(client,files)
  assert.deepEqual(fixed.applied,[target,'20261216220000_agent_jobs.sql','20261216230000_agent_job_limits.sql','20261216233000_agent_research.sql','20261216234500_research_recovery.sql'],fixed.message)
  assert.equal(await ready(),true)
  assert.deepEqual((await migrate(client,files)).applied,[])
  await db.exec('set role authenticated')
  for(const op of ['meetings','metrics','list']) assert.ok((await db.query<{data:unknown}>("select koi_radar_v2($1,'{}') as data",[op])).rows[0]?.data)
})

test('Fresh pilot after the tasks baseline without a runner ledger, then restore the pre-pilot backup',async()=>{
  const db=new PGlite()
  const files=await readMigrationFiles()
  // Recreate the reported feature boundary by object, not by assuming Supabase
  // and repository timestamps are the same. No connection to a hosted database.
  await db.exec(`create role anon; create role authenticated; create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth,public to anon,authenticated; grant execute on function auth.uid() to anon,authenticated;`)
  for(const f of files.filter(f=>f.name<'20261216')) await db.exec(f.sql)
  await db.exec(`create schema supabase_migrations;
    create table supabase_migrations.schema_migrations(version text primary key,name text);
    insert into supabase_migrations.schema_migrations values('20261215132704','koi_studio_tasks_owner_agenda')`)
  const options={studioBaseline:true}
  assert.equal((await migrate(clientFor(db),files,options)).outcome,'failed')
  await db.exec("insert into supabase_migrations.schema_migrations values('20261215130000','lead_ad_account_link')")
  await db.exec('alter table koi_lead_ad_origins rename column ad_account_id to test_missing')
  assert.equal((await migrate(clientFor(db),files,options)).outcome,'failed')
  await db.exec('alter table koi_lead_ad_origins rename column test_missing to ad_account_id')
  assert.equal(await present(db,'public.koi_schema_migrations'),false)
  assert.equal(await present(db,'public.koi_tasks'),true)
  assert.equal(await present(db,'koi_private.prospect_candidates'),false)
  await db.exec("insert into koi_workspaces(id,name) values('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','Ensayo de recuperación')")
  const backup=await db.dumpDataDir('none')
  try{
    const release=await migrate(clientFor(db),files,options)
    assert.equal(release.outcome,'applied',release.message)
    assert.equal(release.applied.length,13)
    assert.ok(release.applied.every(n=>n.startsWith('20261216')))
    assert.ok(release.baselined.includes(PENDING))
    assert.deepEqual((await migrate(clientFor(db),files,options)).applied,[])
    await db.exec('set role anon')
    assert.equal((await db.query<{ready:boolean}>('select koi_radar_schema_v2() ready')).rows[0]?.ready,true)
    await assert.rejects(db.query("select koi_radar_v2('list','{}')"),{code:'42501'})
    await db.exec('reset role')
    await db.exec('alter table koi_leads disable trigger radar_crm_stop')
    assert.equal((await db.query<{ready:boolean}>('select koi_radar_schema_v2() ready')).rows[0]?.ready,false)
  }finally{await db.close()}
  const restored=new PGlite({loadDataDir:backup})
  try{
    assert.equal(await present(restored,'public.koi_schema_migrations'),false)
    assert.equal(await present(restored,'koi_private.prospect_candidates'),false)
    assert.equal(await present(restored,'public.koi_tasks'),true)
    assert.equal((await restored.query<{name:string}>('select name from koi_workspaces')).rows[0]?.name,'Ensayo de recuperación')
  }finally{await restored.close()}
})
