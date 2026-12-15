import { z } from 'zod'

const optional = <T extends z.ZodType>(schema: T) => z.preprocess(value => value === '' ? undefined : value, schema.optional())
const configSchema = z.object({
  KOI_INBOX_RICH_ENABLED: z.enum(['true','false']).default('false'),
  KOI_INBOX_SEND_ENABLED: z.enum(['true','false']).default('false'),
  KOI_INBOX_GATEWAY_DATABASE_URL: optional(z.string().min(1)),
  ZERNIO_API_KEY: optional(z.string().min(16).max(512).regex(/^[\x21-\x7e]+$/)),
  ZERNIO_WEBHOOK_SECRET: optional(z.string().min(32).max(256)),
  ZERNIO_PROFILE_ID: optional(z.string().min(1).max(200)),
  KOI_ZERNIO_WORKSPACE_ID: optional(z.uuid()),
  KOI_WEBHOOK_DATABASE_URL: optional(z.string().min(1)),
  KOI_EVOLUTION_WEBHOOK_SECRET: optional(z.string().min(32).max(256)),
  KOI_DATABASE_CA_FILE: optional(z.string().min(1)),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  KOI_APP_ORIGIN: z.url().refine(value => new URL(value).origin === value, 'Usá el origen sin path ni barra final'),
  KOI_SUPABASE_URL: z.url().refine(value => value === 'https://avqhjbrcbgqhelfkcist.supabase.co', 'Debe ser el proyecto Koi aprobado'),
  KOI_SUPABASE_PUBLISHABLE_KEY: z.string().startsWith('sb_publishable_').min(25),
  KOI_RELAY_CHAT_MEDIA: optional(z.enum(['true', 'false'])),
  EVOLUTION_PUBLIC_URL: optional(z.url().refine(value => {
    const url = new URL(value)
    return url.protocol === 'https:' && url.origin === value
  }, 'Usá HTTPS sin credenciales, path ni barra final')),
  EVOLUTION_API_KEY: optional(z.string().min(16).max(512).regex(/^[\x21-\x7e]+$/)),
  EVOLUTION_INSTANCE_NAME: optional(z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)),
  KOI_EVOLUTION_WORKSPACE_ID: optional(z.uuid()),
  META_ACCESS_TOKEN: optional(z.string().min(20).max(4096).regex(/^[\x21-\x7e]+$/)),
  META_AD_ACCOUNT_IDS: optional(z.string().max(2000).transform((value, ctx) => {
    const normalized = value.split(',').map(item => item.trim()).filter(Boolean).map(item => /^\d{3,20}$/.test(item) ? `act_${item}` : /^act_\d{3,20}$/.test(item) ? item : '')
    const unique = [...new Set(normalized)]
    if (!normalized.length || normalized.some(item => !item) || unique.length > 10) {
      ctx.addIssue({ code: 'custom', message: 'Cuentas publicitarias inválidas' })
      return z.NEVER
    }
    return unique
  })),
  META_APP_SECRET: optional(z.string().min(16).max(256).regex(/^[\x21-\x7e]+$/)),
  META_GRAPH_VERSION: optional(z.string().regex(/^v(?:2[1-9]|[3-9]\d)\.\d$/)),
  META_WORKSPACE_ID: optional(z.uuid()),
}).superRefine((value, context) => {
  const inboxFields=['KOI_INBOX_GATEWAY_DATABASE_URL','ZERNIO_API_KEY','ZERNIO_WEBHOOK_SECRET','ZERNIO_PROFILE_ID','KOI_ZERNIO_WORKSPACE_ID'] as const
  if(inboxFields.some(key=>value[key]!==undefined))for(const key of inboxFields)if(!value[key])context.addIssue({code:'custom',path:[key],message:'Completá la conexión Inbox'})
  if (value.KOI_RELAY_CHAT_MEDIA === 'true' && (!URL.canParse(value.KOI_APP_ORIGIN) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(new URL(value.KOI_APP_ORIGIN).hostname))) {
    context.addIssue({ code: 'custom', path: ['KOI_RELAY_CHAT_MEDIA'], message: 'Disponible solo para la app local' })
  }
  if (Boolean(value.KOI_WEBHOOK_DATABASE_URL) !== Boolean(value.KOI_EVOLUTION_WEBHOOK_SECRET) || (value.KOI_WEBHOOK_DATABASE_URL && !value.EVOLUTION_INSTANCE_NAME)) context.addIssue({ code: 'custom', path: ['KOI_WEBHOOK_DATABASE_URL'], message: 'Completá la configuración del webhook' })
  if (Boolean(value.META_ACCESS_TOKEN) !== Boolean(value.META_AD_ACCOUNT_IDS?.length)) {
    context.addIssue({ code: 'custom', path: ['META_ACCESS_TOKEN'], message: 'Completá la conexión de Meta Ads' })
  }
  if (value.META_ACCESS_TOKEN && !value.META_WORKSPACE_ID && !value.KOI_ZERNIO_WORKSPACE_ID && !value.KOI_EVOLUTION_WORKSPACE_ID) {
    context.addIssue({ code: 'custom', path: ['META_WORKSPACE_ID'], message: 'Indicá el espacio de Meta Ads' })
  }
  const fields = ['EVOLUTION_PUBLIC_URL', 'EVOLUTION_API_KEY', 'EVOLUTION_INSTANCE_NAME', 'KOI_EVOLUTION_WORKSPACE_ID'] as const
  if (fields.some(field => value[field] !== undefined)) {
    for (const field of fields) if (!value[field]) context.addIssue({ code: 'custom', path: [field], message: 'Completá la conexión Evolution' })
  }
})

export function readConfig(input: Record<string, string | undefined>) {
  const result = configSchema.safeParse(input)
  if (!result.success) {
    // Nunca incluir valores de entorno en errores de arranque.
    throw new Error(`Configuración inválida: ${result.error.issues.map(issue => issue.path.join('.')).join(', ')}`)
  }
  return result.data
}
