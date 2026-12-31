-- No grants provisioned. Each agent needs a separate random capability AND the user's JWT.
create table koi_private.prospect_agents(
 id uuid primary key default gen_random_uuid(), workspace_id uuid, user_id uuid,
 fingerprint bytea unique not null, scopes text[] not null default '{}', expires timestamptz not null,
 revoked boolean not null default false,
 foreign key(workspace_id,user_id) references public.koi_workspace_members on delete cascade
);
create table koi_private.prospect_calls(
 workspace_id uuid not null, agent uuid not null, actor uuid not null, tool text not null,
 request_id uuid not null, fingerprint bytea not null, candidate uuid,
 result jsonb, occurred timestamptz default now(), primary key(agent,request_id)
);
alter table koi_private.prospect_agents enable row level security;
alter table koi_private.prospect_calls enable row level security;
revoke all on koi_private.prospect_agents,koi_private.prospect_calls from public,anon,authenticated;
alter table koi_private.prospect_candidates add column agent uuid, add column lease_until timestamptz;

create function koi_private.agent_studio(w uuid, section text, filters jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
 zone_name text:=coalesce(filters->>'timezone','America/Argentina/Buenos_Aires');
 first_day date:=(filters->>'from')::date;
 last_day date:=(filters->>'to')::date;
 result jsonb; target uuid:=(filters->>'id')::uuid;
begin
 if first_day>last_day then raise sqlstate '22023'; end if;
 if section='finance' then
  return public.koi_finance_command('summary',jsonb_build_object('from',first_day,'to',last_day));
 end if;
 if section='message_detail' then
  if target is null then raise sqlstate '22023'; end if;
  select coalesce(jsonb_agg(t),'[]') into result from (
   select direction,sent_at,left(body,500) as excerpt from (
    select id,direction,sent_at,body from koi_private.inbox_messages where workspace_id=w and conversation_id=target and filters->>'channel'='inbox' and not historical
    union all
    select id,direction,sent_at,body from koi_private.chat_messages where workspace_id=w and conversation_id=target and filters->>'channel'='outbound' and not historical
   ) m where (first_day is null or sent_at>=first_day::timestamp at time zone zone_name)
    and (last_day is null or sent_at<(last_day+1)::timestamp at time zone zone_name)
   order by sent_at desc,id limit 10 offset coalesce((filters->>'offset')::int,0)
  ) t;
  return result;
 end if;
 with records(id,label,state,day,href) as (
  select i.id,l.name,case when i.last_live_inbound_at>coalesce(i.last_outbound_at,'-infinity') then 'pending' else 'answered' end,
   (m.at_time at time zone zone_name)::date,'/inbox/'||i.id
   from public.koi_inbox_conversations i join public.koi_leads l on l.workspace_id=w and l.id=i.lead_id
   cross join lateral (select max(sent_at) at_time from koi_private.inbox_messages where workspace_id=w and conversation_id=i.id
    and direction='in' and not historical and (last_day is null or sent_at<(last_day+1)::timestamp at time zone zone_name)) m
   where section='inbox' and (not filters?'platform' or i.channel=filters->>'platform') and i.workspace_id=w and not i.archived and l.deleted_at is null and m.at_time is not null
  union all
  select o.id,o.name,case when koi_private.chat_needs_reply(o.id) and not exists(select from public.koi_suppressions s where s.workspace_id=w and s.phone=o.phone)
   then 'pending' else 'answered' end,(m.at_time at time zone zone_name)::date,'/conversaciones/'||o.id
   from public.koi_conversations o cross join lateral (select max(sent_at) at_time from koi_private.chat_messages where workspace_id=w and conversation_id=o.id
    and direction='in' and not historical and (last_day is null or sent_at<(last_day+1)::timestamp at time zone zone_name)) m
   where section='outbound' and o.workspace_id=w and not o.archived and m.at_time is not null
  union all
  select id,title,case when completed_at is null then 'pending' else 'completed' end,(due_at at time zone zone_name)::date,'/tareas/hoy'
   from public.koi_tasks where section='tasks' and workspace_id=w
  union all
  select id,title,status,coalesce((starts_at at time zone zone_name)::date,due_date),case when kind='meeting' then '/agenda' else '/entregas/'||id end
   from koi_private.delivery_items where workspace_id=w and ((section='agenda' and kind='meeting') or (section='deliveries' and kind in ('task','milestone')))
  union all
  select id,name,status,deadline,'/proyectos/'||id from koi_private.studio_projects where workspace_id=w and section='projects'
  union all
  select id,name,stage,(updated_at at time zone zone_name)::date,'/contactos/'||id from public.koi_leads where workspace_id=w and section='pipeline' and deleted_at is null
  union all
  select id,'',coalesce(flow->>'reply','unconfirmed'),(created at time zone zone_name)::date,'/prospeccion' from koi_private.prospect_candidates where workspace_id=w and section='metrics'
 ), filtered as (
  select * from records where (first_day is null or day>=first_day) and (last_day is null or day<=last_day)
    and (not filters?'status' or state=filters->>'status') and (target is null or id=target)
 )
 select jsonb_build_object('total',count(*),'timezone',zone_name,'byStatus',
   (select coalesce(jsonb_object_agg(state,n),'{}') from (select state,count(*) n from filtered group by state) s),
   'items',case when filters->>'detail'='true' or target is not null then
   (select coalesce(jsonb_agg(t),'[]') from (select * from filtered order by day desc nulls last,id limit 20 offset coalesce((filters->>'offset')::int,0)) t) end)
 into result from filtered;
 return result;
end $$;
revoke all on function koi_private.agent_studio(uuid,text,jsonb) from public,anon,authenticated;

create function public.koi_agent_command(capability text,tool_name text,args jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
 a koi_private.prospect_agents; c koi_private.prospect_candidates; prev koi_private.prospect_calls;
 w uuid; rid uuid; target uuid; payload jsonb; result jsonb; fingerprint_in bytea;
 writing boolean:=tool_name in ('claim','propose','observe','outcome','draft');
begin
 select g.* into a from koi_private.prospect_agents g
 join public.koi_workspace_members m using(workspace_id,user_id)
 where g.user_id=auth.uid() and g.fingerprint=sha256(convert_to(capability,'UTF8'))
 and length(capability)>=32 and not g.revoked and g.expires>now() for share of g,m;
 if not found then raise sqlstate '42501'; end if;
 if tool_name='scopes' then return to_jsonb(a.scopes); end if;
 if (tool_name=any(a.scopes)) is not true then raise sqlstate '42501'; end if;
 w:=a.workspace_id;
 target:=(args->>'id')::uuid;
 fingerprint_in:=sha256(convert_to(args::text,'UTF8'));
 if writing then
  rid:=(args->>'request_id')::uuid;
  if rid is null then raise sqlstate '22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended(w::text,19));
  select * into prev from koi_private.prospect_calls where agent=a.id and request_id=rid;
  if found then
   if prev.fingerprint<>fingerprint_in or prev.tool<>tool_name then raise sqlstate 'PT409'; end if;
   return prev.result;
  end if;
 else rid:=gen_random_uuid(); end if;
 if tool_name in ('inbox','outbound','message_detail','tasks','projects','deliveries','agenda','pipeline','metrics','finance') then
  result:=koi_private.agent_studio(w,tool_name,args);
 elsif tool_name='leads' then
  select coalesce(jsonb_agg(t),'[]') into result from (
   select id,name,company,product,stage,revision from public.koi_leads
   where workspace_id=w and deleted_at is null and (target is null or id=target)
   and strpos(lower(name||' '||company),lower(coalesce(args->>'query','')))>0 order by id limit 20 offset coalesce((args->>'offset')::int,0)
  ) t;
 elsif tool_name='prospects' then
  select coalesce(jsonb_agg(t),'[]') into result from (
   select id,revision,blocked,profile->>'name' as name,profile->>'company' as company,profile->>'offer' as offer,
    profile->>'source' as source,profile->>'observation' as observation,lease_until,agent=a.id as mine
   from koi_private.prospect_candidates where workspace_id=w and (target is null or id=target)
   and (args->>'available' is distinct from 'true' or
    (not blocked and (lease_until is null or lease_until<=now()) and flow='{}'))
   and strpos(lower(concat_ws(' ',profile->>'name',profile->>'company')),lower(coalesce(args->>'query','')))>0 order by id limit 20 offset coalesce((args->>'offset')::int,0)
  ) t;
 elsif tool_name='followups' then
  select coalesce(jsonb_agg(t),'[]') into result from (
   select f.id,f.title,f.lead_id,f.due_at from public.koi_followups f join public.koi_leads l on l.workspace_id=w and l.id=f.lead_id
   where f.workspace_id=w and f.status='pending' and l.deleted_at is null and (target is null or f.lead_id=target)
   order by f.due_at,f.id limit 20 offset coalesce((args->>'offset')::int,0)
  ) t;
 elsif tool_name='activity' then
  select coalesce(jsonb_agg(t),'[]') into result from (
   select action,occurred,revision from koi_private.prospect_events where workspace_id=w and candidate=target
   order by revision desc limit 20 offset coalesce((args->>'offset')::int,0)
  ) t;
 elsif tool_name in ('duplicates','propose') then
  if nullif(trim(args->>'source'),'') is null or nullif(trim(args->>'name'),'') is null then raise sqlstate '22023'; end if;
  payload:=jsonb_build_object('rows',jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
   'name',args->>'name','source',args->>'source','email',args->>'email','phone',args->>'phone',
   'offer',args->>'offer','company',args->>'company','evidence',args->>'evidence','personal',false))));
  result:=public.koi_prospect('preview',payload);
  if tool_name='propose' and result#>>'{rows,0,kind}'='new' and not result?'replay' then
   result:=public.koi_prospect('commit',payload||jsonb_build_object('preview',result));
  end if;
 else
  select * into c from koi_private.prospect_candidates where workspace_id=w and id=target;
  if not found then raise sqlstate '42501'; end if;
  if tool_name='gift' then result:=jsonb_build_object('job',c.flow->>'job','recipe',c.flow->>'recipe');
  else
   if c.revision is distinct from (args->>'revision')::int or c.blocked or
     (c.lease_until>now() and c.agent<>a.id) then raise sqlstate 'PT409'; end if;
   if tool_name='claim' then
    update koi_private.prospect_candidates set agent=a.id,lease_until=now()+interval '30 minutes',revision=revision+1
     where workspace_id=w and id=target returning jsonb_build_object('revision',revision,'until',lease_until) into result;
   elsif c.agent is distinct from a.id or c.lease_until<=now() then raise sqlstate '42501';
   elsif tool_name='observe' and length(trim(args->>'observation')) between 1 and 500 and length(trim(args->>'evidence')) between 1 and 500 then
    update koi_private.prospect_candidates set revision=revision+1,flow=flow-'draft'-'approval',
     profile=profile||jsonb_build_object('observation',args->>'observation','evidence',args->>'evidence')
     where workspace_id=w and id=target returning jsonb_build_object('revision',revision) into result;
   elsif tool_name='draft' then
    result:=public.koi_prospect('draft',args);
   elsif tool_name='outcome' and args->>'outcome' in ('pause','block','interest','record') and length(trim(args->>'evidence')) between 1 and 500 then
    result:=public.koi_prospect(args->>'outcome',args);
   else raise sqlstate '42501'; end if;
   if tool_name in ('observe','claim') then
    insert into koi_private.prospect_events values(w,target,a.user_id,tool_name,c.revision,args-'request_id',now());
   elsif tool_name='outcome' then
    update koi_private.prospect_events set detail=detail||jsonb_build_object('evidence',args->>'evidence')
     where workspace_id=w and candidate=target and revision=c.revision;
   end if;
  end if;
 end if;
 insert into koi_private.prospect_calls(workspace_id,agent,actor,tool,request_id,fingerprint,candidate,result)
 values(w,a.id,a.user_id,tool_name,rid,fingerprint_in,target,case when writing then result end);
 return result;
end $$;
revoke all on function public.koi_agent_command(text,text,jsonb) from public,anon;
grant execute on function public.koi_agent_command(text,text,jsonb) to authenticated;
