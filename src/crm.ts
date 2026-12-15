import type { IncomingMessage } from 'node:http'
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { leadInput, phoneInput } from './lead-input.ts'
import { financeRoute } from './finance.ts'
import { studioTaskError, studioTaskRoute } from './tasks/routes.ts'
import { deliveryRoute } from './delivery.ts'
import { clientRoute } from './clients.ts'
import { projectRoute } from './projects.ts'
import { ApiError } from './store.ts'

export type CrmCommand = (action: string, data: Record<string, unknown>) => Promise<unknown>
export const stageSchema = z.enum(['new','contacted','replied','interested','proposal','won','lost'])
const product=z.enum(['','cubiko','zyro','toki','estudio'])
const createLead=leadInput.omit({revision:true}).extend({phone:phoneInput,product:product.default(''),listIds:z.array(z.uuid()).max(100).default([])}).strict()
const bulk=z.object({operation:z.enum(['update','delete']),leads:z.array(z.object({id:z.uuid(),revision:z.number().int().nonnegative()}).strict()).min(1).max(5000),patch:z.object({product:product.optional(),stage:stageSchema.optional(),tags:z.array(z.string().trim().min(1).max(40)).max(20).optional(),assignedTo:z.uuid().nullable().optional(),addListId:z.uuid().optional(),removeListId:z.uuid().optional()}).strict().default({})}).strict()
const filters = z.object({
  product:z.union([product,z.literal('unassigned')]).default(''),
  search:z.string().trim().max(100).default(''), stage:z.union([stageSchema,z.literal('')]).default(''),
  tag:z.string().max(40).default(''), listId:z.union([z.uuid(),z.literal('')]).default(''),
  assignedTo:z.union([z.uuid(),z.literal(''),z.literal('unassigned')]).default(''),
  ad:z.string().trim().max(200).default(''),
  page:z.coerce.number().int().min(1).max(100000).default(1),
}).strict()
const incomingFilters = filters.extend({
  view:z.literal('incoming'),
  channel:z.enum(['whatsapp','instagram']).optional(),
  account:z.string().regex(/^(?:evolution:primary|(?:evolution|zernio):[0-9a-f-]{36})$/i).optional(),
})
const statsFilter = z.object({ from: z.iso.datetime({offset:true}), to: z.iso.datetime({offset:true}) }).strict().refine(value => Date.parse(value.to) > Date.parse(value.from), 'El periodo no es válido.')
export const crmUpdate = z.object({
  product:product.optional(), revision:z.number().int().nonnegative(), stage:stageSchema.optional(),
  tags:z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  assignedTo:z.uuid().nullable().optional(), nextAction:z.string().trim().max(500).optional(),
  nextActionAt:z.iso.datetime({offset:true}).nullable().optional(),
}).strict().refine(value=>Object.keys(value).length>1,'No hay cambios para guardar.')

