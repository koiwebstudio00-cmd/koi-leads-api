import { z } from 'zod'
import { ApiError } from './store.ts'
const identifier = z
  .union([z.string().trim().min(1), z.number().int()])
  .transform(String)
const link = z.object({ lead_id: identifier }).catchall(z.unknown())
const bundle = z
  .object({
    leads: z
      .array(z.object({ id: identifier }).catchall(z.unknown()))
      .min(1)
      .max(2000),
    identifiers: z.array(link.extend({ key: z.string() })).default([]),
    lead_links: z.array(link).default([]),
    lead_offers: z.array(link).default([]),
    contact_attempts: z.array(link).default([]),
    evidence: z.array(link).default([]),
    activities: z.array(link).default([]),
    tasks: z.array(link).default([]),
  })
  .strict()
export function reconcileBackup(raw: unknown) {
  const data = bundle.parse(raw)
  const rows = new Map<string, Record<string, unknown>>()
  for (const original of data.leads) {
    if (rows.has(original.id))
      throw new ApiError(
        422,
        'Hay IDs de origen repetidos. Revisá el respaldo.',
      )
    const row: Record<string, unknown> = {
      ...original,
      source: 'KOI Prospect',
      source_id: original.id,
      origin_source: original.source,
      origin_source_id: original.source_id,
      phone: original.phone || original.whatsapp,
      verified: false,
      personal: false,
    }
    for (const field of [
      'raw',
      'owner_id',
      'analysis_lock',
      'analysis_lease',
      'evidence',
    ])
      delete row[field]
    rows.set(original.id, row)
  }
  for (const key of [
    'identifiers',
    'lead_links',
    'lead_offers',
    'contact_attempts',
    'evidence',
    'activities',
    'tasks',
  ] as const) {
    for (const record of data[key]) {
      const row = rows.get(record.lead_id)
      if (!row)
        throw new ApiError(
          422,
          'Hay registros relacionados sin candidato. Revisá los identificadores.',
        )
      const group = key === 'evidence' ? 'origin_evidence' : key
      const safe = { ...record } as Record<string, unknown>
      for (const field of [
        'user_id',
        'owner_id',
        'request_key',
        'request_payload',
        'next_task_id',
      ])
        delete safe[field]
      const entries = (row[group] ??= []) as unknown[]
      if (!Array.isArray(entries))
        throw new ApiError(422, 'La estructura del respaldo no coincide.')
      entries.push(key === 'identifiers' ? safe.key : safe)
      if (
        key === 'contact_attempts' &&
        [
          'denied',
          'opt_out',
          'opt-out',
          'blocked',
          'do_not_contact',
          'unsubscribe',
        ].includes(String(safe.outcome).toLowerCase())
      )
        row.do_not_contact = true
    }
  }
  return [...rows.values()]
}
