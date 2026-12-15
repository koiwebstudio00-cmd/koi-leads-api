// Natural-language quick add in rioplatense Spanish.
// "llamar a paola mañana 10hs" → title + due tomorrow at 10:00 in Argentina.

export const taskTimeZone = 'America/Argentina/Buenos_Aires'

export type QuickAdd = {
  title: string
  priority: 1 | 2 | 3 | 4
  project: string | null
  labels: string[]
  recurrence: string | null
  dueAt: string | null
  hasTime: boolean
}

type Wall = { y: number; m: number; d: number; hh: number; mm: number }

const months: Record<string, number> = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6,
  julio: 7, agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
}
const weekdays: Record<string, number> = {
  domingo: 0, domingos: 0, lunes: 1, martes: 2, miercoles: 3, jueves: 4, viernes: 5, sabado: 6, sabados: 6,
}

export function parseQuickAdd(input: string, now = new Date(), timeZone = taskTimeZone): QuickAdd {
  let text = input.replace(/\s+/g, ' ').trim()
  let priority: QuickAdd['priority'] = 4
  const priorityMatch = /(?:^|\s)p([1-4])(?=\s|$)/i.exec(text)
  if (priorityMatch) {
    priority = Number(priorityMatch[1]) as QuickAdd['priority']
    text = cut(text, priorityMatch)
  }
  let project: string | null = null
  const projectMatch = /(?:^|\s)#([\p{L}\p{N}_-]{1,40})/u.exec(text)
  if (projectMatch?.[1]) {
    project = projectMatch[1]
    text = cut(text, projectMatch)
  }
  const labels: string[] = []
  for (;;) {
    const label = /(?:^|\s)@([\p{L}\p{N}_-]{1,40})/u.exec(text)
    if (!label?.[1]) break
    labels.push(label[1])
    text = cut(text, label)
  }

  let recurrence: string | null = null
  const everyDays = /(?:^|\s)cada\s+(\d{1,2})\s+d[ií]as?(?=\s|$)/i.exec(text)
  if (everyDays?.[1] && Number(everyDays[1]) >= 1) {
    recurrence = `every:${Number(everyDays[1])}:day`
    text = cut(text, everyDays)
  }
  const weeklyNamed = /(?:^|\s)todos\s+los\s+(domingos|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bados)(?=\s|$)/i.exec(text)
  if (!recurrence && weeklyNamed?.[1]) {
    recurrence = `weekly:${weekdays[fold(weeklyNamed[1])] ?? 1}`
    text = cut(text, weeklyNamed)
  }
  const daily = /(?:^|\s)(?:todos\s+los\s+d[ií]as|cada\s+d[ií]a|diariamente)(?=\s|$)/i.exec(text)
  if (!recurrence && daily) {
    recurrence = 'daily'
    text = cut(text, daily)
  }
  const weekly = /(?:^|\s)(?:cada\s+semana|semanalmente)(?=\s|$)/i.exec(text)
  if (!recurrence && weekly) {
    recurrence = 'weekly'
    text = cut(text, weekly)
  }
  const monthly = /(?:^|\s)(?:cada\s+mes|todos\s+los\s+meses|mensualmente)(?=\s|$)/i.exec(text)
  if (!recurrence && monthly) {
    recurrence = 'monthly'
    text = cut(text, monthly)
  }

  const today = wall(now, timeZone)
  let due: Wall | null = null
  let hasTime = false
  const explicit = /(?:^|\s)(?:hoy|ma[nñ]ana|pasado\s+ma[nñ]ana|el\s+(?:d[ií]a\s+)?(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)|(?:el\s+)?(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?|(?:el\s+)?(\d{1,2})\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)(?:\s+de\s+(\d{4}))?)(?=\s|$)/i.exec(text)
  if (explicit) {
    due = dateFrom(explicit, today)
    text = cut(text, explicit)
  }
  const clock = /(?:^|\s)(?:a\s+las\s+)?(\d{1,2})(?::(\d{2}))?\s*h(?:s)?(?=\s|$)|(?:^|\s)a\s+las\s+(\d{1,2})(?::(\d{2}))?(?=\s|$)|(?:^|\s)(\d{1,2}):(\d{2})(?=\s|$)/i.exec(text)
  if (clock) {
    const hour = Number(clock[1] ?? clock[3] ?? clock[5])
    const minute = Number(clock[2] ?? clock[4] ?? clock[6] ?? 0)
    if (hour <= 23 && minute <= 59) {
      hasTime = true
      due = { ...(due ?? today), hh: hour, mm: minute }
      text = cut(text, clock)
      if (!explicit && timePassed(today, hour, minute)) due = { ...addDays(today, 1), hh: hour, mm: minute }
    }
  }
  if (!due && recurrence?.startsWith('weekly:')) {
    const target = Number(recurrence.slice(7))
    due = { ...nextWeekday(today, target, true), hh: 0, mm: 0 }
  } else if (due && !hasTime) {
    due = { ...due, hh: 0, mm: 0 }
  }
  if (due && explicit && hasTime && sameDay(due, today) && timePassed(today, due.hh, due.mm) && /lunes|martes|miercoles|jueves|viernes|sabado|domingo/.test(fold(explicit[0]))) {
    due = addDays(due, 7)
  }

  const title = text.replace(/^[\s,.;:-]+|[\s,.;:-]+$/g, '').replace(/\s+/g, ' ').trim()
  return {
    title,
    priority,
    project,
    labels,
    recurrence,
    dueAt: due ? iso(zoned(timeZone, due.y, due.m, due.d, due.hh, due.mm), timeZone) : null,
    hasTime,
  }
}

