-- A privileged operator enables a workspace by inserting its id. Empty on install.
create table koi_private.agent_job_enabled(workspace_id uuid primary key references public.koi_workspaces);
create table koi_private.agent_jobs(
 id uuid primary key default gen_random_uuid(),
 workspace_id uuid not null references public.koi_workspaces,
 run_day date not null default (clock_timestamp() at time zone 'America/Argentina/Buenos_Aires')::date,
 payload jsonb not null,
 target uuid,
 created_at timestamptz not null default clock_timestamp(),
 ready_at timestamptz not null default clock_timestamp(),
 epoch int not null default 0 check(epoch between 0 and 3),
 holder uuid,
 deadline timestamptz,
 finished boolean not null default false,
 refs jsonb,
 -- A queued task must never prevent Radar withdrawing an untouched batch.
 check ((holder is null) = (deadline is null)),
 check (not finished or (holder is null and refs is not null))
);
create unique index agent_routine on koi_private.agent_jobs
 (workspace_id,run_day,(payload->>'kind'),(payload->>'niche'),target) nulls not distinct;
create index agent_ready on koi_private.agent_jobs(workspace_id,ready_at,id) where not finished and epoch<3;
-- Append-only receipts. No raw request, contact fields, arbitrary messages or credentials.
create table koi_private.agent_job_events(
 workspace_id uuid not null, actor uuid not null, agent uuid not null, op text not null,
 request_id uuid not null, digest bytea not null, job_id uuid references koi_private.agent_jobs,
 epoch int, reason text, occurred timestamptz not null default clock_timestamp(),
 primary key(agent,request_id)
);
alter table koi_private.agent_job_enabled enable row level security;
alter table koi_private.agent_jobs enable row level security;
alter table koi_private.agent_job_events enable row level security;
revoke all on koi_private.agent_job_enabled,koi_private.agent_jobs,koi_private.agent_job_events from public,anon,authenticated;

-- Expiry is computed even when nobody polls. ready_at already includes retry delay.
create function koi_private.job_info(j koi_private.agent_jobs, viewer uuid) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('id',j.id,'payload',j.payload,'day',j.run_day,'epoch',j.epoch,
  'status',case when j.finished then 'completed'
            when j.target is not null and not exists(select from koi_private.prospect_candidates x
             where x.workspace_id=j.workspace_id and x.id=j.target and not x.blocked) then 'failed'
            when j.deadline>statement_timestamp() then 'leased'
            when j.epoch=3 then 'failed' else 'queued' end,
  'mine',coalesce(j.holder=viewer and j.deadline>statement_timestamp(),false),
  'deadline',j.deadline,'refs',j.refs,'retry_at',case when not j.finished and j.epoch<3 then j.ready_at end)
$$;
revoke all on function koi_private.job_info(koi_private.agent_jobs,uuid) from public,anon,authenticated;

create function koi_private.check_job(p jsonb) returns void language plpgsql set search_path=pg_catalog as $$
declare targeted boolean; sources jsonb:=p->'allowed_sources';
begin
 targeted:=p->>'kind' in ('enrich_prospect','draft_prospect','review_prospect');
 if (jsonb_typeof(p)='object'
  and (targeted or p->>'kind' in ('research_prospects','report_daily'))
  and jsonb_typeof(p->'niche')='string' and length(p->>'niche')<=80
  and (p->>'niche') collate "C" ~ '^[a-z]{2,40}(-[a-z]{2,40}){0,3}$'
  and (p->>'country') collate "C" ~ '^[A-Z]{2}$'
  and jsonb_typeof(p->'count')='number' and (p->>'count')::int between 1 and 20
  and p @> '{"budget":0,"send":false}'
  and jsonb_typeof(sources)='array' and jsonb_array_length(sources) between 1 and 3
  and not exists(select from jsonb_array_elements(sources) s where s.value not in ('"radar"','"public_web"','"official_registry"'))
  and jsonb_array_length(sources)=(select count(distinct value) from jsonb_array_elements(sources))
  and p-array['kind','niche','country','count','allowed_sources','budget','send','prospect_id']='{}'
  and case when targeted then p->>'count'='1' and (p->>'prospect_id')::uuid is not null
           else not p?'prospect_id' end) is not true then raise sqlstate '22023'; end if;
end $$;
revoke all on function koi_private.check_job(jsonb) from public,anon,authenticated;

