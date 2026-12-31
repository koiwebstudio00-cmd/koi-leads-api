import test from 'node:test'
import assert from 'node:assert/strict'
import { discover } from '../src/gifts/discover.ts'
import { approvedUrl, publicAddress } from '../src/gifts/sources.ts'
import { prospect } from '../src/prospect.ts'

const hosts = ['school.example.test']
const spec = {
  recipe: 'coach',
  paid: false,
  authorized: true,
  inputs: ['https://school.example.test'],
  discovery: { company: 'Taller', observation: 'Curso de fotografía' },
}
test('Lectura limitada a los orígenes públicos habilitados', () => {
  for (const value of [
    'http://school.example.test',
    'https://127.0.0.1',
    'https://school.example.test:8443',
    'https://school.example.test.example.org',
    'https://user@school.example.test',
    'https://school.example.test/?key=x',
  ])
    assert.throws(() => approvedUrl(value, hosts))
  for (const ip of [
    '127.0.0.1',
    '169.254.169.254',
    '10.0.0.1',
    '::1',
    '::ffff:192.168.1.3',
  ])
    assert.equal(publicAddress(ip), false)
  assert.equal(publicAddress('1.1.1.1'), true)
})
test('Búsqueda local sigue el curso elegido y no procesa formularios, precios o promociones', async () => {
  const visited: string[] = []
  const result = await discover(spec, {
    hosts,
    read: async (url) => {
      visited.push(url.pathname)
      return Buffer.from(
        url.pathname === '/'
          ? '<a href="/catalogo#cursos">Cursos de fotografía y edición</a><a href="/curso-fotografia">Fotografía</a>'
          : '<title>Fotografía</title><form>99 horas de duración</form><p>8 horas de duración</p><p>Esta oferta tiene un precio de 25 euros por hoy</p>' +
              Array.from(
                { length: 9 },
                (_, i) =>
                  '<p>Clase ' +
                  i +
                  ' sobre técnicas aplicadas a la fotografía en exteriores.</p>',
              ).join(''),
      )
    },
  })
  assert.deepEqual(visited, ['/', '/curso-fotografia'])
  assert.ok('guide' in result.artifact)
  assert.equal(result.artifact.guide.knowledge.length, 10)
  assert.match(result.artifact.inputs[0]!, /8 horas/)
  assert.doesNotMatch(JSON.stringify(result), /euros|99 horas/)
  assert.equal(result.actual, 0)
})
test('Falla sin inventar información ni elegir otra propiedad o fotos sin código', async () => {
  const read = async () =>
    Buffer.from('<h1>Ejemplo</h1><img src="/sin-codigo.jpg">')
  await assert.rejects(discover(spec, { hosts, read }), /source_facts/)
  await assert.rejects(discover({ ...spec, paid: true }, { hosts, read }))
  const tour = {
    ...spec,
    recipe: 'tour',
    discovery: { company: 'Ejemplo', observation: 'A015' },
  }
  await assert.rejects(discover(tour, { hosts, read }), /source_code/)
  await assert.rejects(
    discover(
      { ...tour, inputs: ['https://school.example.test/A015'] },
      { hosts, read },
    ),
    /source_photos/,
  )
  await assert.rejects(
    prospect(
      async () => assert.fail('No debe encolar'),
      { op: 'generate', id: crypto.randomUUID(), revision: 1, paid: true },
      discover,
    ),
  )
})

test('Production refuses managed proxy mode without disabling address pinning', async () => {
  const { sourceReader } = await import('../src/gifts/sources.ts')
  const env = process.env
  try {
    process.env = {
      ...env,
      NODE_ENV: 'production',
      KOI_GIFT_MANAGED_PROXY: 'true',
      KOI_GIFT_SNAPSHOT_DIR: '',
    }
    const read = sourceReader(hosts, AbortSignal.timeout(1000))
    await assert.rejects(read(new URL(spec.inputs[0]!), 'html'), /source_host/)
  } finally {
    process.env = env
  }
})
