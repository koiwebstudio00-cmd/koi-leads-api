import assert from 'node:assert/strict'
import test from 'node:test'
import { iso } from '../src/tasks/quick-add.ts'
import { nextOccurrence } from '../src/tasks/recurrence.ts'

const zone = 'America/Argentina/Buenos_Aires'
const due = new Date('2026-12-15T13:00:00.000Z') // 10:00 ART
const done = new Date('2026-12-15T18:30:00.000Z') // 15:30 ART

test('daily, weekly and every-n keep the original hour', () => {
  assert.equal(iso(nextOccurrence(due, 'daily', done, zone, true), zone), '2026-12-16T10:00:00-03:00')
  assert.equal(iso(nextOccurrence(due, 'weekly', done, zone, true), zone), '2026-12-22T10:00:00-03:00')
  assert.equal(iso(nextOccurrence(due, 'every:2:day', done, zone, true), zone), '2026-12-17T10:00:00-03:00')
})

test('weekday and month rules move forward and clamp short months', () => {
  assert.equal(iso(nextOccurrence(due, 'weekly:1', done, zone, true), zone), '2026-12-21T10:00:00-03:00')
  const january = new Date('2026-01-31T13:00:00.000Z')
  const completed = new Date('2026-01-31T18:00:00.000Z')
  assert.equal(iso(nextOccurrence(january, 'monthly', completed, zone, true), zone), '2026-02-28T10:00:00-03:00')
})

test('a date-only task lands at the start of the next local day', () => {
  assert.equal(iso(nextOccurrence(due, 'daily', done, zone, false), zone), '2026-12-16T00:00:00-03:00')
})
