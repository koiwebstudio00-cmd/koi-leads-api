import { addDays, nextWeekday, wall, zoned } from './quick-add.ts'

const rulePattern = /^(?:daily|weekly|monthly|weekly:[0-6]|every:[1-9]\d?:day)$/

export function isRecurrence(value: string) {
  return rulePattern.test(value)
}

// Next open occurrence strictly after the moment the task was checked.
export function nextOccurrence(dueAt: Date, rule: string, completedAt: Date, timeZone: string, hasTime: boolean) {
  if (!isRecurrence(rule)) throw new Error('invalid recurrence')
  const base = wall(completedAt, timeZone)
  const due = wall(dueAt, timeZone)
  const hh = hasTime ? due.hh : 0
  const mm = hasTime ? due.mm : 0
  let cursor = { ...base, hh, mm }
  for (let step = 0; step < 400; step++) {
    if (rule === 'daily') cursor = { ...addDays(base, step + 1), hh, mm }
    else if (rule === 'weekly') cursor = { ...addDays(base, (step + 1) * 7), hh, mm }
    else if (rule === 'monthly') cursor = monthStep(due, base, step + 1, hh, mm)
    else if (rule.startsWith('weekly:')) cursor = { ...nextWeekday(addDays(base, step * 7), Number(rule.slice(7)), false), hh, mm }
    else cursor = { ...addDays(base, Number(rule.split(':')[1]) * (step + 1)), hh, mm }
    const instant = zoned(timeZone, cursor.y, cursor.m, cursor.d, cursor.hh, cursor.mm)
    if (instant.getTime() > completedAt.getTime()) return instant
  }
  throw new Error('invalid recurrence')
}

function monthStep(due: { y: number; m: number; d: number }, base: { y: number; m: number }, steps: number, hh: number, mm: number) {
  const index = base.y * 12 + (base.m - 1) + steps
  const y = Math.floor(index / 12)
  const m = index % 12 + 1
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return { y, m, d: Math.min(due.d, last), hh, mm }
}
