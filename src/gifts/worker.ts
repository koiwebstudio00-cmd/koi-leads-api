import { Pool } from 'pg'
import { setTimeout as sleep } from 'node:timers/promises'
import { machineConnectionOptions } from '../campaigns/machine-store.ts'
import { schedule } from './runner.ts'
import { modelReady } from './coach.ts'

const connection = process.env.KOI_WORKER_DATABASE_URL
if (!connection) throw Error('Falta configurar la conexión del worker')
const pool = new Pool(
  machineConnectionOptions(connection, process.env.KOI_DATABASE_CA_FILE),
)
pool.on('error', () => console.error('gift_database_unavailable'))
let active = true
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, () => {
    active = false
  })
async function command(op: string, p: object) {
  const query = await pool.query(
    'select koi_private.prospect_worker($1,$2) result',
    [op, JSON.stringify(p)],
  )
  return query.rows[0].result
}
while (active) {
  try {
    const job = await command('next', { paid: modelReady() })
    if (job) await schedule(command, job.id, job.revision)
    else await sleep(3500)
  } catch {
    console.error('gift_recovery_failed')
    await sleep(15000)
  }
  await sleep(500)
}
await pool.end()
