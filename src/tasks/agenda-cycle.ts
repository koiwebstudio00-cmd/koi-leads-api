import type { AgendaItem } from './agenda.ts'
import { buildAgendaMessage } from './agenda.ts'

export type AgendaClaim = {
  workspaceId: string
  day: string
  slot: 'morning' | 'evening'
  phone: string
}
const phonePattern = /^[1-9][0-9]{9,14}$/
const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/
const zonePattern = /^America\/Argentina\/[A-Za-z_]+$/

export function agendaEnabled(env: NodeJS.ProcessEnv) {
  return env.KOI_DAILY_AGENDA_ENABLED === 'true'
}

// The only number that may receive the agenda. A mismatch is a misconfiguration, not a fallback.
export function resolveOwnerPhone(envPhone: string | undefined, settingsPhone: string) {
  const fromEnv = envPhone?.trim() ?? ''
  if (fromEnv && settingsPhone && fromEnv !== settingsPhone) throw new Error('agenda_phone_conflict')
  const phone = fromEnv || settingsPhone
  if (!phonePattern.test(phone)) throw new Error('agenda_phone_invalid')
  return phone
}

export function agendaOverrides(env: NodeJS.ProcessEnv) {
  const morning = env.KOI_AGENDA_MORNING?.trim()
  const evening = env.KOI_AGENDA_EVENING?.trim()
  const timezone = env.KOI_AGENDA_TIMEZONE?.trim()
  return {
    ...(morning && timePattern.test(morning) ? { morning } : {}),
    ...(evening && timePattern.test(evening) ? { evening } : {}),
    ...(timezone && zonePattern.test(timezone) ? { timezone } : {}),
  }
}

export async function runAgendaCycle(options: {
  env: NodeJS.ProcessEnv
  claim: () => Promise<AgendaClaim[]>
  snapshot: (workspaceId: string) => Promise<AgendaItem[]>
  mark: (claim: AgendaClaim, status: 'sent' | 'failed') => Promise<void>
  push: (claim: AgendaClaim, title: string, body: string) => Promise<void>
  send: (phone: string, text: string) => Promise<{ outcome: string }>
}) {
  if (!agendaEnabled(options.env)) return { sent: 0, skipped: 'disabled' as const }
  const claims = await options.claim()
  let sent = 0
  for (const claim of claims) {
    let phone = ''
    try {
      phone = resolveOwnerPhone(options.env.KOI_OWNER_WHATSAPP, claim.phone)
      if (phone !== claim.phone && options.env.KOI_OWNER_WHATSAPP?.trim()) throw new Error('agenda_phone_conflict')
      const message = buildAgendaMessage(claim.slot, await options.snapshot(claim.workspaceId))
      const outcome = await options.send(phone, message.whatsapp)
      if (outcome.outcome !== 'accepted') {
        await options.mark(claim, 'failed')
        continue
      }
      await options.push(claim, message.pushTitle, message.pushBody)
      await options.mark(claim, 'sent')
      sent++
    } catch {
      if (phone) await options.mark(claim, 'failed').catch(() => {})
    }
  }
  return { sent, skipped: 'ran' as const }
}
