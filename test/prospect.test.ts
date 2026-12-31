import { once } from 'node:events'
import { seedInbox, inboxFixture } from './inbox-fixture.ts'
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
        await tx.query<{ result: any }>('select koi_radar_v2($1,$2) result', [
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
  await t.test(
    '1700 candidatos ficticios, retiro atómico e idempotencia',
    async () => {
      const rows = Array.from({ length: 1700 }, (_, i) => ({
        name: 'Persona ' + i,
        source: 'fixture',
        email: 'lote' + i + '@example.test',
      }))
      const preview = await call('preview', { rows })
      assert.equal(
        preview.rows.filter((r: { kind: string }) => r.kind === 'new').length,
        1700,
      )
      assert.equal((await call('list')).items.length, 0)
      assert.deepEqual(await call('batches'), [])
      const { digest } = preview
      await call('commit', { rows, preview })
      assert.equal((await call('commit', { rows, preview })).replay, true)
      assert.equal((await call('list')).items.length, 1700)
      assert.equal((await call('batches'))[0].digest, digest)
      assert.equal((await call('withdraw', { digest })).withdrawn, 1700)
      assert.equal((await call('withdraw', { digest })).replay, true)
      assert.equal((await call('preview', { rows })).withdrawn, true)
      await assert.rejects(call('commit', { rows, preview }), { code: 'PT409' })
      assert.equal((await call('list')).items.length, 0)
    },
  )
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
  assert.equal((await call('metrics')).contacted, 0)
  assert.equal((await call('metrics')).revenue, null)
  assert.deepEqual(await call('meetings'), [])
  const items = (await call('list')).items
  assert.equal(items.length, 11)
  assert.ok(items.every((v: any) => v.profile.name && !v.lead))
  const times: number[] = []
  for (const item of items.filter((v: any) => !v.blocked)) {
    const { id } = item
    let revision = item.revision
    let lease: string | undefined
    const doOp = async (op: string, data = {}) => {
      const result = await call(op, {
        id,
        revision,
        ...(op === 'finish' ? { lease } : {}),
        ...data,
      })
      revision = result.revision
      lease = result.lease
    }
    const draft = {
      body: 'hola',
      destination: item.profile.email,
      channel: 'email',
    }
    assert.equal(item.profile.verified, false)
    await assert.rejects(doOp('draft', draft))
    await doOp('verify', {
      channel: 'email',
      offer: 'A',
      confirmed: true,
      observation: 'tu curso',
      evidence: 'web',
    })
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
      await assert.rejects(
        doOp('queue', { ...job, recipe: 'coach', paid: true }),
        { code: '22023' },
      )
      await db.exec('update koi_private.prospect_policy set per_item=1')
      await doOp('queue', { ...job, inputs: ['incorrecto'] })
      await doOp('start')
      await doOp('finish')
      assert.equal(
        (await call('list')).items.find((v: any) => v.id === id).flow.job,
        'failed',
      )
    }
    const clip = 'data:audio/mpeg;base64,' + 'A'.repeat(120)
    if (!times.length) {
      await assert.rejects(call('music', { name: 'Pista', clip }), {
        code: '42501',
      })
      await call('music', { name: 'Pista', clip, authorized: true })
      const state = await call('list')
      assert.equal(state.music.name, 'Pista')
      assert.ok(!JSON.stringify(state).includes(clip))
      await assert.rejects(
        doOp('queue', { ...job, musicVersion: randomUUID() }),
        { code: 'PT409' },
      )
    }
    const start = performance.now()
    await doOp('queue', job)
    await assert.rejects(doOp('queue', job))
    if (!times.length) {
      await assert.rejects(
        db.query("select koi_private.radar_worker_v2('next','{}')"),
        { code: '42501' },
      )
      await db.query(
        'insert into koi_private.senders(workspace_id,instance) values($1,$2)',
        [workspace, 'test-only'],
      )
      await db.query(
        "insert into koi_private.machine_bindings values(session_user,$1,'worker')",
        [workspace],
      )
      const worker = async (op: string, p: object) =>
        db.transaction(async (tx) => {
          await tx.exec('set local role koi_campaign_worker')
          return (
            await tx.query<{ result: any }>(
              'select koi_private.radar_worker_v2($1,$2) result',
              [op, JSON.stringify(p)],
            )
          ).rows[0]!.result
        })
      assert.deepEqual(await worker('next', {}), { id, revision })
      const { music } = await call('list')
      await call('music', { version: music.version, remove: true })
      assert.equal((await call('list')).music, null)
      const claim = await worker('start', { id, revision })
      assert.equal(claim.spec.settings.music, clip)
      assert.equal(claim.spec.settings.musicAuthorized, true)
      await assert.rejects(call('start', { id, revision }), { code: 'PT409' })
      revision = claim.revision
      lease = claim.lease
      assert.equal(await worker('next', {}), null)
    } else await doOp('start')
    const artifact = { recipe: 'tour', video: 'data:video/mp4;base64,AAAA' }
    await doOp('finish', { artifact, actual: 0 })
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
    assert.deepEqual(await read(), artifact)
    await doOp('unshare')
    assert.equal(await read(), null)
  }
  assert.equal(times.length, 10)
  await t.test(
    'Denied normalizado, sin verificación heredada ni reapertura por reimportación',
    async () => {
      for (const [n, consent] of [
        '  DENIED  ',
        'DeNiEd',
        ' denied ',
      ].entries()) {
        const mail = 'denied' + n + '@example.test'
        const csv = intake(
          'name,email,source,consent,personal,verified,offer,observation,evidence\nBaja,' +
            mail +
            ',qa,' +
            consent +
            ',TRUE,TRUE,A,curso,sitio',
        )
        assert.equal(csv[0]?.consent, 'denied')
        assert.equal(
          (await upload([{ ...csv[0], consent, verified: true }])).rows[0]
            .blocked,
          true,
        )
        const c = (await call('list')).items.find(
          (v: any) => v.profile.email === mail,
        )
        await assert.rejects(
          call('draft', { id: c.id, revision: c.revision, body: 'texto' }),
        )
        assert.equal(
          (await upload([{ ...csv[0], consent: 'granted' }])).rows[0].blocked,
          true,
        )
      }
    },
  )
  t.diagnostic('Mock ms ' + JSON.stringify(times.map((v) => Math.round(v))))
  await upload([{ ...rows[0], do_not_contact: true }])
  await upload([{ ...rows[0], do_not_contact: false }])
  await assert.rejects(call('withdraw', { digest: preview.digest }), {
    code: 'PT409',
  })
  assert.ok(
    (await call('list')).items.find(
      (v: any) => v.profile.email === 'demo0@example.test',
    ).blocked,
  )
  await t.test(
    'OAuth remoto HTTP con PKCE, rotación, aislamiento de permisos y revocación',
    async (t) => {
      const { createApp } = await import('../src/app.ts')
      const { createHash, randomBytes } = await import('node:crypto')
      const origin = 'https://api.example.test',
        resource = origin + '/api/mcp',
        client_id = 'test',
        redirect_uri = 'https://example.test/callback'
      const authToken = randomUUID()
      const invoke = async (sql: string, args: unknown[], admin = false) =>
        db.transaction(async (tx) => {
          await tx.exec(
            admin ? 'set local role authenticated' : 'set local role anon',
          )
          if (admin)
            await tx.query(
              "select set_config('request.jwt.claim.sub',$1,true)",
              [user],
            )
          return (await tx.query<{ result: unknown }>(sql, args)).rows[0]!
            .result
        })
      const { configureRemote } = await import('../src/mcp-http.ts')
      const configured = configureRemote(
        async (name, args: any) => {
          if (name === 'koi_mcp_current')
            return invoke('select koi_mcp_current($1,$2,$3) result', [
              args.credential,
              args.kind,
              JSON.stringify(args.allowed),
            ])
          if (name === 'koi_mcp_exchange')
            return invoke('select koi_mcp_exchange($1) result', [
              JSON.stringify(args.p),
            ])
          assert.equal(name, 'koi_mcp_remote')
          return invoke('select koi_mcp_remote($1,$2,$3,$4) result', [
            args.bearer,
            args.audience,
            args.tool_name,
            JSON.stringify(args.args),
          ])
        },
        {
          KOI_MCP_ORIGIN: origin,
          KOI_MCP_CLIENTS: JSON.stringify([
            {
              id: client_id,
              redirect: redirect_uri,
              scopes: ['tasks', 'agenda'],
            },
          ]),
        },
      )!
      const server = createApp({
        radarEnabled: true,
        origin: 'https://app.example.test',
        remote: configured,
        authorize: async (token) => {
          assert.equal(token, authToken)
          return {
            membership: { role: 'admin' },
            consent: (op: string, p: object) =>
              invoke(
                'select koi_mcp_consent($1,$2) result',
                [op, JSON.stringify(p)],
                true,
              ),
          } as unknown as import('../src/store.ts').UserStore
        },
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      t.after(() => {
        server.close()
      })
      const address = server.address()
      assert(address && typeof address !== 'string')
      const base = 'http://127.0.0.1:' + address.port
      const post = (path: string, body: object, token?: string) =>
        fetch(base + path, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: 'Bearer ' + token } : {}),
          },
          body: JSON.stringify(body),
        })
      const consent = async (p: object) =>
        (await post('/api/mcp/consent', p, authToken)).json()
      const exchange = (params: Record<string, string>) =>
        fetch(base + '/oauth/token', {
          method: 'POST',
          body: new URLSearchParams({ client_id, resource, ...params }),
        })
      const verifier = randomBytes(48).toString('base64url')
      const query = {
        client_id,
        redirect_uri,
        resource,
        state: randomUUID(),
        response_type: 'code',
        code_challenge_method: 'S256',
        code_challenge: createHash('sha256')
          .update(verifier)
          .digest('base64url'),
      }
      assert.equal(
        (
          await (
            await fetch(base + '/.well-known/oauth-protected-resource/api/mcp')
          ).json()
        ).resource,
        resource,
      )
      const auth = await fetch(
        base + '/oauth/authorize?' + new URLSearchParams(query),
        { redirect: 'manual' },
      )
      assert.equal(auth.status, 302)
      assert.equal((await post('/api/mcp', {})).status, 401)
      assert.equal(
        (
          await post(
            '/api/mcp/consent',
            { op: 'grant', query, scopes: ['finance'] },
            authToken,
          )
        ).status,
        403,
      )
      const { redirect } = await consent({
        op: 'grant',
        query,
        scopes: ['tasks'],
      })
      const code = new URL(redirect).searchParams.get('code')!
      const grant = {
        code,
        redirect_uri,
        grant_type: 'authorization_code',
        code_verifier: verifier,
      }
      assert.equal(
        (await exchange({ ...grant, code_verifier: 'x'.repeat(43) })).status,
        400,
      )
      const session = await (await exchange(grant)).json()
      assert.equal((await exchange(grant)).status, 400)
      const body = { id: 1, method: 'tools/list', jsonrpc: '2.0' }
      const response = await (
        await post('/api/mcp', body, session.access_token)
      ).json()
      assert.deepEqual(
        response.result.tools.map((v: { name: string }) => v.name),
        ['tasks'],
      )
      const { Client } =
        await import('@modelcontextprotocol/sdk/client/index.js')
      const { StreamableHTTPClientTransport } =
        await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
      const client = new Client({ name: 'koi-fixture', version: '1' })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(base + '/api/mcp'), {
          requestInit: {
            headers: { Authorization: 'Bearer ' + session.access_token },
          },
        }),
      )
      try {
        assert.deepEqual(
          (await client.listTools()).tools.map((t) => t.name),
          ['tasks'],
        )
        assert.ok(
          !(await client.callTool({ name: 'tasks', arguments: {} })).isError,
        )
        await assert.rejects(
          client.callTool({ name: 'finance', arguments: {} }),
        )
      } finally {
        await client.close()
      }
      const refresh = {
        grant_type: 'refresh_token',
        refresh_token: session.refresh_token,
      }
      const rotated = await (await exchange(refresh)).json()
      assert.equal((await exchange(refresh)).status, 400)
      assert.equal(
        (await post('/api/mcp', body, session.access_token)).status,
        401,
      )
      assert.equal(
        (await post('/api/mcp', body, rotated.access_token)).status,
        200,
      )
      const [entry] = await consent({ op: 'list' })
      configured.clients[0]!.scopes = ['agenda']
      assert.equal(
        (await post('/api/mcp', body, rotated.access_token)).status,
        401,
      )
      configured.clients[0]!.scopes = ['tasks', 'agenda']
      assert.equal(
        (await post('/api/mcp', body, rotated.access_token)).status,
        401,
      )
      const newer = await consent({
        op: 'grant',
        query,
        scopes: ['tasks', 'agenda'],
      })
      const prev = await (
        await exchange({
          ...grant,
          code: new URL(newer.redirect).searchParams.get('code')!,
        })
      ).json()
      assert.ok(prev.access_token)
      await consent({ op: 'grant', query, scopes: ['agenda'] })
      assert.equal(
        (await post('/api/mcp', body, prev.access_token)).status,
        401,
      )
      assert.equal(
        (
          await exchange({
            grant_type: 'refresh_token',
            refresh_token: prev.refresh_token,
          })
        ).status,
        400,
      )
      assert.equal(
        (
          await exchange({
            grant_type: 'refresh_token',
            refresh_token: rotated.refresh_token,
          })
        ).status,
        400,
      )
      assert.equal(
        (await post('/api/mcp', body, rotated.access_token)).status,
        401,
      )
      assert.equal(await consent({ op: 'revoke', id: entry.id }), true)
      assert.equal(
        (await post('/api/mcp', body, rotated.access_token)).status,
        401,
      )
    },
  )
  await t.test(
    'Tanda piloto, verificación manual, bloqueo heredado y seguimiento',
    async () => {
      const pilot = Array.from({ length: 40 }, (_, i) => ({
        name: 'Demo',
        source: 'fixture',
        offer: i < 20 ? 'A' : 'B',
        email: 'piloto' + i + '@example.test',
      }))
      const report = await call('preview', { rows: pilot })
      assert.equal(
        report.rows.filter((row: { kind: string }) => row.kind === 'new')
          .length,
        40,
      )
      await upload([
        { source: 'fixture', email: 'stop@example.test', do_not_contact: true },
      ])
      assert.ok(
        (
          await upload([
            {
              source: 'fixture',
              name: 'Bloqueado',
              email: 'stop@example.test',
            },
          ])
        ).rows[0].blocked,
      )
      await upload([pilot[0]])
      const candidate = (await call('list')).items.find(
        (i: any) => i.profile.email === pilot[0]!.email,
      )
      const id = candidate.id
      const draft = {
        destination: pilot[0]!.email,
        channel: 'email',
        body: 'hola',
      }
      await assert.rejects(call('draft', { id, revision: 1, ...draft }))
      await call('verify', {
        id,
        revision: 1,
        confirmed: true,
        channel: 'email',
        offer: 'A',
        observation: 'tu taller',
        evidence: 'fuente',
      })
      await call('draft', { id, revision: 2, ...draft })
      await call('approve', { id, revision: 3, draft })
      await call('record', { id, revision: 4 })
      const open = async () =>
        (await db.query("select * from koi_followups where status='pending'"))
          .rows.length
      assert.equal(await open(), 1)
      await assert.rejects(call('draft', { id, revision: 5, ...draft }))
      await call('pause', { id, revision: 5 })
      assert.equal(await open(), 0)
    },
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
      assert.equal(
        (await command(first, 'prospects', { id: item.id, available: true }))
          .length,
        1,
      )
      const race = await Promise.allSettled([
        command(first, 'claim', claim),
        command(second, 'claim', { ...claim, request_id: randomUUID() }),
      ])
      assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1)
      assert.equal(
        race[1]?.status === 'rejected' && race[1].reason.code,
        'PT409',
      )
      const held = await command(first, 'claim', claim)
      const reserved = (await call('list')).items.find(
        (v: any) => v.id === item.id,
      )
      assert.equal(reserved.reservedUntil, held.until)
      const history = await call('history', { id: item.id })
      assert.deepEqual(
        history.map((v: any) => v.action),
        ['claim'],
      )
      assert.deepEqual(Object.keys(history[0]).sort(), [
        'action',
        'job',
        'occurred',
        'revision',
      ])
      assert.deepEqual(await call('history', { id: item.id }, outsider), [])
      await assert.rejects(
        command(first, 'claim', { ...claim, revision: held.revision }),
        { code: 'PT409' },
      )
      assert.deepEqual(await command(first, 'claim', claim), held)
      assert.deepEqual(
        await command(second, 'prospects', { id: item.id, available: true }),
        [],
      )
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
      assert.equal((await command(first, 'leads', {})).length, 11)
      assert.deepEqual(await command(first, 'followups', {}), [])
      assert.equal((await command(first, 'gift', { id: item.id })).job, null)
      await seedInbox(db, workspace, user)
      await db.exec(
        "update koi_private.prospect_agents set scopes=scopes||array['inbox','tasks','agenda','outbound','projects','deliveries','metrics','pipeline','finance']",
      )
      assert.equal(
        (await command(first, 'inbox', { status: 'pending' })).total,
        2,
      )
      assert.equal((await command(first, 'inbox', {})).items, null)
      for (const platform of ['whatsapp', 'instagram']) {
        const channel = await command(first, 'inbox', {
          platform,
          detail: true,
        })
        assert.equal(channel.total, 1)
        assert.deepEqual(
          (await command(first, 'inbox', { platform, detail: true, offset: 1 }))
            .items,
          [],
        )
      }
      assert.deepEqual(
        await command(first, 'leads', { offset: 1 }),
        (await command(first, 'leads', {})).slice(1),
      )
      assert.equal(
        (
          await command(first, 'inbox', {
            detail: true,
            timezone: 'Europe/Madrid',
          })
        ).items[0].label,
        'Ana Inbox',
      )
      for (const section of [
        'tasks',
        'agenda',
        'outbound',
        'projects',
        'deliveries',
        'metrics',
        'pipeline',
      ])
        assert.ok((await command(first, section, {})).total >= 0)
      const detail = { id: inboxFixture.waChat, channel: 'inbox' }
      await assert.rejects(command(first, 'message_detail', detail), {
        code: '42501',
      })
      await db.exec(
        "update koi_private.prospect_agents set scopes=scopes||array['message_detail']",
      )
      assert.equal((await command(first, 'message_detail', detail)).length, 1)
      await assert.rejects(command(first, 'finance', {}), { code: '42501' })
      await db.exec('update koi_private.prospect_agents set revoked=true')
      await assert.rejects(command(first, 'scopes', {}), { code: '42501' })
    },
  )
  await t.test(
    'Baja posterior cancela el primero, permite el segundo e invalida enlaces',
    async () => {
      const chosen = (await call('list')).items
        .filter((i: any) => !i.blocked && i.flow.job === 'ready')
        .slice(0, 6)
      const [first, second, third, fourth, fifth, sixth] = chosen
      for (const c of [first, second])
        await call('queue', {
          id: c.id,
          revision: c.revision,
          authorized: true,
          recipe: 'tour',
          inputs: ['foto'],
        })
      const deny = (id: string) =>
        db.query("update koi_leads set consent='denied' where id=$1", [id])
      await deny(first.lead)
      const next = async () =>
        (
          await db.query<{ j: any }>(
            "select koi_private.radar_worker_v2('next','{}') j",
          )
        ).rows[0]!.j
      for (let i = 0; i < 3; i++) assert.equal((await next()).id, second.id)
      const status = async (id: string) =>
        (await call('list')).items.find((c: any) => c.id === id)
      assert.equal((await status(first.id)).flow.job, 'cancelled')
      const job = await next()
      assert.ok((await call('start', job)).lease)
      assert.equal(await next(), null)
      assert.equal(
        (
          await upload([
            {
              name: first.profile.name,
              email: first.profile.email,
              source: 'replay',
              personal: true,
            },
          ])
        ).rows[0].blocked,
        true,
      )
      const read = async (ticket: string) =>
        (await db.query<{ v: any }>('select koi_demo_v2($1) v', [ticket]))
          .rows[0]!.v
      const phone = '5491100001234'
      await db.query('update public.koi_leads set phone=$1 where id=$2', [
        phone,
        fifth.lead,
      ])
      await call('publish', { id: fifth.id, revision: fifth.revision })
      const link = (await status(fifth.id)).flow.share
      assert.ok(await read(link))
      await db.query(
        "insert into public.koi_suppressions(workspace_id,phone,reason) values($1,$2,'qa')",
        [workspace, phone],
      )
      assert.equal(await read(link), null)
      const artifact = {
        recipe: 'coach',
        inputs: ['private'],
        sources: ['private'],
        prompt: 'private',
        guide: {
          knowledge: [
            {
              answer: 'respuesta',
              question: 'consulta',
              topic: 'tema',
              evidence: 'private',
            },
          ],
        },
      }
      await db.query(
        'update koi_private.prospect_media set artifact=$1 where candidate=$2',
        [JSON.stringify(artifact), sixth.id],
      )
      await db.query(
        'update koi_private.prospect_candidates set flow=flow||\'{"recipe":"coach"}\' where id=$1',
        [sixth.id],
      )
      await call('publish', { id: sixth.id, revision: sixth.revision })
      const data = await read((await status(sixth.id)).flow.share)
      assert.equal(data.guide.knowledge[0].answer, 'respuesta')
      assert.ok(!JSON.stringify(data).includes('private'))
      for (const c of [third, fourth]) {
        await call('publish', { id: c.id, revision: c.revision })
        const ticket = (await status(c.id)).flow.share
        assert.ok(await read(ticket))
        if (c === third) await deny(c.lead)
        else await call('block', { id: c.id, revision: c.revision + 1 })
        assert.equal(await read(ticket), null)
      }
    },
  )
})

