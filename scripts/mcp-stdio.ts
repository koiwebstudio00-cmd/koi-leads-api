import { createInterface } from 'node:readline'
const {
  KOI_MCP_URL: url,
  KOI_MCP_USER_JWT: jwt,
  KOI_MCP_AGENT: agent,
} = process.env
if (
  !url ||
  !jwt ||
  !agent ||
  !/^https:\/\/[^/@?#]+\/api\/mcp$|^http:\/\/127\.0\.0\.1:\d+\/api\/mcp$/.test(
    url,
  )
)
  throw new Error('Configuración MCP privada incompleta')
for await (const line of createInterface({ input: process.stdin })) {
  let id: unknown = null
  try {
    const request = JSON.parse(line)
    id = request.id
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + jwt,
        'X-Koi-Agent': agent,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: line,
      signal: AbortSignal.timeout(20000),
    })
    if (!response.ok) throw new Error()
    if (response.status !== 202 && id !== undefined)
      console.log(JSON.stringify(await response.json()))
  } catch {
    if (id !== undefined)
      console.log(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32000,
            message: 'Revisá la sesión y el permiso de Koi.',
          },
        }),
      )
  }
}
