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
    .sort()) {
    if (file === '20261216230000_agent_job_limits.sql') {
      const legacy = randomUUID()
      await db.query(
        "insert into koi_workspaces(id,name) values($1,'Legacy')",
        [legacy],
      )
      await db.query('insert into koi_private.agent_job_enabled values($1)', [
        legacy,
      ])
      await db.query(
        `insert into koi_private.agent_jobs(workspace_id,payload,holder,deadline,epoch)
       values($1,'{"kind":"report_daily","niche":"old"}',gen_random_uuid(),now()+interval '10 minutes',1)`,
        [legacy],
      )
    }
    await db.exec(await readFile(new URL(file, directory), 'utf8'))
  }
  await t.test(
    'Upgrade disables legacy grants and quarantines old leases',
    async () => {
      assert.deepEqual(
        (await db.query('select * from koi_private.agent_job_enabled')).rows,
        [],
      )
      assert.deepEqual(
        (
          await db.query(
            'select holder,deadline,stop_state from koi_private.agent_jobs',
          )
        ).rows,
        [{ holder: null, deadline: null, stop_state: 'needs_human_review' }],
      )
    },
  )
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
  const all = [...kinds, 'claim', 'observe', 'prospects', 'draft']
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
    offer: 'A',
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
        'agent_job_reads',
        'agent_job_lanes',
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
  const assign = async (
    token: string,
    kind: string,
    niche = 'escuelas',
    country = 'AR',
    offer = 'A',
  ) =>
    db.query(
      `insert into koi_private.agent_job_lanes select id,$2,$3,$4,$5 from koi_private.prospect_agents
     where fingerprint=sha256(convert_to($1,'UTF8')) on conflict do nothing`,
      [token, kind, niche, country, offer],
    )
  for (const token of [key, other])
    for (const kind of [
      'research_prospects',
      'enrich_prospect',
      'review_prospect',
    ])
      await assign(token, kind)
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
      const [queued] = await command(key, 'jobs.list')
      assert.equal(await run('claim', { id: queued.id }, operator), null)
      for (const lane of [
        ['report_daily', 'escuelas', 'AR', 'A'],
        ['research_prospects', 'otro', 'AR', 'A'],
        ['research_prospects', 'escuelas', 'UY', 'A'],
        ['research_prospects', 'escuelas', 'AR', 'B'],
      ]) {
        await assign(operator, lane[0]!, lane[1], lane[2], lane[3])
        assert.equal(await run('claim', { id: queued.id }, operator), null)
      }
      assert.equal(await run('claim', { offer: 'B' }), null)
      const claim = { request_id: randomUUID() }
      const j = await run('claim', claim)
      assert.equal(j.epoch, 1)
      assert.deepEqual(await run('claim', claim), j)
      assert.equal(await run('claim', {}, other), null)
      const lease = { id: j.id, epoch: j.epoch }
      await assert.rejects(run('renew', lease, other), conflict)
      const renewal = { ...lease, request_id: randomUUID() }
      const first = await run('renew', renewal)
      assert.equal(first.renewals, 1)
      assert.deepEqual(await run('renew', renewal), first)
      await db.query(
        "update koi_private.agent_jobs set claimed_at=now()-interval '70 minutes', deadline=now()+interval '3 minutes' where id=$1",
        [j.id],
      )
      const second = await run('renew', lease)
      assert.equal(second.deadline, second.max_deadline)
      assert.equal(second.renewals, 2)
      await assert.rejects(run('renew', lease), conflict)
      await db.exec(
        "update koi_private.agent_jobs set deadline=now()-interval '1 second' where holder is not null",
      )
      for (const op of ['complete', 'fail', 'release', 'renew'])
        await assert.rejects(run(op, lease), conflict)
      assert.equal(await run('claim'), null)
      const ready = () =>
        db.exec(
          "update koi_private.agent_jobs set ready_at=now()-interval '1 second' where stop_state is null",
        )
      await ready()
      assert.equal((await run('claim')).renewals, 0)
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
        `insert into koi_private.prospect_candidates(workspace_id,id,batch,profile) values($1,$2,'fixture','{"source":"fixture","category":"escuelas","country":"AR","offer":"A","observation":"old","evidence":"old"}')`,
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
      await assert.rejects(
        command(key, 'claim', { request_id: randomUUID(), id, revision: 2 }),
        conflict,
      )
      const ref = { prospect_id: id, revision: 2, evidence: 'observation' }
      await assert.rejects(run('complete', { ...lease, refs: [ref] }))
      const mutation = {
        id,
        revision: 2,
        request_id: randomUUID(),
        observation: 'fixture',
        evidence: 'fixture',
      }
      await assert.rejects(command(key, 'observe', mutation), conflict)
      await assert.rejects(
        command(key, 'observe', { ...mutation, job_id: j.id, epoch: 2 }),
        denied,
      )
      await command(key, 'observe', {
        id,
        job_id: j.id,
        epoch: j.epoch,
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
    insert into koi_private.prospect_candidates(workspace_id,id,batch,profile) values('${workspace}','${id}','untouched','{"category":"escuelas","country":"AR","offer":"A"}')`)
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
    'Bound research receipts, scope, one active job, daily cap and manual stops',
    async () => {
      const id = randomUUID()
      const profile = {
        country: 'AR',
        offer: 'A',
        category: 'clinicas',
        source: 'fixture',
      }
      await db.query(
        "insert into koi_private.prospect_candidates(workspace_id,id,batch,profile) values($1,$2,'fixture',$3)",
        [workspace, id, profile],
      )
      const task = { ...payload, niche: 'clinicas' }
      await assign(key, task.kind, task.niche)
      await assign(key, task.kind, task.niche, 'UY')
      const job = await run('enqueue', { payload: task })
      const two = await run('enqueue', { payload: { ...task, country: 'UY' } })
      assert.notEqual(job.id, two.id)
      await db.exec('update koi_private.agent_job_enabled set daily_limit=5')
      await assert.rejects(
        run('enqueue', { payload: { ...task, niche: 'otro' } }),
        conflict,
      )
      assert.equal((await run('enqueue', { payload: task })).id, job.id)
      await command(key, 'prospects', { id })
      const held = await run('claim', {
        id: job.id,
        niche: 'clinicas',
        country: 'AR',
        offer: 'A',
      })
      assert.equal(await run('claim', { id: two.id }), null)
      const lease = { id: held.id, epoch: held.epoch }
      const read = { id, job_id: job.id, epoch: held.epoch }
      const refs = [{ prospect_id: id, revision: 1, evidence: 'source' }]
      const close = () => run('complete', { ...lease, refs })
      await assert.rejects(close())
      await assert.rejects(run('complete', { ...lease, refs: [] }))
      await assert.rejects(command(other, 'prospects', read), denied)
      await command(key, 'prospects', read)
      for (const change of [
        { country: 'UY' },
        { category: 'otro' },
        { offer: 'B' },
      ]) {
        await db.query(
          'update koi_private.prospect_candidates set profile=$1 where id=$2',
          [{ ...profile, ...change }, id],
        )
        await assert.rejects(close())
      }
      await db.query(
        'update koi_private.prospect_candidates set profile=$1,revision=2 where id=$2',
        [profile, id],
      )
      refs[0]!.revision = 2
      await assert.rejects(close())
      await command(key, 'prospects', read)
      await db.query(
        "delete from koi_private.agent_job_lanes where niche='clinicas' and country='AR'",
      )
      await assert.rejects(close(), denied)
      await assign(key, task.kind, task.niche)
      assert.equal((await close()).status, 'completed')
      const next = await run('claim', { id: two.id })
      assert.equal(
        (
          await run('fail', {
            id: next.id,
            epoch: 1,
            reason: 'needs_human_review',
          })
        ).status,
        'needs_human_review',
      )
      assert.equal(await run('claim', { id: two.id }), null)
      await assert.rejects(
        rpc('select koi_private.cancel_agent_job($1,$2) r', [
          workspace,
          two.id,
        ]),
        denied,
      )
      await db.query('select koi_private.cancel_agent_job($1,$2)', [
        workspace,
        two.id,
      ])
      assert.equal(
        (await command(key, 'jobs.list', { status: 'cancelled' }))[0].id,
        two.id,
      )
      await db.exec('update koi_private.agent_job_enabled set daily_limit=10')
    },
  )
  await t.test(
    'Target dedup survives a category change and stale Radar writes cannot follow a new lease',
    async () => {
      const id = randomUUID()
      await db.query(
        `insert into koi_private.prospect_candidates(workspace_id,id,batch,profile)
      values($1,$2,'fixture','{"category":"escuelas","country":"AR","offer":"A","source":"fixture"}')`,
        [workspace, id],
      )
      const task = {
        ...payload,
        kind: 'enrich_prospect',
        prospect_id: id,
        count: 1,
      }
      const job = await run('enqueue', { payload: task })
      await db.query(
        'update koi_private.prospect_candidates set profile=profile||$1::jsonb where id=$2',
        [{ category: 'otro' }, id],
      )
      await assert.rejects(
        run('enqueue', { payload: { ...task, niche: 'otro' } }),
        conflict,
      )
      await db.query(
        'update koi_private.prospect_candidates set profile=profile||$1::jsonb where id=$2',
        [{ category: 'escuelas' }, id],
      )
      const claim = { id: job.id, request_id: randomUUID() }
      const first = await run('claim', claim)
      const mutation = {
        job_id: job.id,
        epoch: first.epoch,
        id,
        revision: first.revision,
        request_id: randomUUID(),
        observation: 'fixture',
        evidence: 'fixture',
      }
      assert.equal((await command(key, 'observe', mutation)).revision, 3)
      await db.query(
        "update koi_private.agent_jobs set deadline=now()-interval '1 hour',ready_at=now()-interval '30 minutes' where id=$1",
        [job.id],
      )
      await db.query(
        "update koi_private.prospect_candidates set lease_until=now()-interval '1 hour' where id=$1",
        [id],
      )
      await assert.rejects(command(key, 'observe', mutation), denied)
      const second = await run('claim', { id: job.id })
      assert.equal(second.epoch, 2)
      await assert.rejects(run('claim', claim), conflict)
      await assert.rejects(
        command(key, 'observe', {
          ...mutation,
          revision: second.revision,
          request_id: randomUUID(),
        }),
        denied,
      )
      await assert.rejects(
        command(key, 'claim', {
          id,
          revision: second.revision,
          request_id: randomUUID(),
        }),
        conflict,
      )
      await assert.rejects(
        run('complete', {
          id: job.id,
          epoch: 2,
          refs: [
            {
              prospect_id: id,
              revision: second.revision,
              evidence: 'observation',
            },
          ],
        }),
      )
      await db.query('select koi_private.cancel_agent_job($1,$2)', [
        workspace,
        job.id,
      ])
      await assert.rejects(run('renew', { id: job.id, epoch: 2 }), conflict)
      assert.equal(
        (
          await command(other, 'claim', {
            id,
            revision: second.revision,
            request_id: randomUUID(),
          })
        ).revision,
        second.revision + 1,
      )
    },
  )
  await t.test(
    'Draft requires new Radar work, exact retry remains safe and no approval is issued',
    async () => {
      const id = randomUUID()
      const profile = {
        category: 'escuelas',
        country: 'AR',
        offer: 'A',
        verified: true,
        personal: true,
        observation: 'fixture',
        evidence: 'fixture',
        email: 'fixture@example.invalid',
      }
      await db.query(
        `insert into koi_private.prospect_candidates(workspace_id,id,batch,profile,flow)
      values($1,$2,'fixture',$3,'{"draft":{"body":"old"}}')`,
        [workspace, id, profile],
      )
      await assign(key, 'draft_prospect')
      const job = await run('enqueue', {
        payload: {
          ...payload,
          kind: 'draft_prospect',
          count: 1,
          prospect_id: id,
        },
      })
      const held = await run('claim', { id: job.id })
      const close = (revision: number) =>
        run('complete', {
          id: held.id,
          epoch: held.epoch,
          refs: [{ prospect_id: id, revision, evidence: 'draft' }],
        })
      await assert.rejects(close(held.revision))
      const write = {
        job_id: job.id,
        epoch: held.epoch,
        id,
        revision: held.revision,
        request_id: randomUUID(),
        body: 'new',
      }
      await assert.rejects(
        command(key, 'draft', { ...write, body: 'old' }),
        conflict,
      )
      const result = await command(key, 'draft', write)
      assert.deepEqual(await command(key, 'draft', write), result)
      assert.equal((await close(result.revision)).status, 'completed')
      assert.deepEqual(
        (
          await db.query(
            "select flow?'approval' approved from koi_private.prospect_candidates where id=$1",
            [id],
          )
        ).rows,
        [{ approved: false }],
      )
    },
  )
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
      assert.deepEqual(await remote('jobs.list'), [])
      await assign(token.access_token, 'research_prospects')
      assert.ok((await remote('jobs.list')).length >= 1)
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
