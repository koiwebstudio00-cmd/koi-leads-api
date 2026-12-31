import { renderReel } from '../src/gifts/reel.ts'
import { readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
const [output, ...paths] = process.argv.slice(2)
if (!output || !paths.length)
  throw Error('Indicar salida .mp4 y fotos JPEG propias de prueba')
const photos = await Promise.all(
  paths.map(
    async (p) =>
      'data:image/jpeg;base64,' + (await readFile(p)).toString('base64'),
  ),
)
for (let i = 0; i < 10; i++) {
  const duration = 12
  const at = performance.now()
  const bytes = await renderReel(photos, {
    duration,
    title: 'Luz natural',
    brand: 'FORMA  /  DEMO',
    operation: 'EN VENTA',
    location: 'Palermo · Buenos Aires',
    bedrooms: '2',
    area: '78',
    cta: 'Coordiná tu visita',
    contact: 'hola@example.test',
  })
  const ms = Math.round(performance.now() - at)
  await writeFile(output, bytes)
  const info = JSON.parse(
    execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_streams', '-of', 'json', output],
      { encoding: 'utf8' },
    ),
  )
  const [video] = info.streams
  assert.equal(info.streams.length, 1)
  assert.equal(video.codec_name, 'h264')
  assert.equal(video.width, 720)
  assert.equal(video.height, 1280)
  assert.equal(+video.nb_frames, 25 * duration)
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-xerror',
    '-i',
    output,
    '-f',
    'null',
    '-',
  ])
  console.log({ n: i + 1, ms, bytes: bytes.length })
}
