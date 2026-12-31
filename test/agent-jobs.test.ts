import { randomUUID, createHash } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { readFile, readdir } from 'node:fs/promises'
test('Agent jobs MCP, Radar y SQL privado', async (t) => {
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
  const key = randomUUID(),
    other = randomUUID(),
    reader = randomUUID(),
    operator = randomUUID(),
    member = randomUUID()
  const kinds = [
    'enqueue',
    'list',
    'claim',
    'release',
    'renew',
    'complete',
    'fail',
  ].map((n) => 'jobs.' + n)
  const all = [...kinds, 'claim', 'observe', 'prospects']
  await db.exec(
    `insert into auth.users values('${member}'); insert into koi_workspace_members values('${workspace}','${member}','operator',now())`,
  )
  for (const token of [key, other, reader, operator]) {
    await db.query(
      `insert into koi_private.prospect_agents(workspace_id,user_id,fingerprint,scopes,expires)
    values($1,$2,sha256(convert_to($3,'UTF8')),$4,now()+interval '1 hour')`,
      [
        workspace,
        token === operator ? member : user,
        token,
        token === reader ? ['jobs.list'] : all,
      ],
    )
  }
  const rpc = async (
    sql: string,
    params: unknown[],
    actor = user,
    role = 'authenticated',
  ) =>
    db.transaction(async (tx) => {
      await tx.exec('set local role ' + role)
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [
        actor,
      ])
      return (await tx.query<{ r: any }>(sql, params)).rows[0]?.r
    })
  const command = (token: string, op: string, args: object = {}) =>
    rpc(
      'select koi_agent_command($1,$2,$3) r',
      [token, op, JSON.stringify(args)],
      token === operator ? member : user,
    )
  const run = (op: string, args: object = {}, token = key) =>
    command(token, 'jobs.' + op, { request_id: randomUUID(), ...args })
  const payload = {
    kind: 'research_prospects',
    niche: 'escuelas',
    country: 'AR',
    count: 2,
    allowed_sources: ['radar'],
    budget: 0,
    send: false,
  }
  const denied = { code: '42501' },
    conflict = { code: 'PT409' }
  await t.test('RLS, grants, role and disabled workspace', async () => {
    for (const role of ['anon', 'authenticated', 'koi_campaign_worker'])
      for (const table of [
        'agent_jobs',
        'agent_job_events',
        'agent_job_enabled',
      ]) {
        assert.deepEqual(
          (
            await db.query(
              `select relrowsecurity as rls,has_table_privilege($1,oid,'select,insert,update,delete') as access from pg_class where oid=$2::regclass`,
              [role, 'koi_private.' + table],
            )
          ).rows,
          [{ rls: true, access: false }],
        )
      }
    await assert.rejects(run('enqueue', { payload }), denied)
    assert.ok(!(await command(key, 'scopes')).includes('jobs.list'))
    await db.exec(
      `insert into koi_private.agent_job_enabled values('${workspace}')`,
    )
    await assert.rejects(run('enqueue', { payload }, operator), denied)
    assert.deepEqual(await command(operator, 'jobs.list'), [])
    await assert.rejects(run('claim', {}, reader), denied)
    await assert.rejects(
      rpc("select koi_agent_command($1,'jobs.list','{}') r", [key], member),
      denied,
    )
  })
  const request = { payload, request_id: randomUUID() }
  await t.test(
    'MCP default off, strict scope discovery, validation and idempotency',
    async () => {
      delete process.env.KOI_AGENT_JOBS_ENABLED
      const off = await import('../src/mcp.ts')
      assert.ok(!off.scopeNames.includes('jobs.list'))
      process.env.KOI_AGENT_JOBS_ENABLED = 'true'
      const path = '../src/mcp.ts?jobs'
      const { mcp } = await import(path)
      const call = (token: string, args: object) =>
        mcp(command, token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'jobs.enqueue', arguments: args },
        })
      await assert.rejects(call('bad', request))
      assert.equal((await call(reader, request)).error.code, -32602)
      for (const bad of [
        { count: 21 },
        { count: 0 },
        { budget: 1 },
        { send: true },
        { actor: user },
        { allowed_sources: ['paid'] },
        { kind: 'draft_prospect' },
        { country: 'ar' },
        { niche: 'email@example.com' },
      ]) {
        const args = { ...request, payload: { ...payload, ...bad } }
        assert.equal((await call(key, args)).error.code, -32602)
        await assert.rejects(command(key, 'jobs.enqueue', args))
      }
      const first = await call(key, request)
      assert.ok(first.result?.content && !first.result.isError)
      assert.deepEqual(await call(key, request), first)
      const job = await run('enqueue', { payload }, other)
      assert.equal(job.id, JSON.parse(first.result.content[0].text).id)
      await assert.rejects(
        run('enqueue', { ...request, payload: { ...payload, niche: 'otro' } }),
        conflict,
      )
      await assert.rejects(
        run('enqueue', { payload: { ...payload, count: 3 } }),
        conflict,
      )
      assert.equal((await command(key, 'jobs.list')).length, 1)
    },
  )
  await t.test(
    'expiry, fencing, delayed retries and third failure',
    async () => {
      const claim = { request_id: randomUUID() }
      const j = await run('claim', claim)
      assert.equal(j.epoch, 1)
      assert.deepEqual(await run('claim', claim), j)
      assert.equal(await run('claim', {}, other), null)
      const lease = { id: j.id, epoch: j.epoch }
      await assert.rejects(run('renew', lease, other), conflict)
      assert.equal((await run('renew', lease)).epoch, 1)
      await db.exec(
        "update koi_private.agent_jobs set deadline=now()-interval '1 second'",
      )
      for (const op of ['complete', 'fail', 'release', 'renew'])
        await assert.rejects(run(op, lease), conflict)
      assert.equal(await run('claim'), null)
      const ready = () =>
        db.exec(
          "update koi_private.agent_jobs set ready_at=now()-interval '1 second'",
        )
      await ready()
      assert.equal((await run('claim')).epoch, 2)
      await assert.rejects(run('claim', claim), conflict)
      await assert.rejects(run('complete', { ...lease, refs: [] }), conflict)
      await run('release', { ...lease, epoch: 2 })
      assert.equal(await run('claim'), null)
      await ready()
      assert.equal((await run('claim')).epoch, 3)
      await assert.rejects(
        run('fail', { ...lease, epoch: 3, reason: 'free text' }),
      )
      assert.equal(
        (await run('fail', { ...lease, epoch: 3, reason: 'timeout' })).status,
        'failed',
      )
      await ready()
      assert.equal(await run('claim'), null)
    },
  )
  await t.test(
    'shared Radar reservation and revision-bound evidence',
    async () => {
      const id = randomUUID()
      await db.query(
        `insert into koi_private.prospect_candidates(workspace_id,id,batch,profile) values($1,$2,'fixture','{"source":"fixture"}')`,
        [workspace, id],
      )
      const job = await run('enqueue', {
        payload: {
          ...payload,
          kind: 'enrich_prospect',
          count: 1,
          prospect_id: id,
        },
      })
      const j = await run('claim', { id: job.id })
      assert.equal(j.revision, 2)
      const lease = { id: j.id, epoch: j.epoch }
      await run('renew', lease)
      await assert.rejects(
        command(other, 'claim', { request_id: randomUUID(), id, revision: 2 }),
        conflict,
      )
      const ref = { prospect_id: id, revision: 2, evidence: 'observation' }
      await assert.rejects(run('complete', { ...lease, refs: [ref] }))
      await command(key, 'observe', {
        id,
        revision: 2,
        request_id: randomUUID(),
        observation: 'fixture',
        evidence: 'fixture',
      })
      await assert.rejects(run('complete', { ...lease, refs: [ref] }))
      const result = await run('complete', {
        ...lease,
        refs: [{ ...ref, revision: 3 }],
      })
      assert.equal(result.status, 'completed')
      assert.equal(
        (
          await command(other, 'claim', {
            request_id: randomUUID(),
            id,
            revision: 3,
          })
        ).revision,
        4,
      )
      assert.ok(
        !JSON.stringify(
          (await db.query('select * from koi_private.agent_job_events')).rows,
        ).includes('fixture'),
      )
    },
  )
  await t.test('Workspace isolation and withdrawn Radar targets', async () => {
    const out = randomUUID(),
      space = randomUUID(),
      id = randomUUID()
    await db.exec(`insert into auth.users values('${out}');
    insert into koi_workspaces(id,name) values('${space}','Other');
    insert into koi_workspace_members values('${space}','${out}','admin',now());
    insert into koi_private.agent_job_enabled values('${space}');
    insert into koi_private.prospect_candidates(workspace_id,id,batch,profile) values('${workspace}','${id}','untouched','{}')`)
    await db.query(
      `insert into koi_private.prospect_agents(workspace_id,user_id,fingerprint,scopes,expires)
    values($1,$2,sha256(convert_to($3,'UTF8')),$4,now()+interval '1 hour')`,
      [space, out, out, all],
    )
    const outside = (tool: string, args: object) =>
      rpc('select koi_agent_command($1,$2,$3) r', [out, tool, args], out)
    const task = {
      payload: {
        ...payload,
        kind: 'review_prospect',
        count: 1,
        prospect_id: id,
      },
    }
    const job = await run('enqueue', task)
    assert.deepEqual(await outside('jobs.list', {}), [])
    await assert.rejects(
      outside('jobs.enqueue', { ...task, request_id: randomUUID() }),
      denied,
    )
    assert.equal(
      await outside('jobs.claim', { id: job.id, request_id: randomUUID() }),
      null,
    )
    await db.query('delete from koi_private.prospect_candidates where id=$1', [
      id,
    ])
    assert.equal(await run('claim', { id: job.id }), null)
    assert.equal(
      (await command(key, 'jobs.list', { status: 'failed' }))[0].id,
      job.id,
    )
  })
  await t.test(
    'OAuth consent, limited remote scopes and revocation',
    async () => {
      const verifier = 'x'.repeat(48),
        resource = 'https://example.test/api/mcp',
        redirect = 'https://client.test/cb'
      const grant = await rpc("select koi_mcp_consent('grant',$1) r", [
        {
          client: 'test',
          resource,
          redirect,
          challenge: createHash('sha256').update(verifier).digest('base64url'),
          scopes: ['jobs.list'],
        },
      ])
      const token = await rpc(
        'select koi_mcp_exchange($1) r',
        [
          {
            client_id: 'test',
            resource,
            redirect_uri: redirect,
            code_verifier: verifier,
            code: grant.code,
            grant_type: 'authorization_code',
          },
        ],
        user,
        'anon',
      )
      const remote = (tool: string) =>
        rpc(
          "select koi_mcp_remote($1,$2,$3,'{}') r",
          [token.access_token, resource, tool],
          user,
          'anon',
        )
      assert.equal((await remote('jobs.list')).length, 3)
      await assert.rejects(remote('jobs.claim'), denied)
      const sessions = await rpc("select koi_mcp_consent('list','{}') r", [])
      await rpc("select koi_mcp_consent('revoke',$1) r", [
        { id: sessions[0].id },
      ])
      await assert.rejects(remote('jobs.list'), denied)
      await db.exec('update koi_private.prospect_agents set revoked=true')
      await assert.rejects(command(key, 'jobs.enqueue', request), denied)
    },
  )
})
