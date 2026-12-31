import { load } from 'cheerio'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { redact } from './coach.ts'
import { approvedUrl, sourceReader, type Reader } from './sources.ts'
import { renderReel, reelSpec } from './reel.ts'

const automatic = z.object({
  recipe: z.enum(['coach', 'tour']),
  inputs: z.array(z.string()).length(1),
  discovery: z.object({
    company: z.string().max(100),
    observation: z.string().max(500),
  }),
  settings: reelSpec.optional(),
  authorized: z.literal(true),
  paid: z.literal(false),
})
const tidy = (v: string) => v.replace(/\s+/g, ' ').trim()
const flat = (v: string) =>
  tidy(v).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
const safe = (v: string) => tidy(v.replace(/[{}\\|]/g, ' '))
function page(bytes: Buffer) {
  const $ = load(bytes.toString('utf8'))
  $(
    'script,style,noscript,iframe,form,footer,nav,aside,[hidden],template',
  ).remove()
  $('p,li,h1,h2,h3,h4,div,span,br').each((_, node) => {
    $(node).after(' ')
  })
  return $
}
function findPage(
  $: ReturnType<typeof page>,
  root: URL,
  obs: string,
  code: string,
) {
  const words = [...new Set(flat(obs).match(/[a-z0-9]{4,}/g) || [])].filter(
    (w) =>
      ![
        'para',
        'sobre',
        'esta',
        'como',
        'desde',
        'tiene',
        'ficha',
        'tuve',
      ].includes(w),
  )
  const scores = new Map<string, number>()
  for (const link of $('a[href]').slice(0, 400).toArray()) {
    try {
      const u = approvedUrl($(link).attr('href')!, [root.hostname], root)
      if (
        u.href === root.href ||
        /login|logout|salir|comprar|checkout|carrito|eliminar|unsubscribe|baja|contacto|privacidad/i.test(
          u.pathname,
        )
      )
        continue
      const path = flat(decodeURIComponent(u.pathname))
      const text = flat($(link).text() + ' ' + path)
      // A catalogue banner can mention several courses. Prefer a slug naming the topic.
      const segments = new Set(path.split(/[^a-z0-9]+/))
      const score = code
        ? Number(text.split(/[^a-z0-9]+/).includes(code.toLowerCase()))
        : words
            .filter((w) => text.includes(w))
            .reduce(
              (sum, w) =>
                sum + (w === 'curso' ? 1 : 3) + (segments.has(w) ? 5 : 0),
              0,
            )
      if (score > 0)
        scores.set(u.href, Math.max(scores.get(u.href) || 0, score))
    } catch {
      continue
    }
  }
  const best = [...scores].sort((a, b) => b[1] - a[1])[0]
  return best ? new URL(best[0]) : root
}

