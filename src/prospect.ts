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
    phone: row.phone || row.whatsapp || '',
    source_id: row.source_id || row.id || '',
  }))
}
export async function prospect(command: ProspectCommand, body: unknown) {
  const { op, ...p } = z
    .object({
      op: z.enum([
        'list',
        'summary',
        'verify',
        'preview',
        'commit',
        'draft',
        'approve',
        'revoke',
        'record',
        'pause',
        'interest',
        'block',
        'queue',
        'start',
        'finish',
        'artifact',
        'ready',
        'publish',
        'unshare',
      ]),
    })
    .catchall(z.unknown())
    .parse(body)
  if (op === 'preview' || op === 'commit') {
    if (typeof p.csv === 'string') p.rows = intake(p.csv)
    delete p.csv
    z.array(z.record(z.string(), z.unknown())).min(1).max(2000).parse(p.rows)
  }
  const result = await command(op, p)
  // Persist the queue first. A stopped process can resume from either state via the same revision gate.
  if (op === 'queue' || op === 'start') {
    const run = async () => {
      let state = z.object({ revision: z.number() }).parse(result)
      if (op === 'queue')
        state = z
          .object({ revision: z.number() })
          .parse(await command('start', { id: p.id, revision: state.revision }))
      await command('finish', { id: p.id, revision: state.revision })
    }
    setImmediate(
      () => void run().catch(() => console.warn('prospect_job_pending')),
    )
  }
  return result
}
