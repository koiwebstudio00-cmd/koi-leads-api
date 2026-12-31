import { z } from 'zod'

const id = z.uuid()
const request = { request_id: id }
const lease = { ...request, id, epoch: z.int().min(1).max(3) }
const sources = z
  .array(z.enum(['radar', 'public_web', 'official_registry']))
  .min(1)
  .max(3)
  .refine(
    (items) => items.includes('radar') && new Set(items).size === items.length,
  )
const payload = {
  niche: z
    .string()
    .regex(/^[a-z]{2,40}(-[a-z]{2,40}){0,3}$/)
    .max(80),
  offer: z.enum(['A', 'B']),
  country: z.string().regex(/^[A-Z]{2}$/),
  allowed_sources: sources,
  budget: z.literal(0),
  send: z.literal(false),
}
const kind = z.enum([
  'research_prospects',
  'enrich_prospect',
  'draft_prospect',
  'review_prospect',
  'report_daily',
])
const ref = z.strictObject({
  prospect_id: id,
  revision: z.int().positive().max(2147483647),
  evidence: z.enum(['source', 'observation', 'draft']),
})

export const jobTools = {
  'jobs.enqueue': [
    'Crear una rutina sin gastos ni envíos. Usar un nicho en minúsculas con guiones.',
    {
      ...request,
      payload: z.union([
        z.strictObject({
          ...payload,
          kind: kind.extract(['research_prospects', 'report_daily']),
          count: z.int().min(1).max(20),
        }),
        z.strictObject({
          ...payload,
          kind: kind.exclude(['research_prospects', 'report_daily']),
          count: z.literal(1),
          prospect_id: id,
        }),
      ]),
    },
  ],
  'jobs.list': [
    'Consultar trabajos privados del equipo',
    {
      status: z
        .enum([
          'queued',
          'leased',
          'completed',
          'failed',
          'needs_human_review',
          'cancelled',
        ])
        .optional(),
      offset: z.int().min(0).max(1000000).optional(),
    },
  ],
  'jobs.claim': [
    'Reservar por 30 minutos. Para una ficha se requiere también claim de Radar.',
    {
      ...request,
      kind: kind.optional(),
      niche: payload.niche.optional(),
      country: payload.country.optional(),
      offer: payload.offer.optional(),
      id: id.optional(),
    },
  ],
  'jobs.renew': [
    'Extender una reserva vigente por 30 minutos, hasta dos veces por intento',
    lease,
  ],
  'jobs.release': [
    'Devolver el trabajo con espera antes del próximo intento',
    lease,
  ],
  'jobs.complete': [
    'Cerrar con referencias verificables de Radar, sin texto libre',
    {
      ...lease,
      refs: z.array(ref).min(1).max(20),
    },
  ],
  'jobs.fail': [
    'Registrar un fallo sin datos personales',
    {
      ...lease,
      reason: z.enum([
        'unavailable',
        'invalid_source',
        'blocked',
        'timeout',
        'needs_human_review',
      ]),
    },
  ],
} as const