-- Keep the existing Radar permission checks, reservation and revision audit intact.
alter function public.koi_agent_command(text,text,jsonb) set schema koi_private;
alter function koi_private.koi_agent_command(text,text,jsonb) rename to radar_command;
revoke all on function koi_private.radar_command(text,text,jsonb) from public,anon,authenticated;

create function public.koi_agent_command(capability text,tool_name text,args jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
 a koi_private.prospect_agents; j koi_private.agent_jobs; e koi_private.agent_job_events;
 c koi_private.prospect_candidates; w uuid; admin boolean; enabled boolean;
 rid uuid; hash_in bytea; p jsonb:=args->'payload'; item jsonb; extra text[];
 result jsonb; until_at timestamptz; rev int; t timestamptz;
begin
 if tool_name not like 'jobs.%' and tool_name<>'scopes' then
  return koi_private.radar_command(capability,tool_name,args);
 end if;
 select g.* into a from koi_private.prospect_agents g join public.koi_workspace_members m using(workspace_id,user_id)
 where g.user_id=auth.uid() and g.fingerprint=sha256(convert_to(capability,'UTF8'))
 and length(capability)>=32 and not g.revoked and g.expires>clock_timestamp() for share of g,m;
 if not found then raise sqlstate '42501'; end if;
 w:=a.workspace_id;
 select role='admin' into admin from public.koi_workspace_members where workspace_id=w and user_id=a.user_id;
 perform 1 from koi_private.agent_job_enabled where workspace_id=w for share;
 enabled:=found;
 if tool_name='scopes' then
  return to_jsonb(array(select s from unnest(a.scopes) s
   where s not like 'jobs.%' or (enabled and (s<>'jobs.enqueue' or admin))));
 end if;
 if not enabled or (tool_name=any(a.scopes)) is not true or (tool_name='jobs.enqueue' and not admin)
 then raise sqlstate '42501'; end if;
 if jsonb_typeof(args) is distinct from 'object' or octet_length(args::text)>16384 then raise sqlstate '22023'; end if;
 if tool_name='jobs.list' then
  if args-array['status','offset']<>'{}' or
   (args?'status' and (args->>'status' in ('queued','leased','failed','completed')) is not true) or
   (args?'offset' and (jsonb_typeof(args->'offset')='number' and (args->>'offset')::int between 0 and 1000000) is not true)
  then raise sqlstate '22023'; end if;
  select coalesce(jsonb_agg(q.info),'[]') into result from (
   select koi_private.job_info(b,a.id) info from koi_private.agent_jobs b where b.workspace_id=w
   and (not args?'status' or koi_private.job_info(b,a.id)->>'status'=args->>'status')
   order by created_at desc,id limit 50 offset coalesce((args->>'offset')::int,0)) q;
  insert into koi_private.agent_job_events(workspace_id,actor,agent,op,request_id,digest)
   values(w,a.user_id,a.id,tool_name,gen_random_uuid(),sha256(convert_to(args::text,'UTF8')));
  return result;
 end if;
 rid:=(args->>'request_id')::uuid;
 if rid is null then raise sqlstate '22023'; end if;
 hash_in:=sha256(convert_to(args::text,'UTF8'));
 perform pg_advisory_xact_lock(hashtextextended(a.id::text||rid::text,37));
 select * into e from koi_private.agent_job_events where agent=a.id and request_id=rid;
 if found then
  if e.op<>tool_name or e.digest<>hash_in then raise sqlstate 'PT409'; end if;
  if e.job_id is null then return 'null'; end if;
  select * into j from koi_private.agent_jobs where workspace_id=w and id=e.job_id;
  if tool_name in ('jobs.claim','jobs.renew') and
    (j.epoch<>e.epoch or j.holder is distinct from a.id or j.deadline<=clock_timestamp()) then raise sqlstate 'PT409'; end if;
 elsif tool_name='jobs.enqueue' then
  if args-array['request_id','payload']<>'{}' then raise sqlstate '22023'; end if;
  perform koi_private.check_job(p);
  if p?'prospect_id' and not exists(select from koi_private.prospect_candidates where workspace_id=w
    and id=(p->>'prospect_id')::uuid and not blocked) then raise sqlstate '42501'; end if;
  insert into koi_private.agent_jobs(workspace_id,payload,target) values(w,p,(p->>'prospect_id')::uuid)
   on conflict (workspace_id,run_day,(payload->>'kind'),(payload->>'niche'),target)
   do update set payload=agent_jobs.payload returning * into j;
  if j.payload<>p then raise sqlstate 'PT409'; end if;
 elsif tool_name='jobs.claim' then
  if args-array['request_id','id','kind']<>'{}' or (args?'id' and (args->>'id')::uuid is null)
    or (args?'kind' and (args->>'kind' in ('research_prospects','enrich_prospect','draft_prospect','review_prospect','report_daily')) is not true)
  then raise sqlstate '22023'; end if;
  select b.* into j from koi_private.agent_jobs b where b.workspace_id=w and not b.finished
   and b.epoch<3 and b.ready_at<=statement_timestamp()
   and (not args?'kind' or b.payload->>'kind'=args->>'kind') and (not args?'id' or b.id=(args->>'id')::uuid)
   and (b.target is null or ('claim'=any(a.scopes) and exists(select from koi_private.prospect_candidates x
    where x.workspace_id=w and x.id=b.target and not x.blocked and (x.lease_until is null or x.lease_until<=statement_timestamp()))))
   order by b.ready_at,b.id limit 1 for update of b skip locked;
  if found then
   if j.target is not null then
    perform pg_advisory_xact_lock(hashtextextended(w::text,19));
    select * into c from koi_private.prospect_candidates where workspace_id=w and id=j.target for update;
    if not found or c.blocked or c.lease_until>clock_timestamp() then raise sqlstate 'PT409'; end if;
    result:=koi_private.radar_command(capability,'claim',jsonb_build_object('id',c.id,'request_id',gen_random_uuid(),'revision',c.revision));
    until_at:=(result->>'until')::timestamptz;
   else until_at:=clock_timestamp()+interval '30 minutes'; end if;
   update koi_private.agent_jobs set holder=a.id,epoch=epoch+1,deadline=until_at,
    ready_at=until_at+interval '5 minutes'*(epoch+1)
    where id=j.id returning * into j;
  end if;
 else
  extra:=case tool_name when 'jobs.fail' then array['reason'] when 'jobs.complete' then array['refs']
    when 'jobs.release' then '{}'::text[] when 'jobs.renew' then '{}'::text[] end;
  if extra is null or args-array['id','request_id','epoch']-extra<>'{}' or jsonb_typeof(args->'epoch') is distinct from 'number'
   then raise sqlstate '22023'; end if;
  select * into j from koi_private.agent_jobs where workspace_id=w and id=(args->>'id')::uuid for update;
  if not found or j.holder is distinct from a.id or j.epoch is distinct from (args->>'epoch')::int
    or j.deadline<=clock_timestamp() then raise sqlstate 'PT409'; end if;
  if j.target is not null then
   if ('claim'=any(a.scopes)) is not true then raise sqlstate '42501'; end if;
   perform pg_advisory_xact_lock(hashtextextended(w::text,19));
   select * into c from koi_private.prospect_candidates where workspace_id=w and id=j.target for update;
   if c.agent is distinct from a.id or c.lease_until is distinct from j.deadline or
    (c.blocked and tool_name in ('jobs.complete','jobs.renew')) then raise sqlstate 'PT409'; end if;
  end if;
  if tool_name='jobs.fail' and (args->>'reason' in ('unavailable','invalid_source','blocked','timeout')) is not true
   then raise sqlstate '22023'; end if;
  if tool_name='jobs.complete' then
   if (jsonb_typeof(args->'refs')='array' and jsonb_array_length(args->'refs') between
     (case when j.target is null then 0 else 1 end) and (j.payload->>'count')::int
     and jsonb_array_length(args->'refs')=(select count(distinct (value->>'prospect_id')::uuid) from jsonb_array_elements(args->'refs'))) is not true
    then raise sqlstate '22023'; end if;
   for item in select value from jsonb_array_elements(args->'refs') loop
    if (jsonb_typeof(item)='object' and item-array['prospect_id','revision','evidence']='{}'
      and jsonb_typeof(item->'revision')='number'
      and (j.target is null or j.target=(item->>'prospect_id')::uuid)
      and exists(select from koi_private.prospect_candidates x where x.workspace_id=w and not x.blocked
       and x.id=(item->>'prospect_id')::uuid and x.revision=(item->>'revision')::int
       and case item->>'evidence' when 'source' then nullif(trim(x.profile->>'source'),'') is not null
        when 'observation' then nullif(trim(x.profile->>'evidence'),'') is not null and x.profile?'observation'
        when 'draft' then x.flow?'draft' else false end)
      and case j.payload->>'kind' when 'enrich_prospect' then item->>'evidence'='observation'
        when 'draft_prospect' then item->>'evidence'='draft' else true end) is not true
    then raise sqlstate '22023'; end if;
   end loop;
  end if;
  t:=clock_timestamp();
  if t>=j.deadline then raise sqlstate 'PT409'; end if;
  until_at:=case when tool_name='jobs.renew' then t+interval '30 minutes' end;
  if j.target is not null then
   update koi_private.prospect_candidates set lease_until=coalesce(until_at,t) where workspace_id=w and id=j.target;
  end if;
  update koi_private.agent_jobs set holder=case when until_at is not null then a.id end,deadline=until_at,
   ready_at=coalesce(until_at,t)+interval '5 minutes'*epoch,finished=tool_name='jobs.complete',refs=args->'refs'
   where id=j.id returning * into j;
 end if;
 if e.request_id is null then
  insert into koi_private.agent_job_events(workspace_id,actor,agent,op,request_id,digest,job_id,epoch,reason)
   values(w,a.user_id,a.id,tool_name,rid,hash_in,j.id,j.epoch,args->>'reason');
 end if;
 if j.id is null then return 'null'; end if;
 result:=koi_private.job_info(j,a.id);
 if j.target is not null and tool_name in ('jobs.claim','jobs.renew') then
  if (result->>'status')<>'leased' then raise sqlstate 'PT409'; end if;
  select revision into rev from koi_private.prospect_candidates where workspace_id=w and id=j.target;
  result:=result||jsonb_build_object('revision',rev);
 end if;
 return result;
end $$;
revoke all on function public.koi_agent_command(text,text,jsonb) from public,anon;
grant execute on function public.koi_agent_command(text,text,jsonb) to authenticated;

-- OAuth remains admin-only. Existing grants receive no new scopes.
create or replace function public.koi_mcp_consent(op text,p jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
 w uuid; actor uuid:=auth.uid(); agent_id uuid; code text; granted text[];
begin
 select workspace_id into w from public.koi_workspace_members where user_id=actor and role='admin';
 if w is null then raise sqlstate '42501';end if;
 if op='list' then
  return (select coalesce(jsonb_agg(jsonb_build_object('id',a.id,'client',s.client_id,'scopes',a.scopes,'expires',s.session_deadline)),'[]')
   from koi_private.prospect_agents a join koi_private.mcp_sessions s on s.agent=a.id
   where a.user_id=actor and a.workspace_id=w and not a.revoked and s.session_deadline>now() and s.code_digest is null);
 elsif op='revoke' then
  update koi_private.prospect_agents set revoked=true where workspace_id=w and user_id=actor and id=(p->>'id')::uuid;
  return 'true';
 elsif op<>'grant' or octet_length(p::text)>8192 or coalesce(p->>'challenge','') !~ '^[A-Za-z0-9_-]{43}$' then raise sqlstate '22023';
 end if;
 granted:=array(select distinct jsonb_array_elements_text(p->'scopes'));
 if coalesce(cardinality(granted),0)=0 or array_position(granted,null) is not null or not granted <@
  array['leads','prospects','activity','followups','gift','duplicates','claim','observe','draft','propose','outcome','tasks','agenda','deliveries','projects','inbox','outbound','metrics','pipeline','message_detail','finance','jobs.enqueue','jobs.list','jobs.claim','jobs.renew','jobs.release','jobs.complete','jobs.fail'] then raise sqlstate '42501'; end if;
 if exists(select from unnest(granted) s where s like 'jobs.%') and not exists(select from koi_private.agent_job_enabled where workspace_id=w) then raise sqlstate '42501'; end if;
 code:=gen_random_uuid()::text||gen_random_uuid()::text;
 insert into koi_private.prospect_agents(workspace_id,user_id,fingerprint,scopes,expires)
  values(w,actor,sha256(convert_to(gen_random_uuid()::text,'UTF8')),granted,now()) returning id into agent_id;
 insert into koi_private.mcp_sessions values(agent_id,p->>'client',p->>'resource',p->>'redirect',p->>'challenge',
  sha256(convert_to(code,'UTF8')),now()+interval '90 seconds',null,now()+interval '7 days');
 return jsonb_build_object('code',code);
end $$;
revoke all on function public.koi_mcp_consent(text,jsonb) from public,anon;
grant execute on function public.koi_mcp_consent(text,jsonb) to authenticated;