export function crmError(error:{code?:string}|null) {
  if(!error)return
  if(error.code==='42501')throw new ApiError(403,'No tenés acceso a este contacto.')
  if(error.code==='PT404')throw new ApiError(404,'No encontramos ese contacto.')
  if(error.code==='PT409'||error.code==='23505')throw new ApiError(409,'No se guardó la operación: un contacto cambió, el teléfono ya existe o hay un envío pendiente de revisión. Actualizá los datos antes de reintentar.')
  if(['23503','23514','22023','22P02','23502'].includes(error.code??''))throw new ApiError(422,'Revisá la etapa, las etiquetas y el responsable del contacto.')
  throw new ApiError(503,'No pudimos consultar los contactos. Volvé a intentar.')
}
export function createCrmStore(client:SupabaseClient):CrmCommand {
  return async(action,data)=>{
    if(action.startsWith('sensitive:')){
      const result=await client.rpc('koi_sensitive_command',{action:action.slice(10),p:data})
      const code=result.error?.code
      if(code==='42501')throw new ApiError(403,'Acceso restringido.')
      if(code==='PT404')throw new ApiError(404,'No encontramos ese elemento.')
      if(code==='PT409')throw new ApiError(409,'El registro cambió. Actualizá la ficha.')
      if(result.error&&['22023','23514','23503','23505'].includes(code??''))throw new ApiError(422,'Revisá el contexto y la selección.')
      if(result.error)throw new ApiError(503,'No pudimos completar la operación.')
      return result.data
    }
    if(action.startsWith('finance:')){
      const result=await client.rpc('koi_finance_command',{action:action.slice(8),p:data})
      const code=result.error?.code
      if(code==='42501')throw new ApiError(403,'Acceso financiero restringido.')
      if(code==='PT409'||code==='23505')throw new ApiError(409,'El registro cambió. Actualizá Finanzas.')
      if(result.error&&['23514','23503','23502','22023','22003','22008'].includes(code??''))throw new ApiError(422,'Revisá el importe, las fechas y las asociaciones.')
      if(result.error)throw new ApiError(503,'No pudimos consultar Finanzas.')
      return result.data
    }
    if(action.startsWith('studio:')){
      const result=await client.rpc('koi_studio_task_command',{action:action.slice(7),p:data})
      studioTaskError(result.error)
      return result.data
    }
    if(action.startsWith('delivery:')){
      const result=await client.rpc('koi_delivery_command',{action:action.slice(9),p:data})
      const code=result.error?.code
      if(code==='PT409')throw new ApiError(409,'El elemento cambió. Actualizá la ficha.')
      if(code==='PT404')throw new ApiError(404,'No encontramos el elemento en este contexto.')
      if(code==='42501')throw new ApiError(403,'No tenés acceso al espacio.')
      if(result.error && ['23514','23503','23502','22023','22007','22008','23505'].includes(code??''))throw new ApiError(422,'Revisá el estado, las fechas y los proyectos del cliente.')
      if(result.error)throw new ApiError(503,'No pudimos consultar las entregas.')
      return result.data
    }
    if(action.startsWith('client:')){
      const result=await client.rpc('koi_client_command',{action:action.slice(7),p:data})
      if(result.error?.code==='PT409')throw new ApiError(409,'El cliente o la conversión cambió. Volvé a abrir la ficha.')
      crmError(result.error)
      return result.data
    }
    if (action.startsWith('project:')) {
      const result=await client.rpc('koi_project_command',{action:action.slice(8),p:data})
      if(result.error) {
        const code=result.error.code
        if(code==='PT409'||code==='23505')throw new ApiError(409,'El proyecto o su asociación cambió. Actualizá la ficha.')
        if(code==='PT404')throw new ApiError(404,'No encontramos ese proyecto o lead.')
        if(code==='42501')throw new ApiError(403,'No tenés acceso a este espacio.')
        if(['22023','23514','23503','23502','22008'].includes(code))throw new ApiError(422,'Revisá las fechas, los datos y el responsable.')
        throw new ApiError(503,'No pudimos consultar los proyectos.')
      }
      return result.data
    }
    if (action.startsWith('chat:')) {
      const result = await client.rpc('koi_crm_chat_read',{action:action.slice(5),p:data})
      crmError(result.error)
      return result.data
    }
    if (action === 'campaign_recipients') {
      const result = await client.rpc('koi_campaign_recipient_picker', {
        p_list: data.listId, p_search: data.search, p_province: data.province,
        p_contact: data.contact, p_page: data.page, p_selected: data.selected ?? null,
      })
      crmError(result.error)
      return result.data
    }
    if(action==='ad_origins'){
      const result=await client.rpc('koi_lead_ad_origins',{ids:data.ids})
      if(result.error)throw new ApiError(503,'No pudimos consultar el anuncio de origen.')
      return result.data
    }
    if(action==='ad_summary'){
      const result=await client.rpc('koi_ad_origin_summary')
      if(result.error)throw new ApiError(503,'No pudimos consultar el origen de los anuncios.')
      return result.data
    }
    if(action==='stats'){const result=await client.rpc('koi_stats_command',{p_data:data});crmError(result.error);return result.data}
    const result=await client.rpc('koi_crm_command',{p_action:action,p_data:data});if(result.error && (action==='messages'||action.startsWith('message_'))){
    const code=result.error.code
    if(code==='PT409'||code==='23505')throw new ApiError(409,'El mensaje cambió desde que lo abriste. Cerrá el editor, actualizá la lista y volvé a intentar.')
    if(code==='PT404')throw new ApiError(404,'No encontramos ese mensaje.')
    if(code==='42501')throw new ApiError(403,'No tenés acceso a los mensajes de este espacio.')
    if(['23514','23502','22023','22P02'].includes(code))throw new ApiError(422,'Revisá el título, la categoría y el texto del mensaje.')
    throw new ApiError(503,'No pudimos guardar o consultar los mensajes. Volvé a intentar.')
  }crmError(result.error);return result.data}
}
const leadUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
function collectLeadIds(value:unknown, ids:Set<string>, nested=false) {
  if(!value || typeof value!=='object')return
  if(Array.isArray(value)){value.forEach(item=>collectLeadIds(item,ids,nested));return}
  const record=value as Record<string,unknown>
  if(nested && typeof record.id==='string' && leadUuid.test(record.id) && ('stage' in record || 'phone' in record || 'source' in record)) ids.add(record.id)
  if(record.lead)collectLeadIds(record.lead,ids,true)
  if(record.leads)collectLeadIds(record.leads,ids,true)
  if(record.columns)collectLeadIds(record.columns,ids,false)
}
function stampAdOrigins(value:unknown, origins:Record<string,unknown>):unknown {
  if(!value || typeof value!=='object')return value
  if(Array.isArray(value))return value.map(item=>stampAdOrigins(item,origins))
  const record={...(value as Record<string,unknown>)}
  if(record.lead && typeof record.lead==='object') record.lead=stampLead(record.lead as Record<string,unknown>, origins)
  if(Array.isArray(record.leads)) record.leads=record.leads.map(lead=>stampLead(lead as Record<string,unknown>, origins))
  if(Array.isArray(record.columns)) record.columns=record.columns.map(column=>stampAdOrigins(column, origins))
  return record
}
function stampLead(lead:Record<string,unknown>, origins:Record<string,unknown>) {
  if(typeof lead.id!=='string')return lead
  return {...lead, adOrigin: origins[lead.id] ?? {kind:'unknown'}}
}
async function withAdOrigins(command:CrmCommand, data:unknown) {
  try {
    const ids=new Set<string>()
    collectLeadIds(data, ids)
    if(!ids.size)return data
    const origins=await command('ad_origins',{ids:[...ids]})
    if(!origins || typeof origins!=='object' || Array.isArray(origins))return data
    return stampAdOrigins(data, origins as Record<string,unknown>)
  } catch { return data }
}
export async function crmRoute(request:IncomingMessage,url:URL,command:CrmCommand,readBody:()=>Promise<unknown>) {
  const path=url.pathname.replace('/api/crm','')
  if(path==='/finance'||path.startsWith('/finance/'))return financeRoute(request,path,url,command,readBody)
  if(path==='/studio-tasks'||path.startsWith('/studio-tasks/'))return studioTaskRoute(request,path,url,command,readBody)
  if(path==='/delivery'||path.startsWith('/delivery/'))return deliveryRoute(request,path,url,command,readBody)
  if (/^\/clients(?:\/|$)|^\/(?:leads\/[^/]+\/client|projects\/[^/]+\/clients)$/.test(path)) return clientRoute(request,path,command,readBody)
  if (/^\/(projects(?:\/|$)|leads\/[^/]+\/projects(?:\/|$))/.test(path)) return projectRoute(request,path,url,command,readBody)
  if (path === '/campaign-recipients' && request.method === 'GET') {
    const query = z.object({
      listId: z.uuid(),
      search: z.string().trim().max(100).default(''),
      province: z.string().trim().max(1000).default(''),
      contact: z.enum(['all', 'contacted', 'uncontacted']).default('all'),
      page: z.coerce.number().int().min(1).max(10000).default(1),
      selected: z.string().max(3700).transform(value => value ? value.split(',') : [])
        .pipe(z.array(z.uuid()).max(100)).optional(),
    }).strict().parse(Object.fromEntries(url.searchParams))
    return { status: 200, data: await command('campaign_recipients', query) }
  }
  if (request.method==='GET') {
    if (path==='/chat-accounts') return {status:200,data:await command('chat:accounts',{})}
    const threads=/^\/leads\/([^/]+)\/threads$/.exec(path)
    if (threads) return {status:200,data:await command('chat:threads',{id:z.uuid().parse(threads[1])})}
    if ((path==='/leads'||path==='/board') && url.searchParams.has('view')) {
      const query=incomingFilters.parse(Object.fromEntries(url.searchParams))
      return {status:200,data:await withAdOrigins(command, await command(path==='/leads'?'chat:list':'chat:board',query))}
    }
  }
  const messageFields=z.object({title:z.string().trim().min(1).max(120),category:z.string().trim().min(1).max(40),body:z.string().trim().min(1).max(4000)}).strict()
  if(path==='/messages'&&request.method==='GET')return {status:200,data:await command('messages',z.object({search:z.string().trim().max(100).default(''),category:z.string().max(40).default(''),archived:z.enum(['true','false']).default('false').transform(v=>v==='true'),page:z.coerce.number().int().min(1).max(100000).default(1)}).strict().parse(Object.fromEntries(url.searchParams)))}
  if(path==='/messages'&&request.method==='POST')return {status:201,data:await command('message_create',{...messageFields.parse(await readBody()),key:z.uuid().parse(request.headers['idempotency-key'])})}
  const message=/^\/messages\/([^/]+)$/.exec(path)
  if(message&&request.method==='PATCH')return {status:200,data:await command('message_update',{id:z.uuid().parse(message[1]),...messageFields.partial().extend({revision:z.number().int().nonnegative(),archived:z.boolean().optional()}).strict().refine(v=>Object.keys(v).length>1).parse(await readBody())})}
  if(path==='/tasks'&&request.method==='GET')return {status:200,data:await command('tasks',z.object({view:z.enum(['pending','today','overdue','completed']).default('pending'),owner:z.enum(['all','mine','unassigned']).default('all'),leadId:z.uuid().optional(),search:z.string().trim().max(100).default(''),page:z.coerce.number().int().min(1).max(100000).default(1)}).strict().parse(Object.fromEntries(url.searchParams)))}
  if(path==='/tasks'&&request.method==='POST')return {status:201,data:await command('task_create',{...z.object({leadId:z.uuid(),title:z.string().trim().min(1).max(500),dueAt:z.iso.datetime({offset:true}).nullable()}).strict().parse(await readBody()),key:z.uuid().parse(request.headers['idempotency-key'])})}
  const task=/^\/tasks\/([^/]+)$/.exec(path)
  if(task&&request.method==='GET')return {status:200,data:await command('delivery:followup',{id:z.uuid().parse(task[1])})}
  if(task&&request.method==='PATCH')return {status:200,data:await command('task_update',{id:z.uuid().parse(task[1]),...z.object({revision:z.number().int().nonnegative(),title:z.string().trim().min(1).max(500).optional(),dueAt:z.iso.datetime({offset:true}).nullable().optional(),status:z.enum(['pending','completed']).optional()}).strict().refine(v=>Object.keys(v).length>1).parse(await readBody())})}
  if(request.method==='GET'&&path==='/stats')return {status:200,data:await command('stats',statsFilter.parse(Object.fromEntries(url.searchParams)))}
  if(request.method==='GET'&&path==='/options'){
    const query=filters.parse(Object.fromEntries(url.searchParams))
    const data=await command('options',query)
    try { return {status:200,data:{...(data as object), adSummary:await command('ad_summary',{})}} }
    catch { return {status:200,data} }
  }
  if(request.method==='GET'&&['/leads','/board','/summary'].includes(path)){
    const data=await command(path==='/leads'?'list':path.slice(1),filters.parse(Object.fromEntries(url.searchParams)))
    return {status:200,data:path==='/summary'?data:await withAdOrigins(command, data)}
  }
  if(request.method==='POST'&&path==='/leads')return {status:201,data:await command('create',{...createLead.parse(await readBody()),key:z.uuid().parse(request.headers['idempotency-key'])})}
  if(request.method==='POST'&&path==='/bulk')return {status:200,data:await command('bulk',{...bulk.parse(await readBody()),key:z.uuid().parse(request.headers['idempotency-key'])})}
  const match=/^\/leads\/([^/]+)(?:\/(notes|history))?$/.exec(path)
  if(!match)throw new ApiError(404,'Operación no encontrada.')
  const id=z.uuid().parse(match[1])
  if(request.method==='GET'){
    const data=await command(match[2]??'detail',{id,page:filters.parse(Object.fromEntries(url.searchParams)).page})
    return {status:200,data:match[2]?data:await withAdOrigins(command, data)}
  }
  if(request.method==='PATCH'&&!match[2])return {status:200,data:await command('update',{id,...crmUpdate.parse(await readBody())})}
  if(request.method==='POST'&&match[2]==='notes')return {status:201,data:await command('note',{id,key:z.uuid().parse(request.headers['idempotency-key']),...z.object({body:z.string().trim().min(1).max(4000)}).strict().parse(await readBody())})}
  throw new ApiError(405,'Método no permitido.')
}
