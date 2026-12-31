import { z } from 'zod'
import { ApiError, type UserStore } from './store.ts'
import { mcp, scopeNames } from './mcp.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
const client = z.object({
  id: z.string().min(1).max(128),
  redirect: z.url().startsWith('https://'),
  scopes: z.array(z.string()).min(1),
})
export type Remote = {
  origin: string
  clients: z.infer<typeof client>[]
  exchange: (p: object) => Promise<unknown>
  invoke: (
    bearer: string,
    audience: string,
    tool: string,
    args: object,
  ) => Promise<unknown>
}
export function configureRemote(
  call: (name: string, args: object) => Promise<unknown>,
  env: NodeJS.ProcessEnv,
) {
  if (!env.KOI_MCP_ORIGIN && !env.KOI_MCP_CLIENTS) return
  const origin = z
    .url()
    .startsWith('https://')
    .refine((v) => new URL(v).origin === v)
    .parse(env.KOI_MCP_ORIGIN)
  const clients = z.array(client).parse(JSON.parse(env.KOI_MCP_CLIENTS || '[]'))
  async function current(credential: unknown, kind: string) {
    if (
      typeof credential !== 'string' ||
      (await call('koi_mcp_current', {
        credential,
        kind,
        allowed: clients,
      })) !== true
    )
      throw Error('mcp_denied')
  }
  return {
    origin,
    clients,
    exchange: async (p) => {
      const grant = p as Record<string, unknown>
      if (grant.grant_type === 'refresh_token')
        await current(grant.refresh_token, 'refresh')
      else await current(grant.code, 'code')
      return call('koi_mcp_exchange', { p })
    },
    invoke: async (bearer, audience, tool_name, args) => {
      if (tool_name === 'scopes') await current(bearer, 'access')
      return call('koi_mcp_remote', { bearer, audience, tool_name, args })
    },
  } satisfies Remote
}
const auth = z.object({
  client_id: z.string(),
  redirect_uri: z.string(),
  resource: z.string(),
  response_type: z.literal('code'),
  code_challenge_method: z.literal('S256'),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  state: z.string().min(1).max(2048),
  scope: z.string().optional(),
})
function resolveClient(config: Remote, query: unknown) {
  const q = auth.parse(query)
  const found = config.clients.find(
    (c) => c.id === q.client_id && c.redirect === q.redirect_uri,
  )
  if (!found || q.resource !== config.origin + '/api/mcp')
    throw new ApiError(400, 'Cliente no habilitado.')
  const scopes = found.scopes.filter(
    (k) =>
      scopeNames.includes(k) && (!q.scope || q.scope.split(' ').includes(k)),
  )
  if (!scopes.length) throw new ApiError(400, 'Sin permisos habilitados.')
  return { q, scopes }
}
export async function consent(store: UserStore, config: Remote, body: unknown) {
  if (!store.consent || store.membership.role !== 'admin')
    throw new ApiError(403, 'Solo administradores.')
  const input = z
    .object({
      op: z.enum(['review', 'grant', 'list', 'revoke']),
      query: z.unknown().optional(),
      id: z.uuid().optional(),
      scopes: z.array(z.string()).optional(),
    })
    .parse(body)
  if (input.op === 'list' || input.op === 'revoke')
    return store.consent(input.op, { id: input.id })
  const { q, scopes } = resolveClient(config, input.query)
  if (input.op === 'review')
    return {
      client: q.client_id,
      destination: new URL(q.redirect_uri).origin,
      scopes,
    }
  if (!input.scopes?.length || input.scopes.some((k) => !scopes.includes(k)))
    throw new ApiError(403, 'Permisos inválidos.')
  const { code } = z.object({ code: z.string() }).parse(
    await store.consent('grant', {
      client: q.client_id,
      redirect: q.redirect_uri,
      resource: q.resource,
      challenge: q.code_challenge,
      scopes: input.scopes,
    }),
  )
  const redirect = new URL(q.redirect_uri)
  redirect.searchParams.set('state', q.state)
  redirect.searchParams.set('code', code)
  return { redirect: redirect.href }
}
export async function remoteRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  app: string,
  remote: Remote,
  read: () => Promise<Buffer>,
  send: (status: number, value: unknown) => void,
) {
  const root = remote.origin,
    resource = root + '/api/mcp',
    path = url.pathname
  const scopes_supported = [
    ...new Set(remote.clients.flatMap((c) => c.scopes)),
  ].filter((n) => scopeNames.includes(n))
  if (
    path === '/.well-known/oauth-protected-resource/api/mcp' ||
    path === '/.well-known/oauth-protected-resource'
  ) {
    send(200, {
      resource,
      authorization_servers: [root],
      scopes_supported,
      bearer_methods_supported: ['header'],
    })
    return true
  }
  if (path === '/.well-known/oauth-authorization-server') {
    send(200, {
      issuer: root,
      authorization_endpoint: root + '/oauth/authorize',
      token_endpoint: root + '/oauth/token',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported,
    })
    return true
  }
  if (path === '/oauth/authorize' && req.method === 'GET') {
    resolveClient(remote, Object.fromEntries(url.searchParams))
    res.writeHead(302, {
      Location: app + '/conexiones/mcp#' + url.searchParams.toString(),
      'Referrer-Policy': 'no-referrer',
    })
    res.end()
    return true
  }
  if (path === '/oauth/token' && req.method === 'POST') {
    if (
      !req.headers['content-type']?.startsWith(
        'application/x-www-form-urlencoded',
      )
    )
      throw new ApiError(415, 'Usá formulario.')
    const params = Object.fromEntries(
      new URLSearchParams((await read()).toString()),
    )
    if (
      params.resource !== resource ||
      !remote.clients.some((c) => c.id === params.client_id)
    ) {
      send(400, { error: 'invalid_target' })
      return true
    }
    try {
      send(200, await remote.exchange(params))
    } catch {
      send(400, { error: 'invalid_grant' })
    }
    return true
  }
  if (path !== '/api/mcp' || req.headers['x-koi-agent']) return false
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    send(405, { error: 'Solo POST' })
    return true
  }
  const token = /^Bearer (km_[a-f0-9-]{72})$/.exec(
    req.headers.authorization || '',
  )?.[1]
  const denied = () => {
    res.setHeader(
      'WWW-Authenticate',
      'Bearer resource_metadata="' +
        root +
        '/.well-known/oauth-protected-resource/api/mcp"',
    )
    send(401, { error: 'invalid_token' })
    return true
  }
  if (!token) return denied()
  if (!req.headers['content-type']?.startsWith('application/json'))
    throw new ApiError(415, 'Se requiere JSON.')
  let body: unknown
  try {
    body = JSON.parse((await read()).toString())
  } catch {
    send(400, {
      jsonrpc: '2.0',
      error: { code: -32700, message: 'JSON inválido' },
      id: null,
    })
    return true
  }
  try {
    const response = await mcp(
      (key, tool, args) => remote.invoke(key, resource, tool, args),
      token,
      body,
    )
    if (!response) {
      res.writeHead(202)
      res.end()
    } else send(200, response)
  } catch (error) {
    if (error instanceof z.ZodError)
      send(400, {
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Solicitud inválida' },
        id: null,
      })
    else return denied()
  }
  return true
}
