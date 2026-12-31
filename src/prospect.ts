import { prepareMusic } from './gifts/music.ts'
import { reconcileBackup } from './prospect-backup.ts'
import { schedule, validateJob } from './gifts/runner.ts'
import { modelReady } from './gifts/coach.ts'
import Papa from 'papaparse'
import { z } from 'zod'
import { ApiError } from './store.ts'
export type ProspectCommand = (
  op: string,
  p: Record<string, unknown>,
) => Promise<unknown>
const aliases: Record<string, string> = {
  nombre: 'name',
  empresa: 'company',
  rubro: 'category',
  pais: 'country',
  oferta: 'offer',
  telefono: 'phone',
  fuente: 'source',
  canal: 'channel',
  observacion: 'observation',
  evidencia: 'evidence',
  verificado: 'verified',
  consentimiento: 'consent',
  no_contactar: 'do_not_contact',
  producto: 'product',
  correo: 'email',
  web: 'website',
  provincia: 'province',
  cargo: 'role',
  puntaje: 'score',
}
export function intake(csv: string) {
  const parsed = Papa.parse<Record<string, string>>(csv, {
    header: true,
    skipEmptyLines: 'greedy',
    transform: (v) => v.trim(),
    transformHeader: (v) => {
      const key = v
        .trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .replace(/\s+/g, '_')
      return Object.hasOwn(aliases, key) ? aliases[key]! : key
    },
  })
  if (parsed.errors.length || parsed.meta.renamedHeaders)
    throw new ApiError(
      422,
      'Revisá separadores, columnas repetidas y filas del CSV.',
    )
  return parsed.data.map((row) => ({
    ...row,
    ...(row.consent ? { consent: row.consent.toLowerCase() } : {}),
    // Preserve legacy batch fingerprints. Verification is enforced at the RPC boundary.
    phone: row.phone || row.whatsapp || '',
    source_id: row.source_id || row.id || '',
  }))
}
export async function prospect(
  command: ProspectCommand,
  body: unknown,
  generator?: typeof import('./gifts/discover.ts').discover,
) {
  const { op, ...p } = z
    .object({
      op: z.enum([
        'list',
        'summary',
        'metrics',
        'meetings',
        'meeting',
        'history',
        'verify',
        'preview',
        'commit',
        'withdraw',
        'batches',
        'draft',
        'approve',
        'revoke',
        'record',
        'pause',
        'interest',
        'block',
        'queue',
        'generate',
        'music',
        'start',

        'artifact',
        'ready',
        'publish',
        'unshare',
      ]),
    })
    .catchall(z.unknown())
    .parse(body)
  if (op === 'preview' || op === 'commit') {
    if (p.backup) {
      p.rows = reconcileBackup(p.backup)
      delete p.backup
    }
    if (typeof p.csv === 'string') p.rows = intake(p.csv)
    delete p.csv
    z.array(z.record(z.string(), z.unknown())).min(1).max(2000).parse(p.rows)
  }
  if (op === 'music') return command(op, await prepareMusic(p))
  if (op === 'generate') {
    if (!generator && !process.env.KOI_GIFT_HOSTS?.trim())
      throw new ApiError(
        409,
        'La búsqueda automática necesita habilitar los dominios de origen en el servidor.',
      )
    const request = z
      .strictObject({ id: z.uuid(), revision: z.number().int().positive() })
      .parse(p)
    const job = z
      .object({ revision: z.number() })
      .parse(await command('generate', request))
    schedule(command, request.id, job.revision, generator)
    return job
  }
  if (op === 'queue') Object.assign(p, validateJob(p))
  if (op === 'start') {
    schedule(
      command,
      z.uuid().parse(p.id),
      z.number().parse(p.revision),
      generator,
    )
    return { pending: true }
  }
  const result = await command(op, p)
  if (op === 'queue')
    schedule(
      command,
      z.uuid().parse(p.id),
      z.object({ revision: z.number() }).parse(result).revision,
    )
  if (op === 'list') {
    const { items } = z
      .object({
        items: z.array(
          z.object({
            id: z.uuid(),
            revision: z.number(),
            flow: z.object({
              job: z.string().optional(),
              started: z.string().optional(),
            }),
          }),
        ),
      })
      .parse(result)
    for (const item of items)
      if (
        item.flow.job === 'queued' ||
        (item.flow.job === 'processing' &&
          Date.parse(item.flow.started || '') < Date.now() - 180000)
      )
        schedule(command, item.id, item.revision, generator)
    return { ...(result as object), openai: modelReady() }
  }
  return result
}
