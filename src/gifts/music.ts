import { execFile } from 'node:child_process'
import { z } from 'zod'
import { ApiError } from '../store.ts'

const version = z.uuid().nullable()
const update = z.discriminatedUnion('remove', [
  z.strictObject({ remove: z.literal(true), version: z.uuid() }),
  z.strictObject({
    remove: z.literal(false),
    version,
    name: z.string().trim().min(1).max(100),
    authorized: z.literal(true),
    audio: z
      .string()
      .max(10700000)
      .regex(/^data:audio\/mpeg;base64,[A-Za-z0-9+/]+=*$/),
  }),
])

export async function prepareMusic(raw: unknown) {
  const data = update.parse(raw)
  if (data.remove) return data
  const { audio, ...meta } = data
  const bytes = Buffer.from(audio.slice(audio.indexOf(',') + 1), 'base64')
  if (bytes.length > 8000000) throw new ApiError(422, 'El MP3 supera los 8 MB.')
  const clip = await new Promise<Buffer>((resolve, reject) => {
    const fail = () =>
      reject(new ApiError(422, 'No se pudo leer el MP3. Revisá la pista.'))
    const proc = execFile(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'mp3',
        '-i',
        'pipe:0',
        '-map',
        '0:a:0',
        '-map_metadata',
        '-1',
        '-t',
        '16',
        '-ar',
        '44100',
        '-ac',
        '2',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '160k',
        '-f',
        'mp3',
        'pipe:1',
      ],
      {
        timeout: 15000,
        maxBuffer: 440000,
        encoding: 'buffer',
        env: { PATH: process.env.PATH },
      },
      (err, out) => (err || out.length < 20000 ? fail() : resolve(out)),
    )
    proc.stdin
      ?.on('error', (e) => {
        if ((e as NodeJS.ErrnoException).code !== 'EPIPE') fail()
      })
      .end(bytes)
  })
  return { ...meta, clip: 'data:audio/mpeg;base64,' + clip.toString('base64') }
}
