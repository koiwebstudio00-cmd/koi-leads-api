import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { coach, redact } from '../src/gifts/coach.ts'
import { reelSpec } from '../src/gifts/reel.ts'
import { reconcileBackup } from '../src/prospect-backup.ts'
test('Sanear un respaldo sin perder enlaces, historiales, IDs ni bajas', () => {
  const source = {
    leads: [{ id: 1, source_id: 'ABC', name: 'Prueba', raw: 'privado' }],
    identifiers: [{ lead_id: 1, key: 'email:demo@example.test' }],
    lead_offers: [{ lead_id: 1, product: 'cubiko' }],
    contact_attempts: [
      { lead_id: 1, outcome: 'opt_out', request_payload: 'privado' },
    ],
  }
  const [result] = reconcileBackup(source)
  assert.equal(result!.source_id, '1')
  assert.equal(result!.origin_source_id, 'ABC')
  assert.deepEqual(result!.identifiers, ['email:demo@example.test'])
  assert.equal(result!.do_not_contact, true)
  assert.equal(JSON.stringify(result).includes('privado'), false)
  assert.throws(() => reconcileBackup({ ...source, leads: [{ id: 2 }] }))
  assert.throws(() =>
    reconcileBackup({ ...source, leads: [{ id: 1 }, { id: '1' }] }),
  )
})
test('Autorización de música, duración y texto de placas', () => {
  assert.equal(reelSpec.parse({}).duration, 12)
  for (const spec of [
    { music: 'data:audio/mpeg;base64,AAAA' },
    { duration: 16 },
    { title: '{malformed}' },
  ])
    assert.equal(reelSpec.safeParse(spec).success, false)
})
test('OpenAI simulado valida atribución, precio, errores y privacidad', async () => {
  const rows = Array.from(
    { length: 10 },
    (_, i) =>
      'Clase ' + i + ' | El programa incluye ejercicios. test@example.test',
  )
  const guide = {
    tone: 'Directo',
    method: 'Ejercicios',
    cta: '',
    boundaries: 'Sin promesas',
    prompt: 'Asistente de prueba',
    knowledge: rows.map((_, i) => ({
      source: i + 1,
      topic: 'Taller',
      question: '¿Qué incluye?',
      answer: 'Ejercicios',
      evidence: 'incluye ejercicios',
    })),
  }
  let calls = 0
  const fake: typeof fetch = async (url, init) => {
    calls++
    assert.equal(url, 'https://api.openai.com/v1/responses')
    const body = JSON.parse(String(init?.body))
    assert.equal(body.store, false)
    assert(!body.input.includes('example.test'))
    return Response.json({
      status: 'completed',
      usage: { input_tokens: 1000, output_tokens: 1000 },
      output: [
        {
          type: 'message',
          content: [{ type: 'output_text', text: JSON.stringify(guide) }],
        },
      ],
    })
  }
  const result = await coach(rows, undefined, randomUUID(), fake)
  assert.ok(result.actual! > 0 && result.actual! < 0.06)
  assert.equal(calls, 1)
  guide.knowledge[0]!.evidence = '"incluye ejercicios"'
  const quoted = await coach(rows, undefined, randomUUID(), fake)
  assert.equal(
    quoted.artifact.guide?.knowledge[0]?.evidence,
    'incluye ejercicios',
  )
  guide.knowledge[0]!.evidence = '"sin fuente válida"'
  await assert.rejects(coach(rows, undefined, randomUUID(), fake), /citation/)
  await assert.rejects(
    coach(
      rows,
      undefined,
      randomUUID(),
      async () => new Response(null, { status: 429 }),
    ),
    /provider_429/,
  )
  assert.equal(redact('test@example.test'), '[correo]')
  assert.equal((await coach(rows, undefined, undefined, fake)).actual, 0)
  assert.equal(calls, 3)
})