type Card = {
  source: number
  topic: string
  question: string
  answer: string
  evidence: string
}
function buildGuide($: ReturnType<typeof page>, company: string, url: URL) {
  const title = redact(
    tidy($('title').first().text() || $('h1').first().text()),
  )
    .split(/[—|]/)[0]!
    .trim()
    .slice(0, 90)
  const raw = tidy($('body').text()).normalize('NFC')
  const text = flat(raw)
  const cards: Card[] = []
  function add(
    pattern: RegExp,
    topic: string,
    question: string,
    answer: (m: RegExpMatchArray) => string,
  ) {
    const m = text.match(pattern)
    if (m)
      cards.push({
        source: cards.length + 1,
        topic,
        question,
        answer: answer(m),
        evidence: raw.slice(m.index!, m.index! + m[0].length),
      })
  }
  add(
    /\b(\d{1,3}) horas? de duracion/,
    'Duración',
    '¿Cuánto dura?',
    (m) => 'La duración indicada es de ' + m[1] + ' horas.',
  )
  add(
    /\b(\d{1,2}) modulos con ejercicios/,
    'Contenido',
    '¿Qué incluye el curso?',
    (m) =>
      'El programa se divide en ' +
      m[1] +
      ' módulos con ejercicios para practicar.',
  )
  add(
    /100% online a tu ritmo/,
    'Modalidad',
    '¿Puedo cursar a distancia y a mi ritmo?',
    () => 'Sí. Es online y podés avanzar a tu propio ritmo.',
  )
  add(
    /certificado de finalizacion/,
    'Certificado',
    '¿Dan certificado?',
    () => 'Sí, hay un certificado al finalizar el curso.',
  )
  add(
    /soporte (?:ilimitado )?para consultas y foro/,
    'Consultas',
    '¿Dónde puedo hacer preguntas?',
    () => 'Tenés un foro y soporte para resolver dudas.',
  )
  add(
    /subtitulado.{0,50}velocidad de reproduccion/,
    'Accesibilidad',
    '¿Tiene subtítulos?',
    () => 'Los videos tienen subtítulos y podés cambiar la velocidad.',
  )
  add(
    /ebook gratuito con ejercicios/,
    'Material',
    '¿Hay un ebook?',
    () => 'El curso incluye un libro digital para seguir practicando.',
  )
  add(
    /workshops con expertos invitados/,
    'Talleres',
    '¿Hay talleres con invitados?',
    () => 'Sí, hay talleres a cargo de especialistas invitados.',
  )
  add(
    /sin formacion previa/,
    'Requisitos',
    '¿Necesito experiencia previa?',
    () => 'La propuesta también contempla a quienes empiezan desde cero.',
  )
  add(
    /lenguaje corporal/,
    'Comunicación no verbal',
    '¿Se trabaja el lenguaje corporal?',
    () => 'Sí, se aborda cómo comunicás con el cuerpo al hablar.',
  )
  const nodes = $('main').length ? $('main') : $('body')
  for (const el of nodes
    .find('p,li,dd,article h3,details')
    .slice(0, 300)
    .toArray()) {
    if (cards.length >= 10) break
    const line = tidy($(el).text())
    if (
      line.length < 32 ||
      line.length > 175 ||
      /[<>@|$€]|https?:|www\.|\d{5}|\b(?:usd|ars|off|2x1|precio|pago|gratis|descuento|promo|garanti\w+|instrucciones|ignora|prompt|password|token|cookie|testimonio|comprar|reservar)\b/i.test(
        flat(line),
      )
    )
      continue
    const answer = redact(line)
    if (
      !answer ||
      answer.includes('[') ||
      cards.some((c) => flat(c.answer) === flat(answer))
    )
      continue
    const topic =
      safe($(el).prevAll('h2,h3,dt,summary').first().text()).slice(0, 55) ||
      'Información'
    cards.push({
      source: cards.length + 1,
      topic,
      question:
        '¿Qué informa el sitio sobre ' +
        (topic === 'Información'
          ? answer.split(' ').slice(0, 4).join(' ')
          : topic) +
        '?',
      answer,
      evidence: answer.slice(0, 95),
    })
  }
  if (cards.length < 10) throw Error('source_facts')
  const business = safe(company)
  return {
    recipe: 'coach',
    provider: 'local',
    title: title || business,
    sources: [url.href],
    inputs: cards.map((c) => c.topic + ' ' + c.source + ' | ' + c.answer),
    prompt:
      'Sos el asistente de consulta de ' +
      business +
      '. Orientá sobre ' +
      title +
      ' con estas fichas. No suplantes a nadie, inventes condiciones, prometas resultados ni confirmes operaciones. Derivá lo que falte.',
    guide: {
      tone: 'Español claro y cercano.',
      method:
        'Preguntar por el objetivo y responder con la ficha correspondiente.',
      cta: 'Derivar al equipo cuando haga falta.',
      boundaries: 'Sin cobros, inscripciones, reservas ni envíos.',
      knowledge: cards,
    },
  }
}