function dateFrom(match: RegExpMatchArray, today: Wall): Wall {
  const token = fold(match[0])
  if (token.includes('pasado')) return { ...addDays(today, 2), hh: 0, mm: 0 }
  if (token.includes('manana')) return { ...addDays(today, 1), hh: 0, mm: 0 }
  if (token.includes('hoy')) return { ...today, hh: 0, mm: 0 }
  const named = /(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo)/.exec(token)
  const weekday = named?.[0] ? weekdays[named[0]] : undefined
  if (weekday !== undefined) return { ...nextWeekday(today, weekday, true), hh: 0, mm: 0 }
  if (match[1] && match[2]) {
    const year = match[3] ? Number(match[3].length === 2 ? `20${match[3]}` : match[3]) : today.y
    return { y: year, m: Number(match[2]), d: Number(match[1]), hh: 0, mm: 0 }
  }
  const month = months[fold(match[5] ?? '')]
  return { y: match[6] ? Number(match[6]) : today.y, m: month ?? today.m, d: Number(match[4]), hh: 0, mm: 0 }
}

function cut(source: string, match: RegExpMatchArray) {
  const index = match.index ?? 0
  return `${source.slice(0, index)} ${source.slice(index + match[0].length)}`.replace(/\s+/g, ' ').trim()
}
function fold(value: string) {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
}
function timePassed(today: Wall, hour: number, minute: number) {
  return hour < today.hh || (hour === today.hh && minute <= today.mm)
}
function sameDay(a: Wall, b: Wall) {
  return a.y === b.y && a.m === b.m && a.d === b.d
}

export function wall(date: Date, timeZone: string): Wall {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(date)
  const pick = (type: string) => Number(parts.find(part => part.type === type)?.value)
  return { y: pick('year'), m: pick('month'), d: pick('day'), hh: pick('hour'), mm: pick('minute') }
}
export function addDays(value: Wall, days: number): Wall {
  const utc = new Date(Date.UTC(value.y, value.m - 1, value.d + days))
  return { y: utc.getUTCFullYear(), m: utc.getUTCMonth() + 1, d: utc.getUTCDate(), hh: value.hh, mm: value.mm }
}
export function nextWeekday(from: Wall, target: number, allowToday: boolean): Wall {
  const current = new Date(Date.UTC(from.y, from.m - 1, from.d)).getUTCDay()
  let delta = (target - current + 7) % 7
  if (delta === 0 && !allowToday) delta = 7
  return addDays(from, delta)
}
export function offsetMinutes(timeZone: string, date: Date) {
  const value = wall(date, timeZone)
  return Math.round((Date.UTC(value.y, value.m - 1, value.d, value.hh, value.mm) - date.getTime()) / 60000)
}
export function zoned(timeZone: string, y: number, m: number, d: number, hh: number, mm: number) {
  const guess = new Date(Date.UTC(y, m - 1, d, hh, mm))
  const first = offsetMinutes(timeZone, guess)
  const result = new Date(guess.getTime() - first * 60000)
  const second = offsetMinutes(timeZone, result)
  return second === first ? result : new Date(guess.getTime() - second * 60000)
}
export function iso(date: Date, timeZone: string) {
  const value = wall(date, timeZone)
  const offset = offsetMinutes(timeZone, date)
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${value.y}-${pad(value.m)}-${pad(value.d)}T${pad(value.hh)}:${pad(value.mm)}:00${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}