test('Valida los documentos antes del audio y limita la transcripción a datos autorizados', async () => {
  const { execFileSync } = await import('node:child_process')
  const bytes = execFileSync(
    'ffmpeg',
    [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=16000:cl=mono',
      '-t',
      '2',
      '-metadata',
      'title=privado',
      '-f',
      'mp3',
      'pipe:1',
    ],
    { env: { PATH: process.env.PATH } },
  )
  const audio = 'data:audio/mpeg;base64,' + bytes.toString('base64')
  const { prepareMusic } = await import('../src/gifts/music.ts')
  const setting = {
    audio,
    name: 'Prueba.mp3',
    authorized: true,
    version: null,
    remove: false,
  }
  await assert.rejects(prepareMusic({ ...setting, authorized: false }))
  await assert.rejects(
    prepareMusic({ ...setting, audio: 'data:audio/mpeg;base64,AAAA' }),
  )
  const saved = await prepareMusic(setting)
  assert.ok(!saved.remove && saved.clip.startsWith('data:audio/mpeg;base64,'))
  assert.ok(!('audio' in saved))
  assert.ok(
    !Buffer.from(saved.clip.split(',')[1]!, 'base64').includes('privado'),
  )
  const rows = Array.from(
    { length: 9 },
    (_, i) => 'Taller ' + i + ' | Texto de la fuente.',
  )
  let calls = 0
  const fake: typeof fetch = async (url, init) => {
    calls++
    if (calls === 1) {
      assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions')
      assert.ok(init?.body instanceof FormData)
      assert.equal(init.body.get('model'), 'gpt-transcribe')
      const file = init.body.get('file')
      assert.ok(file instanceof Blob)
      assert.equal(file.type, 'audio/wav')
      assert.ok(!Buffer.from(await file.arrayBuffer()).includes('privado'))
      return Response.json({
        text: 'Clase de ventas de ejemplo. correo@example.test',
      })
    }
    assert.equal(url, 'https://api.openai.com/v1/responses')
    const input = JSON.parse(String(init?.body)).input
    assert.ok(input.includes('Clase de ventas'))
    assert.ok(!input.includes('correo@example.test'))
    return new Response(null, { status: 429 })
  }
  await assert.rejects(
    coach(
      rows.map(() => rows[0]!),
      audio,
      randomUUID(),
      fake,
    ),
    /ten_sources/,
  )
  assert.equal(calls, 0)
  await assert.rejects(coach(rows, audio, randomUUID(), fake), /provider_429/)
  assert.equal(calls, 2)
})

test('Cuenta solo los segundos informados y valida las citas sin repetir llamadas', async () => {
  const { execFileSync } = await import('node:child_process')
  const audio =
    'data:audio/mpeg;base64,' +
    execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'anullsrc',
      '-t',
      '2',
      '-f',
      'mp3',
      'pipe:1',
    ]).toString('base64')
  const lines = Array.from(
    { length: 9 },
    (_, i) => 'Doc ' + i + ' | Ejemplo de taller para el equipo',
  )
  const result = await coach(lines, audio, randomUUID(), async (url) => {
    if (String(url).endsWith('/transcriptions'))
      return Response.json({
        text: 'Ejemplo de taller de ventas',
        usage: { type: 'duration', seconds: 4 },
      })
    const guide = {
      prompt: 'prueba',
      tone: 'claro',
      method: 'práctica',
      cta: '',
      boundaries: 'sin envíos',
      knowledge: Array.from({ length: 10 }, (_, n) => ({
        source: n + 1,
        topic: 'Clase',
        question: '¿Tema?',
        answer: 'Taller',
        evidence: '“Ejemplo de taller”',
      })),
    }
    return Response.json({
      status: 'completed',
      usage: { input_tokens: 478, output_tokens: 853 },
      output: [
        {
          type: 'message',
          content: [{ type: 'output_text', text: JSON.stringify(guide) }],
        },
      ],
    })
  })
  assert.equal((result.usage as { audio_seconds: number }).audio_seconds, 4)
  assert.ok(result.actual && Math.abs(result.actual - 0.004497) < 1e-9)
})
