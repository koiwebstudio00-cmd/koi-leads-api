import { readFileSync } from 'node:fs'
const kind = process.env.KOI_WORKER_KIND ?? 'campaign'
const heartbeat = new Map([
  ['campaign', '/tmp/koi-worker-heartbeat'],
  ['chat', '/tmp/koi-chat-worker-heartbeat'],
  ['gifts', '/tmp/koi-gift-worker-heartbeat'],
]).get(kind)
try {
  if (!heartbeat) throw Error()
  const age = Date.now() - Number(readFileSync(heartbeat, 'utf8'))
  process.exitCode = age >= 0 && age < (kind === 'gifts' ? 180000 : 60000) ? 0 : 1
} catch {
  process.exitCode = 1
}