test('El transporte stdio llega al endpoint privado sin compartir la sesión con las herramientas', async (t) => {
  const { createApp } = await import('../src/app.ts')
  const { spawn } = await import('node:child_process')

  const { ApiError } = await import('../src/store.ts')
  const token = randomUUID(),
    cap = randomUUID()
  const server = createApp({
    radarEnabled: true,
    origin: 'http://localhost',
    authorize: async (value) => {
      if (value !== token) throw new ApiError(401, 'Sesión inválida')
      return {
        agent: async (key: string, tool: string) => {
          assert.equal(key, cap)
          return tool === 'scopes' ? ['leads'] : [{ name: 'Demo' }]
        },
      } as unknown as import('../src/store.ts').UserStore
    },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
  })
  const address = server.address()
  assert(address && typeof address !== 'string')
  const url = 'http://127.0.0.1:' + address.port + '/api/mcp'
  assert.equal((await fetch(url, { method: 'POST' })).status, 401)
  const child = spawn(process.execPath, ['scripts/mcp-stdio.ts'], {
    env: { KOI_MCP_URL: url, KOI_MCP_USER_JWT: token, KOI_MCP_AGENT: cap },
  })
  let output = ''
  child.stdout.on('data', (chunk) => {
    output += chunk
  })
  for (const [id, method] of [
    'initialize',
    'tools/list',
    'tools/call',
    'tools/call',
  ].entries()) {
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method,
        id,
        params: { name: id === 3 ? 'send' : 'leads' },
      }) + '\n',
    )
  }
  child.stdin.end()
  await once(child, 'close')
  assert(!output.includes(token) && !output.includes(cap))
  const replies = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(replies[0].result.serverInfo.name, 'koi-leads')
  assert.equal(replies[1].result.tools.length, 1)
  assert.match(replies[2].result.content[0].text, /Demo/)
  assert.equal(replies[3].error.code, -32602)
})
