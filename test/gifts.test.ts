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
  guide.knowledge[0]!.evidence = 'sin fuente válida'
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
  assert.equal(calls, 2)
})
