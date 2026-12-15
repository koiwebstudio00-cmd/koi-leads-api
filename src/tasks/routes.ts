import type { IncomingMessage } from 'node:http'
import { z } from 'zod'
import type { CrmCommand } from '../crm.ts'
import { ApiError } from '../store.ts'
import { iso, parseQuickAdd, taskTimeZone } from './quick-add.ts'
import { nextOccurrence } from './recurrence.ts'

const phonePattern = /^[1-9][0-9]{9,14}$/
const clockPattern = /^([01]\d|2[0-3]):[0-5]\d$/
const recurrencePattern = /^(daily|weekly|monthly|weekly:[0-6]|every:[1-9][0-9]?:day)$/
const taskPath = /^\/studio-tasks\/([0-9a-f-]{36})(?:\/(complete))?$/i
const optionalId = z.uuid().optional()
const labelList = z.array(z.string().trim().min(1).max(40)).max(12).optional()

function fail(error: { code?: string } | null) {
  const code = error?.code
  if (!error) return
  if (code === '42501') throw new ApiError(403, 'No tenés acceso a las tareas de este espacio.')
  if (code === 'PT404') throw new ApiError(404, 'No encontramos esa tarea.')
  if (code === 'PT409') throw new ApiError(409, 'La tarea cambió. Actualizá la lista.')
  if (code === '22023' || code === '23514' || code === '23503' || code === '23502' || code === '22007' || code === '22008') {
    throw new ApiError(422, 'Revisá el título, la fecha y el proyecto.')
  }
  throw new ApiError(503, 'No pudimos consultar las tareas.')
}

export function studioTaskError(error: { code?: string } | null) {
  fail(error)
}

const quickInput = z.object({
  text: z.string().trim().min(1).max(500).optional(),
  title: z.string().trim().min(1).max(500).optional(),
  description: z.string().max(4000).optional(),
  priority: z.number().int().min(1).max(4).optional(),
  dueAt: z.iso.datetime({ offset: true }).nullable().optional(),
  hasTime: z.boolean().optional(),
  recurrence: z.string().regex(recurrencePattern).nullable().optional(),
  labels: labelList,
  projectName: z.string().trim().min(1).max(80).optional(),
  leadId: optionalId,
  clientId: optionalId,
  studioProjectId: optionalId,
  projectId: optionalId,
  sectionId: optionalId,
  parentId: optionalId,
}).strict()

export async function studioTaskRoute(request: IncomingMessage, path: string, url: URL, command: CrmCommand, body: () => Promise<unknown>) {
  const call = (action: string, data: Record<string, unknown>) => command('studio:' + action, data)
  if (path === '/studio-tasks/agenda' && request.method === 'GET') return { status: 200, data: await call('agenda', {}) }
  if (path === '/studio-tasks/settings' && request.method === 'GET') return { status: 200, data: await call('settings_get', {}) }
  if (path === '/studio-tasks/settings' && request.method === 'PUT') {
    const input = z.object({
      enabled: z.boolean(), phone: z.string().default(''), morning: z.string().regex(clockPattern).default('08:30'), evening: z.string().regex(clockPattern).default('21:00'),
    }).strict().parse(await body())
    if (input.enabled && !phonePattern.test(input.phone)) throw new ApiError(422, 'El número del dueño va con código de país, sin + ni espacios.')
    return { status: 200, data: await call('settings_save', input) }
  }
  if (path === '/studio-tasks/projects' && request.method === 'GET') return { status: 200, data: await call('projects', {}) }
  if (path === '/studio-tasks/projects' && request.method === 'POST') {
    const input = z.object({ name: z.string().trim().min(1).max(80), color: z.enum(['orange', 'red', 'blue', 'green', 'gray']).default('orange') }).strict().parse(await body())
    return { status: 201, data: await call('project_create', input) }
  }
  if (path === '/studio-tasks/sections' && request.method === 'GET') {
    const projectId = url.searchParams.get('projectId')
    return { status: 200, data: await call('sections', { projectId: projectId ? z.uuid().parse(projectId) : undefined }) }
  }
  if (path === '/studio-tasks/sections' && request.method === 'POST') {
    const input = z.object({ projectId: z.uuid(), name: z.string().trim().min(1).max(80) }).strict().parse(await body())
    return { status: 201, data: await call('section_create', input) }
  }
  if (path === '/studio-tasks/labels' && request.method === 'GET') return { status: 200, data: await call('labels', {}) }
  if (path === '/studio-tasks' && request.method === 'GET') {
    const query = z.object({
      view: z.enum(['inbox', 'today', 'upcoming', 'project']).default('today'),
      projectId: z.uuid().optional(),
      search: z.string().trim().max(100).default(''),
    }).strict().parse({
      view: url.searchParams.get('view') ?? undefined,
      projectId: url.searchParams.get('projectId') ?? undefined,
      search: url.searchParams.get('search') ?? undefined,
    })
    return { status: 200, data: await call('list', query) }
  }
  if (path === '/studio-tasks' && request.method === 'POST') {
    const input = quickInput.parse(await body())
    const parsed = input.text ? parseQuickAdd(input.text) : null
    if (parsed && !parsed.title) throw new ApiError(422, 'Escribí qué hay que hacer. La fecha puede ir en la misma frase.')
    const title = parsed?.title ?? input.title
    if (!title) throw new ApiError(422, 'La tarea necesita un título.')
    return { status: 201, data: await call('create', {
      key: z.uuid().parse(request.headers['idempotency-key']),
      title,
      description: input.description ?? '',
      priority: input.priority ?? parsed?.priority ?? 4,
      dueAt: input.dueAt === undefined ? parsed?.dueAt ?? null : input.dueAt,
      hasTime: input.hasTime ?? parsed?.hasTime ?? false,
      recurrence: input.recurrence === undefined ? parsed?.recurrence ?? null : input.recurrence,
      labels: [...(parsed?.labels ?? []), ...(input.labels ?? [])],
      projectName: input.projectName ?? parsed?.project ?? undefined,
      projectId: input.projectId, sectionId: input.sectionId, parentId: input.parentId,
      leadId: input.leadId, clientId: input.clientId, studioProjectId: input.studioProjectId,
    }) }
  }
  const task = taskPath.exec(path)
  if (!task) throw new ApiError(404, 'Operación de tareas no encontrada.')
  const id = z.uuid().parse(task[1])
  if (!task[2] && request.method === 'GET') return { status: 200, data: await call('get', { id }) }
  if (!task[2] && request.method === 'PATCH') {
    const input = quickInput.pick({
      title: true, description: true, priority: true, dueAt: true, hasTime: true, recurrence: true, labels: true,
      leadId: true, clientId: true, studioProjectId: true, projectId: true, sectionId: true,
    }).extend({ revision: z.number().int().nonnegative() }).strict().refine(value => Object.keys(value).length > 1).parse(await body())
    return { status: 200, data: await call('update', { id, ...input }) }
  }
  if (task[2] === 'complete' && request.method === 'POST') {
    const input = z.object({ revision: z.number().int().nonnegative() }).strict().parse(await body())
    const current = await call('get', { id }) as { due_at: string | null; recurrence: string | null; has_time: boolean }
    if (current.recurrence && current.due_at) {
      const next = nextOccurrence(new Date(current.due_at), current.recurrence, new Date(), taskTimeZone, current.has_time)
      return { status: 200, data: await call('complete', { id, revision: input.revision, nextDue: iso(next, taskTimeZone), hasTime: current.has_time }) }
    }
    return { status: 200, data: await call('complete', { id, revision: input.revision }) }
  }
  throw new ApiError(405, 'Operación de tareas no permitida.')
}
