import assert from 'node:assert/strict'
import test from 'node:test'
import { parseQuickAdd } from '../src/tasks/quick-add.ts'

const now = new Date('2026-12-15T18:00:00.000Z') // martes 15:00 en Argentina

test('mañana 10hs becomes tomorrow at 10', () => {
  const parsed = parseQuickAdd('llamar a paola mañana 10hs', now)
  assert.equal(parsed.title, 'llamar a paola')
  assert.equal(parsed.dueAt, '2026-12-16T10:00:00-03:00')
  assert.equal(parsed.hasTime, true)
  assert.equal(parsed.priority, 4)
})

test('el lunes is the next monday, and a past hour on that same day waits a week', () => {
  assert.equal(parseQuickAdd('el lunes', now).dueAt, '2026-12-21T00:00:00-03:00')
  assert.equal(parseQuickAdd('reunion el lunes 10hs', now).dueAt, '2026-12-21T10:00:00-03:00')
  const mondayAfternoon = new Date('2026-12-21T18:00:00.000Z')
  assert.equal(parseQuickAdd('el lunes 10hs', mondayAfternoon).dueAt, '2026-12-28T10:00:00-03:00')
})

test('priority, project and labels leave the title', () => {
  const parsed = parseQuickAdd('p1 enviar contrato #cubiko @urgente', now)
  assert.equal(parsed.title, 'enviar contrato')
  assert.equal(parsed.priority, 1)
  assert.equal(parsed.project, 'cubiko')
  assert.deepEqual(parsed.labels, ['urgente'])
  assert.equal(parsed.dueAt, null)
})

test('recurrence phrases and a time without a date', () => {
  assert.equal(parseQuickAdd('revisar cada día', now).recurrence, 'daily')
  assert.equal(parseQuickAdd('revisar todos los lunes', now).recurrence, 'weekly:1')
  assert.equal(parseQuickAdd('pagar cada 2 días', now).recurrence, 'every:2:day')
  assert.equal(parseQuickAdd('llamar 10hs', now).dueAt, '2026-12-16T10:00:00-03:00')
  assert.equal(parseQuickAdd('llamar 18hs', now).dueAt, '2026-12-15T18:00:00-03:00')
})

test('numeric and written dates stay in the title only as the task', () => {
  assert.equal(parseQuickAdd('cerrar 15/12 18hs', now).dueAt, '2026-12-15T18:00:00-03:00')
  assert.equal(parseQuickAdd('fiesta 20 de diciembre', now).dueAt, '2026-12-20T00:00:00-03:00')
  assert.equal(parseQuickAdd('pasado mañana', now).dueAt, '2026-12-17T00:00:00-03:00')
})
