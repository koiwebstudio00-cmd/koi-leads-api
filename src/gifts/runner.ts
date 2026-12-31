import { discover } from './discover.ts'
import { z } from 'zod'
import type { ProspectCommand } from '../prospect.ts'
import { renderReel, reelSpec } from './reel.ts'
import { coach, modelReady, audioFile } from './coach.ts'
import { ApiError } from '../store.ts'

const specSchema = z.object({
  recipe: z.enum(['tour', 'coach']),
  inputs: z.array(z.string()).min(1).max(10),
  settings: reelSpec.optional(),
  audio: audioFile.optional(),
  paid: z.boolean().default(false),
  authorized: z.literal(true),
})
export function validateJob(data: Record<string, unknown>) {
  const spec = specSchema.parse(data)
  if (spec.recipe === 'coach') {
    if (spec.paid && !modelReady())
      throw new ApiError(409, 'OpenAI no está habilitado en el servidor.')
    if (
      spec.inputs.length + (spec.audio ? 1 : 0) !== 10 ||
      (spec.audio && !spec.paid)
    )
      throw new ApiError(422, 'Revisá las diez fuentes y el permiso de audio.')
  } else if (spec.paid || spec.audio)
    throw new ApiError(422, 'Los recorridos son locales.')
  return spec
}
const scheduled = new Set<string>()
let serial = Promise.resolve()
export function schedule(
  command: ProspectCommand,
  id: string,
  revision: number,
  generate = discover,
) {
  if (scheduled.has(id) || scheduled.size >= 30) return
  scheduled.add(id)
  serial = serial
    .then(async () => {
      const claimed = z
        .object({
          revision: z.number(),
          lease: z.uuid().optional(),
          spec: z.unknown(),
        })
        .parse(await command('start', { id, revision }))
      if (!claimed.lease) return
      let result: object
      try {
        if (
          claimed.spec &&
          typeof claimed.spec === 'object' &&
          'discovery' in claimed.spec
        ) {
          result = await generate(claimed.spec)
        } else {
          const spec = validateJob(
            z.record(z.string(), z.unknown()).parse(claimed.spec),
          )
          if (spec.recipe === 'tour') {
            const video = await renderReel(spec.inputs, spec.settings || {})
            result = {
              artifact: {
                recipe: 'tour',
                video: 'data:video/mp4;base64,' + video.toString('base64'),
              },
              actual: 0,
            }
          } else
            result = await coach(
              spec.inputs,
              spec.audio,
              spec.paid ? process.env.OPENAI_API_KEY : undefined,
            )
        }
      } catch (error) {
        const problem = error instanceof Error ? error.message : ''
        result = {
          error:
            problem === 'source_host'
              ? 'La web o su galería no está habilitada en la fábrica. Revisá el dominio autorizado.'
              : problem === 'source_code'
                ? 'Falta un código de propiedad inequívoco en la observación o la ficha oficial.'
                : problem === 'source_photos'
                  ? 'No encontramos tres fotos distintas vinculadas al código. Revisá la galería o usá la carga manual.'
                  : problem === 'source_facts'
                    ? 'Falta contenido suficiente en esta página. Revisá la web o usá fuentes manuales.'
                    : problem === 'citation'
                      ? 'Las citas no coinciden con el material. Revisá las fuentes.'
                      : problem === 'ten_sources' || problem === 'source'
                        ? 'Usá diez referencias diferentes con texto autorizado.'
                        : problem === 'duration'
                          ? 'El audio debe durar de 1 a 180 segundos.'
                          : problem === 'input_limit'
                            ? 'Acortá las transcripciones a 30 KB en total.'
                            : 'No se pudo terminar. Revisá archivos y estado del proveedor antes de reintentar.',
        }
      }
      // A failed write may already be committed. Never repeat a paid request on ambiguous completion.
      await command('finish', {
        id,
        revision: claimed.revision,
        lease: claimed.lease,
        ...result,
      })
    })
    .catch(() => console.warn('gift_job_interrupted'))
    .finally(() => scheduled.delete(id))
  return serial
}
