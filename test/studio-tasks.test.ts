import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

const db = new PGlite()
const user = randomUUID()
const outsider = randomUUID()
const workspace = randomUUID()
const other = randomUUID()
const lead = randomUUID()

async function api<T = Record<string, unknown>>(action: string, data: object = {}, actor = user) {
  return db.transaction(async tx => {
    await tx.exec(`set local role authenticated; select set_config('request.jwt.claim.sub','${actor}',true)`)
    return (await tx.query<{ result: T }>('select public.koi_studio_task_command($1,$2::jsonb) result', [action, JSON.stringify(data)])).rows[0]!.result
  })
}

before(async () => {
  await db.exec(`create role anon; create role authenticated; create schema auth; create table auth.users(id uuid primary key, email text); create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$; grant usage on schema auth, public to anon, authenticated; grant execute on function auth.uid() to anon, authenticated;`)
  const dir = new URL('../supabase/migrations/', import.meta.url)
  for (const file of (await readdir(dir)).filter(name => name.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(file, dir), 'utf8'))
  await db.query("insert into auth.users values($1,'studio@test.invalid'),($2,'other@test.invalid')", [user, outsider])
  await db.query("insert into koi_workspaces(id,name) values($1,'Koi'),($2,'Otro')", [workspace, other])
  await db.query("insert into koi_workspace_members(workspace_id,user_id,role) values($1,$2,'admin'),($3,$4,'admin')", [workspace, user, other, outsider])
  await db.query("insert into koi_leads(id,workspace_id,phone,name,created_by) values($1,$2,'5493815551234','Paola',$3)", [lead, workspace, user])
})
after(() => db.close())

test('quick-add tasks land in today, recur, and stay inside the workspace', async () => {
  const created = await api<{ id: string; title: string; priority: number; labels: string[] }>('create', {
    key: randomUUID(), title: 'llamar a paola', priority: 1, dueAt: new Date().toISOString(), hasTime: true,
    recurrence: 'daily', leadId: lead, labels: ['urgente'], projectName: 'Cubiko',
  })
  assert.equal(created.title, 'llamar a paola')
  assert.equal(created.priority, 1)
  assert.deepEqual(created.labels, ['urgente'])
  const today = await api<{ tasks: { id: string; source: string }[] }>('list', { view: 'today' })
  assert.equal(today.tasks.some(task => task.id === created.id && task.source === 'task'), true)
  const next = new Date(Date.now() + 86400000).toISOString()
  const moved = await api<{ due_at: string; completed_at: string | null; revision: number }>('complete', { id: created.id, revision: 0, nextDue: next, hasTime: true })
  assert.equal(moved.completed_at, null)
  assert.equal(new Date(moved.due_at).toISOString(), new Date(next).toISOString())
  await assert.rejects(api('get', { id: created.id }, outsider), /PT404|missing/i)
  const foreign = await api<{ tasks: { id: string }[] }>('list', { view: 'today' }, outsider)
  assert.equal(foreign.tasks.some(task => task.id === created.id), false)
})

test('agenda settings stay off and only an admin of this workspace can save the owner number', async () => {
  const initial = await api<{ enabled: boolean; phone: string | null }>('settings_get')
  assert.equal(initial.enabled, false)
  assert.equal(initial.phone, null)
  const saved = await api<{ enabled: boolean; phone: string }>('settings_save', { enabled: true, phone: '5493815551234', morning: '08:30', evening: '21:00' })
  assert.equal(saved.enabled, true)
  assert.equal(saved.phone, '5493815551234')
  await api('settings_save', { enabled: true, phone: '5493810000000' }, outsider)
  const still = await api<{ phone: string }>('settings_get')
  assert.equal(still.phone, '5493815551234')
})
