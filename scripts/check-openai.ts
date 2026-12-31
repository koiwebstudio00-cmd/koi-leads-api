// Metadata only. Never output the response, headers, key or underlying error.
import { coachModel } from '../src/gifts/coach.ts'

async function check() {
  const key = process.env.OPENAI_API_KEY
  if (!key) throw Error('missing')
  const response = await fetch('https://api.openai.com/v1/models', {
    headers: { Authorization: 'Bearer ' + key },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  console.log('OpenAI HTTP', response.status)
  if (!response.ok) return false
  const { data } = await response.json()
  return [coachModel(), 'gpt-transcribe'].every((name) =>
    data.some((row: { id: string }) => row.id === name),
  )
}
if (await check().catch(() => false)) console.log('Modelos disponibles')
else {
  console.error(
    'Revisá la configuración, el proxy y los permisos de los modelos.',
  )
  process.exitCode = 1
}
