import { execFile } from 'node:child_process'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
const exec = promisify(execFile)
const line = (limit: number) =>
  z
    .string()
    .trim()
    .max(limit)
    .regex(/^[^{}\\\r\n]*$/)
    .default('')
const image = z
  .string()
  .max(3200000)
  .regex(/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/]+=*$/)
export const reelSpec = z
  .object({
    duration: z.number().int().min(10).max(15).default(12),
    title: line(52),
    operation: line(18),
    location: line(34),
    bedrooms: line(3),
    area: line(9),
    price: line(18),
    brand: line(26),
    cta: line(32),
    contact: line(32),
    logo: image.optional(),
    music: z
      .string()
      .max(3000000)
      .regex(/^data:audio\/mpeg;base64,[A-Za-z0-9+/]+=*$/)
      .optional(),
    musicAuthorized: z.boolean().default(false),
  })
  .strict()
  .refine(
    (s) => !s.music || s.musicAuthorized,
    'Se requiere autorización de la pista',
  )
export type Reel = z.infer<typeof reelSpec>
const clock = (t: number) => '0:00:' + t.toFixed(2).padStart(5, '0')
function plates(s: Reel) {
  const end = s.duration,
    last = end - 3.4
  let ass = `[Script Info]
ScriptType: v4.00+
PlayResX: 720
PlayResY: 1280
WrapStyle: 2
ScaledBorderAndShadow: yes
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Main,Liberation Sans,36,&H00FFFFFF,&H00FFFFFF,&H00000000,&H50000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`
  const add = (from: number, to: number, tag: string, value: string) => {
    if (value)
      ass +=
        'Dialogue: 0,' +
        clock(from) +
        ',' +
        clock(to) +
        ',Main,,0,0,0,,{' +
        tag +
        '}' +
        value +
        '\n'
  }
  const label = (
    value: string,
    x: number,
    y: number,
    font: number,
    from: number,
    to: number,
    style = '',
  ) => {
    const size = Math.min(
      font,
      Math.floor((670 - x) / Math.max(1, value.length) / 0.68),
    )
    add(
      from,
      to,
      `\\move(${x},${y + 22},${x},${y},0,480)\\fad(340,260)\\fs${size}${style}`,
      value,
    )
  }
  const cream = '\\1c&HA9D9FF&\\b1',
    serif = '\\fnLiberation Serif'
  // Soft shading at the edges leaves the middle of the photograph untouched.
  for (let i = 0; i < 80; i++) {
    const band = (y: number, h: number, opacity: number) =>
      add(
        0,
        end,
        `\\pos(0,${y})\\1c&H17130E&\\alpha&H${Math.round(255 - opacity * 255)
          .toString(16)
          .padStart(2, '0')}&\\p1`,
        `m 0 0 l 720 0 720 ${h} 0 ${h}`,
      )
    band(640 + i * 8, 8, 0.94 * Math.sin(((i / 80) * Math.PI) / 2) ** 1.35)
    band(i * 4, 4, 0.55 * (1 - i / 80) ** 2)
  }
  const brandX = s.logo ? 154 : 52
  label(s.brand.toUpperCase(), brandX, 91, 29, 0, end, '\\b1\\fsp1')
  const intro = s.cta || s.contact ? last + 0.1 : end
  label(s.operation.toUpperCase(), 52, 806, 30, 0.15, intro, cream + '\\fsp2')
  const words = s.title.split(' '),
    lines = ['']
  for (const word of words) {
    if (lines[0]!.length + word.length > 20 && lines.length === 1 && lines[0])
      lines.push('')
    lines[lines.length - 1] = (lines.at(-1) + ' ' + word).trim()
  }
  lines.forEach((v, i) =>
    label(v, 50, 852 + i * 75, 83, 0.25 + i * 0.13, intro, serif),
  )
  label(s.location, 53, lines.length > 1 ? 1015 : 945, 37, 0.55, intro)
  const stats = [
    s.bedrooms && s.bedrooms + ' dorm.',
    s.area && s.area + ' m²',
    s.price,
  ]
    .filter(Boolean)
    .join('   /   ')
  label(stats, 53, 1080, 34, 0.8, intro, '\\b1')
  label(s.cta, 50, 913, 65, last + 0.2, end, serif)
  label(s.contact, 53, 1015, 39, last + 0.45, end, cream)
  add(
    0,
    end,
    `\\pos(52,1150)\\1c&HA9D9FF&\\fscx0\\t(0,${end * 1000},\\fscx100)\\p1`,
    'm 0 0 l 616 0 616 4 0 4',
  )
  return ass
}
export function decode(data: string) {
  return Buffer.from(data.slice(data.indexOf(',') + 1), 'base64')
}
export async function renderReel(raw: unknown, settings: unknown) {
  const photos = z.array(image).min(1).max(10).parse(raw)
  const s = reelSpec.parse(settings)
  const dir = await mkdtemp(join(tmpdir(), 'koi-reel-'))
  try {
    const args = [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-filter_complex_threads',
      '1',
    ]
    const filters: string[] = []
    const fps = 25,
      overlap = 10,
      frames = s.duration * fps
    let previous = 'v0'
    for (const [i, data] of [
      ...photos,
      ...(s.logo ? [s.logo] : []),
    ].entries()) {
      const name = 'image' + i
      await writeFile(join(dir, name), decode(data), { mode: 0o600 })
      args.push(
        '-threads',
        '1',
        '-max_pixels',
        '18000000',
        '-f',
        'image2pipe',
        '-c:v',
        data.startsWith('data:image/png') ? 'png' : 'mjpeg',
        '-i',
        name,
      )
      if (i === photos.length) break
      const start = Math.round((i * frames) / photos.length),
        stop = Math.round(((i + 1) * frames) / photos.length)
      const length = stop - start + (i === photos.length - 1 ? 0 : overlap)
      const t = '(0.5-0.5*cos(PI*on/' + (length - 1) + '))'
      const zoom = i % 2 ? '1.115-0.10*' + t : '1.015+0.10*' + t
      const x =
        '(iw-iw/zoom)*(' + (i % 2 ? '0.72-0.44*' : '0.28+0.44*') + t + ')'
      filters.push(
        `[${i}:v]crop='min(iw,ih*9/16)':'min(ih,iw*16/9)',scale=1440:2560:flags=lanczos,setsar=1,format=yuv444p,zoompan=z='${zoom}':x='${x}':y='(ih-ih/zoom)*0.5':d=${length}:s=720x1280:fps=${fps},fps=25,settb=1/25[v${i}]`,
      )
      if (i) {
        filters.push(
          `[${previous}][v${i}]xfade=transition=fade:duration=0.4:offset=${start / fps}[x${i}]`,
        )
        previous = 'x' + i
      }
    }
    await writeFile(join(dir, 'plates.ass'), plates(s))
    filters.push(
      '[' +
        previous +
        ']tpad=stop_mode=clone:stop_duration=0.2,ass=plates.ass[caption]',
    )
    previous = 'caption'
    if (s.logo) {
      filters.push(
        '[' +
          photos.length +
          ':v]scale=86:86:force_original_aspect_ratio=decrease[logo];[caption][logo]overlay=52:64[branded]',
      )
      previous = 'branded'
    }
    if (s.music) {
      await writeFile(join(dir, 'approved.mp3'), decode(s.music), {
        mode: 0o600,
      })
      args.push(
        '-stream_loop',
        '-1',
        '-f',
        'mp3',
        '-i',
        'approved.mp3',
        '-map',
        String(photos.length + Number(!!s.logo)) + ':a',
        '-af',
        'volume=0.45,afade=t=in:d=0.25,afade=t=out:st=' + (s.duration - 1) + ':d=1',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
      )
    } else args.push('-an')
    args.push(
      '-filter_complex',
      filters.join(';'),
      '-map',
      '[' + previous + ']',
      '-t',
      String(s.duration),
      '-c:v',
      'libx264',
      '-threads',
      '2',
      '-preset',
      'veryfast',
      '-crf',
      '19',
      '-maxrate',
      '2600k',
      '-bufsize',
      '3900k',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      'tour.mp4',
    )
    await exec('ffmpeg', args, {
      cwd: dir,
      timeout: 90000,
      killSignal: 'SIGKILL',
      maxBuffer: 32768,
      env: { PATH: process.env.PATH, HOME: dir },
    })
    const bytes = await readFile(join(dir, 'tour.mp4'))
    if (bytes.length < 1000 || bytes.length > 5800000) throw Error('reel_size')
    return bytes
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
