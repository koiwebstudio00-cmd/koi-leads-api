import assert from 'node:assert/strict'
import test from 'node:test'
import { buildAgendaMessage } from '../src/tasks/agenda.ts'
import { resolveOwnerPhone, runAgendaCycle } from '../src/tasks/agenda-cycle.ts'

const items = [
  { kind: 'followup' as const, title: 'Llamar a Paola', overdue: true },
  { kind: 'meeting' as const, title: 'Cubiko', when: '10:30' },
  { kind: 'payment' as const, title: 'Factura estudio', detail: '150000 ARS', overdue: true },
  { kind: 'reply' as const, title: 'Paola Llover' },
]

test('morning agenda is short, lowercase and never opens with inverted marks', () => {
  const message = buildAgendaMessage('morning', items)
  assert.match(message.whatsapp, /^agenda de hoy/)
  assert.match(message.whatsapp, /vencido\n- llamar a paola · vencido/)
  assert.match(message.whatsapp, /hoy\n- cubiko 10:30/)
  assert.match(message.whatsapp, /cobros y pagos\n- factura estudio \(150000 ars\) · vencido/)
  assert.match(message.whatsapp, /esperan respuesta\n- paola llover/)
  assert.equal(message.whatsapp.includes('¿') || message.whatsapp.includes('¡'), false)
  assert.equal(message.pushTitle, 'agenda de hoy')
})

test('evening agenda says what is still open and stays quiet when nothing is', () => {
  const pending = buildAgendaMessage('evening', items)
  assert.match(pending.whatsapp, /^sigue pendiente/)
  assert.match(pending.whatsapp, /lo ves manana/)
  assert.equal(pending.whatsapp.includes('¿'), false)
  const clear = buildAgendaMessage('evening', [])
  assert.match(clear.whatsapp, /^dia cerrado/)
  assert.match(clear.whatsapp, /no queda nada pendiente/)
})

test('the agenda stays off unless the flag, the setting and one owner number agree', async () => {
  const calls: string[] = []
  const send = async (phone: string) => { calls.push(phone); return { outcome: 'accepted' } }
  const idle = await runAgendaCycle({ env: {}, claim: async () => [], snapshot: async () => [], mark: async () => {}, push: async () => {}, send })
  assert.equal(idle.skipped, 'disabled')
  assert.deepEqual(calls, [])
  assert.throws(() => resolveOwnerPhone('5493810000000', '5493811111111'), /agenda_phone_conflict/)
  assert.equal(resolveOwnerPhone(undefined, '5493815551234'), '5493815551234')

  const claim = { workspaceId: 'w', day: '2026-12-15', slot: 'morning' as const, phone: '5493815551234' }
  let pushed = ''
  const marks: Array<'sent' | 'failed'> = []
  const ran = await runAgendaCycle({
    env: { KOI_DAILY_AGENDA_ENABLED: 'true' },
    claim: async () => [claim],
    snapshot: async () => items,
    mark: async (_claim, status) => { marks.push(status) },
    push: async (_claim, title) => { pushed = title },
    send,
  })
  assert.equal(ran.sent, 1)
  assert.deepEqual(calls, ['5493815551234'])
  assert.deepEqual(marks, ['sent'])
  assert.equal(pushed, 'agenda de hoy')
})

test('a failed send is not marked as delivered and never tries another number', async () => {
  const phones: string[] = []
  const marks: string[] = []
  await runAgendaCycle({
    env: { KOI_DAILY_AGENDA_ENABLED: 'true', KOI_OWNER_WHATSAPP: '5493815551234' },
    claim: async () => [{ workspaceId: 'w', day: '2026-12-15', slot: 'evening', phone: '5493815551234' }],
    snapshot: async () => [],
    mark: async (_claim, status) => { marks.push(status) },
    push: async () => { throw new Error('should not push') },
    send: async phone => { phones.push(phone); return { outcome: 'failed' } },
  })
  assert.deepEqual(phones, ['5493815551234'])
  assert.deepEqual(marks, ['failed'])
})
