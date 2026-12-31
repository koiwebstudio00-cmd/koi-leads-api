import { mcp } from '../src/mcp.ts'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { readFile, readdir } from 'node:fs/promises'
import { intake } from '../src/prospect.ts'
test('Radar, aprobación exacta y diez regalos locales', async (t) => {
  const user = '11111111-1111-4111-8111-111111111111'
  const workspace = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const db = new PGlite()
  await db.exec(`create role anon; create role authenticated; create schema auth; create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
  grant usage on schema auth,public to authenticated,anon; grant execute on function auth.uid() to authenticated,anon;
  insert into auth.users values('${user}');`)
  const directory = new URL('../supabase/migrations/', import.meta.url)
  for (const file of (await readdir(directory))
    .filter((file) => file.endsWith('.sql'))
    .sort())
    await db.exec(await readFile(new URL(file, directory), 'utf8'))
  await db.exec(
    `insert into public.koi_workspaces(id,name) values('${workspace}','Estudio Koi'); insert into public.koi_workspace_members values('${workspace}','${user}','admin',now())`,
  )
  t.after(() => db.close())
  const call = async (op: string, p: unknown = {}, actor = user) =>
    db.transaction(async (tx) => {
      await tx.exec('set local role authenticated')
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [
        actor,
      ])
      return (
        await tx.query<{ result: any }>('select koi_prospect($1,$2) result', [
          op,
          JSON.stringify(p),
        ])
      ).rows[0]!.result
    })
  const upload = async (rows: unknown[]) => {
    const preview = await call('preview', { rows })
    assert.equal(preview.rows.length, rows.length)
    return call('commit', { rows, preview })
  }
  const rows = intake(
    'nombre,email,fuente,personal,verified,offer,observation,evidence\n' +
      Array.from(
        { length: 11 },
        (_, i) =>
          'Demo ' +
          i +
          ',demo' +
          i +
          '@example.test,dot,true,true,A,tu curso,web',
      ).join('\n'),
  )
  await assert.rejects(call('list', {}, workspace), { code: '42501' })
  const preview = await call('preview', { rows })
  assert.equal((await call('list')).items.length, 0)
  await call('commit', { rows, preview })
  assert.equal((await upload(rows)).replay, true)
  assert.equal(
    (await upload([{ ...rows[0], name: '', company: 'Demo' }])).rows[0].kind,
    'enrich',
  )
  assert.equal(
    (await upload([{ ...rows[10], personal: false }])).rows[0].kind,
    'conflict',
  )
  const items = (await call('list')).items
  assert.equal(items.length, 11)
  assert.ok(items.every((v: any) => v.profile.name && !v.lead))
  const times: number[] = []
  for (const item of items.filter((v: any) => !v.blocked)) {
    const { id } = item
    let revision = item.revision
    const doOp = async (op: string, data = {}) => {
      revision = (await call(op, { id, revision, ...data })).revision
    }
    const draft = {
      body: 'hola',
      destination: item.profile.email,
      channel: 'email',
    }
    await doOp('draft', draft)
    await assert.rejects(
      call('approve', { id, revision, draft: { ...draft, body: 'otro' } }),
    )
    await doOp('approve', { draft })
    await assert.rejects(call('revoke', { id, revision: 1 }))
    const job = {
      authorized: true,
      recipe: 'tour',
      inputs: ['data:image/png;base64,AAAA'],
    }
    await assert.rejects(doOp('queue', job))
    await doOp('interest')
    if (times.length === 0) {
      await db.exec(
        `insert into koi_private.prospect_policy(workspace_id,per_item) values('${workspace}',0)`,
      )
      await assert.rejects(doOp('queue', job), { code: '22023' })
      await db.exec('update koi_private.prospect_policy set per_item=1')
      await doOp('queue', { ...job, inputs: ['incorrecto'] })
      await doOp('start')
      await doOp('finish')
      assert.equal(
        (await call('list')).items.find((v: any) => v.id === id).flow.job,
        'failed',
      )
    }
    const start = performance.now()
    await doOp('queue', job)
    await assert.rejects(doOp('queue', job))
    await doOp('start')
    await doOp('finish')
    times.push(performance.now() - start)
    await doOp('ready')
    await doOp('publish')
    const ticket = (await call('list')).items.find((v: any) => v.id === id).flow
      .share
    const read = async () =>
      (
        await db.query<{ demo: unknown }>('select koi_prospect_demo($1) demo', [
          ticket,
        ])
      ).rows[0]!.demo
    assert.deepEqual(await read(), { recipe: 'tour', inputs: job.inputs })
    await doOp('unshare')
    assert.equal(await read(), null)
  }
  assert.equal(times.length, 10)
  t.diagnostic('Mock ms ' + JSON.stringify(times.map((v) => Math.round(v))))
  await upload([{ ...rows[0], do_not_contact: true }])
  await upload([{ ...rows[0], do_not_contact: false }])
  assert.ok(
    (await call('list')).items.find(
      (v: any) => v.profile.email === 'demo0@example.test',
    ).blocked,
  )
  await t.test(
    'MCP respeta workspace, reserva, herramientas y replay',
    async () => {
      const first = randomUUID(),
        second = randomUUID(),
        outsider = randomUUID(),
        other = randomUUID()
      await db.exec(
        `insert into auth.users(id) values('${outsider}');insert into koi_workspaces(id,name) values('${other}','Otro');insert into koi_workspace_members values('${other}','${outsider}','operator',now())`,
      )
      for (const secret of [first, second]) {
        await db.query(
          "insert into koi_private.prospect_agents(workspace_id,user_id,fingerprint,scopes,expires) values($1,$2,sha256(convert_to($3,'UTF8')),array['prospects','claim','propose','observe','activity','followups','leads','gift'],now()+interval '1 hour')",
          [workspace, user, secret],
        )
      }
      const command = async (
        cap: string,
        tool: string,
        args: object,
        actor = user,
      ) =>
        db.transaction(async (tx) => {
          await tx.exec('set local role authenticated')
          await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [
            actor,
          ])
          return (
            await tx.query<{ data: any }>(
              'select koi_agent_command($1,$2,$3) data',
              [cap, tool, JSON.stringify(args)],
            )
          ).rows[0]!.data
        })
      await assert.rejects(command(first, 'prospects', {}, outsider), {
        code: '42501',
      })
      assert.deepEqual((await call('list', {}, outsider)).items, [])
      await assert.rejects(command(first, 'draft', {}), { code: '42501' })
      const req = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
      const response = await mcp(command, first, req)
      assert.ok(JSON.stringify(response).includes('prospects'))
      assert.ok(!JSON.stringify(response).includes('"name":"draft"'))
      const args = {
        name: 'Test',
        email: 'test@example.test',
        source: 'fixture',
        request_id: randomUUID(),
      }
      assert.equal((await command(first, 'propose', args)).rows[0].kind, 'new')
      const [item] = await command(first, 'prospects', { query: 'Test' })
      const claim = {
        id: item.id,
        revision: item.revision,
        request_id: randomUUID(),
      }
      const held = await command(first, 'claim', claim)
      assert.deepEqual(await command(first, 'claim', claim), held)
      await assert.rejects(
        command(second, 'claim', { ...claim, revision: held.revision }),
        { code: 'PT409' },
      )
      const edit = {
        id: item.id,
        revision: held.revision,
        request_id: randomUUID(),
        observation: 'Taller',
        evidence: 'web de prueba',
      }
      await command(first, 'observe', edit)
      await assert.rejects(
        command(first, 'observe', { ...edit, observation: 'Otro' }),
        { code: 'PT409' },
      )
      assert.equal(
        (await command(first, 'activity', { id: item.id })).length,
        2,
      )
      assert.equal((await command(first, 'leads', {})).length, 10)
      assert.deepEqual(await command(first, 'followups', {}), [])
      assert.equal((await command(first, 'gift', { id: item.id })).job, null)
      await db.exec('update koi_private.prospect_agents set revoked=true')
      await assert.rejects(command(first, 'scopes', {}), { code: '42501' })
    },
  )
})