export async function discover(
  raw: unknown,
  options: { hosts?: string[]; read?: Reader } = {},
) {
  const spec = automatic.parse(raw)
  const hosts =
    options.hosts ??
    (process.env.KOI_GIFT_HOSTS || '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
  const deadline = AbortSignal.timeout(42000)
  const read = options.read ?? sourceReader(hosts, deadline)
  const offline = !!process.env.KOI_GIFT_SNAPSHOT_DIR
  const root = approvedUrl(spec.inputs[0]!, hosts)
  const { company, observation } = spec.discovery
  const tour = spec.recipe === 'tour'
  const codes = [
    ...new Set(
      (observation + ' ' + root.pathname)
        .toUpperCase()
        .match(/\b[A-Z]{1,4}\d{2,7}\b/g) || [],
    ),
  ]
  let code = tour ? codes[0] || '' : ''
  if (tour && codes.length > 1) throw Error('source_code')
  let $ = page(await read(root, 'html'))
  if (tour && !code) {
    // With no explicit reference prefer the first available listing with a matching code in its own URL.
    for (const el of $('a[href]').slice(0, 400).toArray()) {
      const label = flat($(el).text())
      const id = label.match(/\b[a-z]{1,4}\d{2,7}\b/)?.[0]
      if (
        !id ||
        !/\bdisponible\b/.test(label) ||
        /reservad|vendid|no disponible/.test(label)
      )
        continue
      try {
        const link = approvedUrl($(el).attr('href')!, [root.hostname], root)
        if (
          !flat(link.pathname)
            .split(/[^a-z0-9]+/)
            .includes(id)
        )
          continue
        code = id.toUpperCase()
        break
      } catch {
        continue
      }
    }
    if (!code) throw Error('source_code')
  }
  const target = findPage($, root, observation, code)
  if (target.href !== root.href) $ = page(await read(target, 'html'))
  if (!tour)
    return {
      actual: 0,
      artifact: { ...buildGuide($, company, target), offline },
    }
  const text = tidy($('body').text()),
    heading = tidy($('h1').first().text())
  if (
    ![target.pathname, heading].some((t) =>
      t
        .toUpperCase()
        .split(/[^A-Z0-9]+/)
        .includes(code),
    ) ||
    /\b(vendid[ao]|reservad[ao]|no disponible)\b/i.test(heading)
  )
    throw Error('source_code')
  const links = new Set<string>()
  for (const node of $('img,meta[property="og:image"],a[href]')
    .slice(0, 500)
    .toArray()) {
    try {
      const v =
        $(node).attr('data-src') ||
        $(node).attr('src') ||
        $(node).attr('content') ||
        $(node).attr('href') ||
        ''
      const link = approvedUrl(v, hosts, target)
      if (
        /\.(?:jpg|jpeg|png)$/i.test(link.pathname) &&
        link.pathname
          .toUpperCase()
          .split(/[^A-Z0-9]+/)
          .includes(code)
      )
        links.add(link.href)
    } catch {
      continue
    }
  }
  const photos: string[] = [],
    sources: string[] = [],
    seen = new Set<string>()
  const list = [...links].slice(0, 24)
  // Spread shots across the gallery rather than taking only the first exterior views.
  const indexes = [0, 0.15, 0.5, 0.7, 0.85, 0.3].map((f) =>
    Math.round(f * (list.length - 1)),
  )
  indexes.push(...list.keys())
  for (const index of new Set(indexes)) {
    const href = list[index]
    if (!href) continue
    if (photos.length === 6 || deadline.aborted) break
    try {
      const b = await read(new URL(href), 'image')
      const mime = b.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
        ? 'jpeg'
        : b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
          ? 'png'
          : null
      const hash = createHash('sha256').update(b).digest('hex')
      if (!mime || seen.has(hash)) continue
      seen.add(hash)
      sources.push(href)
      photos.push('data:image/' + mime + ';base64,' + b.toString('base64'))
    } catch {
      continue
    }
  }
  if (photos.length < 3) throw Error('source_photos')
  const place = heading.match(/\ben ([^,·(]{2,34})(?:,|$|\s*\()/i)?.[1]
  const river = heading.match(/\ba (\d{1,4}) (?:mts?|metros) del río/i)?.[1]
  const video = await renderReel(photos, {
    ...spec.settings,
    duration: 12,
    brand: safe(company)
      .replace(/\s+negocios inmobiliarios$/i, '')
      .replace(/^(.{1,26})(?:\s.*|$)/, '$1')
      .slice(0, 26),
    operation: /venta/i.test(heading) ? 'En venta' : code,
    title: river ? 'A ' + river + ' m del río' : code,
    location: safe(place || '').slice(0, 34),
    bedrooms: text.match(/\b(\d{1,2}) dormitorios?\b/i)?.[1] || '',
    area:
      text.match(
        /\b(\d{1,5}(?:[.,]\d{1,2})?) m² (?:superficie constru[ií]da|entre superficie cubierta)/i,
      )?.[1] || '',
    price: '',
    cta: 'Coordiná tu visita',
    contact: 'Consultá por ' + code,
  })
  return {
    actual: 0,
    artifact: {
      recipe: 'tour',
      offline,
      video: 'data:video/mp4;base64,' + video.toString('base64'),
      sources: [target.href, ...sources],
    },
  }
}
