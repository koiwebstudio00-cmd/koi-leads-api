export type AgendaKind = 'task' | 'followup' | 'delivery' | 'meeting' | 'payment' | 'reply'
export type AgendaItem = {
  kind: AgendaKind
  title: string
  when?: string | null
  overdue?: boolean
  detail?: string | null
}

const heads: Record<AgendaKind, string> = {
  task: 'tareas', followup: 'seguimientos', delivery: 'entregas', meeting: 'reuniones', payment: 'cobros', reply: 'esperan respuesta',
}

// Short, casual, rioplatense, mostly lowercase. Never uses opening ¿ or ¡.
export function buildAgendaMessage(slot: 'morning' | 'evening', items: AgendaItem[]) {
  const clean = items.map(item => ({
    ...item,
    title: soften(item.title),
    when: item.when ? soften(item.when) : null,
    detail: item.detail ? soften(item.detail) : null,
  })).filter(item => item.title)
  const replies = clean.filter(item => item.kind === 'reply')
  const rest = clean.filter(item => item.kind !== 'reply')
  const lines: string[] = []
  if (slot === 'morning') {
    lines.push(rest.length || replies.length ? 'agenda de hoy' : 'agenda de hoy')
    lines.push('')
    if (!rest.length && !replies.length) lines.push('nada pendiente. lindo dia para avanzar lo que venga')
    else {
      pushGroup(lines, 'vencido', rest.filter(item => item.overdue && item.kind !== 'payment'))
      pushGroup(lines, 'hoy', rest.filter(item => !item.overdue && item.kind !== 'payment'))
      pushGroup(lines, 'cobros y pagos', rest.filter(item => item.kind === 'payment'))
      pushReplies(lines, replies)
    }
  } else {
    const pending = rest.filter(item => item.kind !== 'meeting' || item.overdue)
    lines.push(pending.length || replies.length ? 'sigue pendiente' : 'dia cerrado')
    lines.push('')
    if (!pending.length && !replies.length) lines.push('no queda nada pendiente')
    else {
      for (const item of pending.slice(0, 12)) lines.push(bullet(item))
      if (pending.length > 12) lines.push(`- y ${pending.length - 12} mas`)
      pushReplies(lines, replies)
      lines.push('', 'si no es para hoy, lo ves manana')
    }
  }
  const whatsapp = lines.join('\n').replace(/[¿¡]/g, '').trim()
  const pushTitle = slot === 'morning' ? 'agenda de hoy' : 'sigue pendiente'
  const pushBody = whatsapp.split('\n').filter(Boolean).slice(1, 4).join(' · ').slice(0, 160) || whatsapp.slice(0, 160)
  return { whatsapp, pushTitle, pushBody }
}

function pushGroup(lines: string[], title: string, items: AgendaItem[]) {
  if (!items.length) return
  if (lines.at(-1) !== '') lines.push('')
  lines.push(title)
  for (const item of items.slice(0, 8)) lines.push(bullet(item))
  if (items.length > 8) lines.push(`- y ${items.length - 8} mas`)
}
function pushReplies(lines: string[], replies: AgendaItem[]) {
  if (!replies.length) return
  if (lines.at(-1) !== '') lines.push('')
  lines.push(heads.reply)
  for (const item of replies.slice(0, 5)) lines.push(`- ${item.title}`)
  if (replies.length > 5) lines.push(`- y ${replies.length - 5} chats mas`)
}
function bullet(item: AgendaItem) {
  const when = item.when ? ` ${item.when}` : ''
  const detail = item.detail ? ` (${item.detail})` : ''
  const late = item.overdue ? ' · vencido' : ''
  return `- ${item.title}${when}${detail}${late}`
}
function soften(value: string) {
  return value.replace(/[¿¡]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
}

const kinds = new Set<AgendaKind>(['task', 'followup', 'delivery', 'meeting', 'payment', 'reply'])

export function agendaItemsFromSnapshot(value: unknown): AgendaItem[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const row = item as Record<string, unknown>
    if (typeof row.kind !== 'string' || !kinds.has(row.kind as AgendaKind) || typeof row.title !== 'string') return []
    const due = typeof row.dueAt === 'string' ? row.dueAt : null
    const when = row.hasTime === true && due
      ? new Date(due).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'America/Argentina/Buenos_Aires' })
      : null
    return [{ kind: row.kind as AgendaKind, title: row.title, when, overdue: row.overdue === true, detail: typeof row.detail === 'string' ? row.detail : null }]
  })
}
