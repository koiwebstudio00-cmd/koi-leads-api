import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { prepareRadar } from '../src/radar-release.ts'
import { createApp } from '../src/app.ts'
test('Radar no se activa por credenciales heredadas ni por una migración incompleta', async () => {
  let migrations = 0
  const run = async () => {
    migrations++
    return false
  }
  const probe = async () => true
  assert.equal(
    await prepareRadar({ KOI_ADMIN_DATABASE_URL: 'unused' }, probe, run),
    false,
  )
  const env = { KOI_RADAR_ENABLED: 'true', KOI_RADAR_MIGRATE: 'true' }
  assert.equal(await prepareRadar(env, probe, run), false)
  assert.equal(migrations, 0)
  assert.equal(
    await prepareRadar(
      { ...env, KOI_MIGRATION_DATABASE_URL: 'unused' },
      probe,
      run,
    ),
    false,
  )
  assert.equal(migrations, 1)
  const active = { KOI_RADAR_ENABLED: 'true' }
  assert.equal(
    await prepareRadar(active, async () => {
      throw Error()
    }),
    false,
  )
  assert.equal(await prepareRadar(active, async () => false), false)
  assert.equal(await prepareRadar(active, probe), true)
})
test('Sin Radar la API conserva health y cierra todos los accesos del piloto', async (t) => {
  const server = createApp({
    origin: 'http://localhost',
    authorize: async () => {
      throw Error('unexpected')
    },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = 'http://127.0.0.1:' + address.port
  const health = await fetch(base + '/health')
  assert.equal(health.status, 200)
  assert.ok(!(await health.json()).capabilities.includes('radar-v2'))
  for (const path of [
    '/api/prospect',
    '/api/public/demo',
    '/api/mcp',
    '/api/mcp/consent',
    '/oauth/token',
    '/oauth/authorize',
  ])
    assert.equal((await fetch(base + path, { method: 'POST' })).status, 503)
})
