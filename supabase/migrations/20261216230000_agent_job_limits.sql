-- Phase 2 upgrade. Disable all teams until the operator provisions lanes and opts in again.
-- Retain the history of legacy jobs. Never infer the missing offer or start time.
delete from koi_private.agent_job_enabled;
alter table koi_private.agent_job_enabled add column daily_limit int not null default 10 check(daily_limit between 1 and 100);
alter table koi_private.agent_jobs
 add column claimed_at timestamptz,
 add column renewals int not null default 0 check(renewals between 0 and 2),
 add column cancelled_at timestamptz,
 add column stop_state text check(stop_state in ('needs_human_review','cancelled'));
update koi_private.prospect_candidates c set lease_until=clock_timestamp()
 from koi_private.agent_jobs b where b.workspace_id=c.workspace_id and b.target=c.id
 and c.agent=b.holder and c.lease_until=b.deadline;
update koi_private.agent_jobs set holder=null,deadline=null,stop_state='needs_human_review' where not finished;
alter table koi_private.agent_jobs add constraint job_deadline_limit
 check (deadline is null or (claimed_at is not null and deadline<=claimed_at+interval '90 minutes'));
drop index koi_private.agent_routine;
-- Grandfather pre-upgrade duplicates for audit only. Enqueue also checks historical rows.
create unique index agent_target_day on koi_private.agent_jobs(workspace_id,run_day,(payload->>'kind'),target)
 where target is not null and payload?'offer';
create unique index agent_batch_day on koi_private.agent_jobs(workspace_id,run_day,(payload->>'kind'),(payload->>'niche'),(payload->>'country'))
 where target is null and payload?'offer';
create index agent_live on koi_private.agent_jobs(holder,deadline) where holder is not null;

-- Assignment is an additional restriction, never a replacement for an MCP scope.
create table koi_private.agent_job_lanes(
 agent uuid references koi_private.prospect_agents on delete cascade,
 kind text, niche text, country text, offer text check(offer in ('A','B')),
 primary key(agent,kind,niche,country,offer)
);
create table koi_private.agent_job_reads(
 job_id uuid references koi_private.agent_jobs, epoch int, agent uuid, candidate uuid,
 revision int not null, observed_at timestamptz not null default clock_timestamp(),
 primary key(job_id,epoch,agent,candidate)
);
alter table koi_private.agent_job_lanes enable row level security;
alter table koi_private.agent_job_reads enable row level security;
revoke all on koi_private.agent_job_lanes,koi_private.agent_job_reads from public,anon,authenticated;

create function koi_private.job_assigned(credential uuid,p jsonb) returns boolean
language sql volatile set search_path=pg_catalog as $$
 select exists(select from koi_private.agent_job_lanes l where l.agent=credential
  and l.kind=p->>'kind' and l.niche=p->>'niche' and l.country=p->>'country' and l.offer=p->>'offer' for share)
$$;
create function koi_private.job_matches(profile jsonb,p jsonb) returns boolean
language sql immutable set search_path=pg_catalog as $$
 select coalesce(lower(replace(trim(profile->>'category'),' ','-'))=p->>'niche'
  and upper(trim(profile->>'country'))=p->>'country' and profile->>'offer'=p->>'offer',false)
$$;
revoke all on function koi_private.job_assigned(uuid,jsonb),koi_private.job_matches(jsonb,jsonb) from public,anon,authenticated;

-- Expiry is computed even when nobody polls. ready_at already includes retry delay.
create or replace function koi_private.job_info(j koi_private.agent_jobs, viewer uuid) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('id',j.id,'payload',j.payload,'day',j.run_day,'epoch',j.epoch,
  'status',case when j.stop_state is not null then j.stop_state when j.finished then 'completed'
            when j.target is not null and not exists(select from koi_private.prospect_candidates x
             where x.workspace_id=j.workspace_id and x.id=j.target and not x.blocked) then 'failed'
            when j.deadline>statement_timestamp() then 'leased'
            when j.epoch=3 then 'failed' else 'queued' end,
  'mine',coalesce(j.holder=viewer and j.deadline>statement_timestamp(),false),
  'deadline',j.deadline,'renewals',j.renewals,'max_deadline',j.claimed_at+interval '90 minutes','refs',j.refs,'retry_at',case when j.stop_state is null and not j.finished and j.epoch<3 then j.ready_at end)
$$;
revoke all on function koi_private.job_info(koi_private.agent_jobs,uuid) from public,anon,authenticated;

create or replace function koi_private.check_job(p jsonb) returns void language plpgsql set search_path=pg_catalog as $$
declare targeted boolean; sources jsonb:=p->'allowed_sources';
begin
 targeted:=p->>'kind' in ('enrich_prospect','draft_prospect','review_prospect');
 if (jsonb_typeof(p)='object'
  and (targeted or p->>'kind' in ('research_prospects','report_daily'))
  and jsonb_typeof(p->'niche')='string' and length(p->>'niche')<=80
  and (p->>'niche') collate "C" ~ '^[a-z]{2,40}(-[a-z]{2,40}){0,3}$'
  and (p->>'country') collate "C" ~ '^[A-Z]{2}$'
  and p->>'offer' in ('A','B') and sources @> '["radar"]'
  and jsonb_typeof(p->'count')='number' and (p->>'count')::int between 1 and 20
  and p @> '{"budget":0,"send":false}'
  and jsonb_typeof(sources)='array' and jsonb_array_length(sources) between 1 and 3
  and not exists(select from jsonb_array_elements(sources) s where s.value not in ('"radar"','"public_web"','"official_registry"'))
  and jsonb_array_length(sources)=(select count(distinct value) from jsonb_array_elements(sources))
  and p-array['kind','niche','country','offer','count','allowed_sources','budget','send','prospect_id']='{}'
  and case when targeted then p->>'count'='1' and (p->>'prospect_id')::uuid is not null
           else not p?'prospect_id' end) is not true then raise sqlstate '22023'; end if;
end $$;
revoke all on function koi_private.check_job(jsonb) from public,anon,authenticated;

create or replace function public.koi_agent_command(capability text,tool_name text,args jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
 a koi_private.prospect_agents; j koi_private.agent_jobs; e koi_private.agent_job_events;
 c koi_private.prospect_candidates; w uuid; admin boolean; enabled boolean;
 rid uuid; hash_in bytea; p jsonb:=args->'payload'; item jsonb; extra text[];
 day_key date; result jsonb; until_at timestamptz; rev int; t timestamptz;
begin
 if tool_name not like 'jobs.%' and tool_name<>'scopes'
    and not (tool_name in ('prospects','observe','draft') and args ?| array['job_id','epoch']) then
  -- Standalone Radar claim must not silently extend an active job reservation.
  if tool_name in ('claim','observe','draft','outcome') then
   select g.workspace_id into w from koi_private.prospect_agents g where g.user_id=auth.uid()
    and g.fingerprint=sha256(convert_to(capability,'UTF8')) and not g.revoked and g.expires>clock_timestamp()
    and tool_name=any(g.scopes) for share;
   if not found then raise sqlstate '42501'; end if;
   perform pg_advisory_xact_lock(hashtextextended(w::text,19));
   if exists(select from koi_private.agent_jobs b where b.workspace_id=w and b.target=(args->>'id')::uuid
    and b.deadline>clock_timestamp()) then raise sqlstate 'PT409'; end if;
  end if;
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
 if (tool_name in ('jobs.renew','jobs.complete') or args?'job_id') and ('jobs.claim'=any(a.scopes)) is not true
  then raise sqlstate '42501'; end if;
 if jsonb_typeof(args) is distinct from 'object' or octet_length(args::text)>16384 then raise sqlstate '22023'; end if;
 -- Only record a returned Radar revision, never accept a client-supplied proof.
 if tool_name in ('prospects','observe','draft') then
  if (tool_name='prospects' and args-array['id','job_id','epoch']<>'{}') or jsonb_typeof(args->'epoch') is distinct from 'number'
    or (args->>'id')::uuid is null then raise sqlstate '22023'; end if;
  select * into j from koi_private.agent_jobs where workspace_id=w and id=(args->>'job_id')::uuid for share;
  if not found or j.holder is distinct from a.id or j.epoch is distinct from (args->>'epoch')::int
    or j.deadline<=clock_timestamp() or not koi_private.job_assigned(a.id,j.payload)
    or (j.target is not null and j.target<>(args->>'id')::uuid) then raise sqlstate '42501'; end if;
  if tool_name<>'prospects' then
   if j.target is null or tool_name<>(case j.payload->>'kind' when 'enrich_prospect' then 'observe'
      when 'draft_prospect' then 'draft' else '' end) then raise sqlstate '42501'; end if;
   perform pg_advisory_xact_lock(hashtextextended(w::text,19));
   select * into c from koi_private.prospect_candidates where workspace_id=w and id=j.target for update;
   if not found or c.agent is distinct from a.id or c.lease_until is distinct from j.deadline
      or j.deadline<=clock_timestamp() or not koi_private.job_matches(c.profile,j.payload) then raise sqlstate 'PT409'; end if;
   -- Do not count re-submitting an unchanged prior result as new work. Keep exact retries idempotent.
   if not exists(select from koi_private.prospect_calls where agent=a.id and request_id=(args->>'request_id')::uuid)
    and ((tool_name='draft' and trim(args->>'body')=c.flow#>>'{draft,body}')
      or (tool_name='observe' and trim(args->>'observation')=trim(c.profile->>'observation')
          and trim(args->>'evidence')=trim(c.profile->>'evidence'))) then raise sqlstate 'PT409'; end if;
   -- Include the job and epoch in Radar's own request fingerprint.
   return koi_private.radar_command(capability,tool_name,args);
  end if;
  result:=koi_private.radar_command(capability,'prospects',args-array['job_id','epoch']);
  if jsonb_array_length(result)=1 and result#>>'{0,blocked}'='false' then
   insert into koi_private.agent_job_reads(job_id,epoch,agent,candidate,revision)
    values(j.id,j.epoch,a.id,(result#>>'{0,id}')::uuid,(result#>>'{0,revision}')::int)
    on conflict(job_id,epoch,agent,candidate) do update set revision=excluded.revision,observed_at=clock_timestamp();
  end if;
  return result;
 end if;
 if tool_name='jobs.list' then
  if args-array['status','offset']<>'{}' or
   (args?'status' and (args->>'status' in ('queued','leased','failed','completed','cancelled','needs_human_review')) is not true) or
   (args?'offset' and (jsonb_typeof(args->'offset')='number' and (args->>'offset')::int between 0 and 1000000) is not true)
  then raise sqlstate '22023'; end if;
  select coalesce(jsonb_agg(q.info),'[]') into result from (
   select koi_private.job_info(b,a.id) info from koi_private.agent_jobs b where b.workspace_id=w
   and koi_private.job_assigned(a.id,b.payload)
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
  if tool_name<>'jobs.enqueue' and not koi_private.job_assigned(a.id,j.payload) then raise sqlstate '42501'; end if;
  if tool_name in ('jobs.claim','jobs.renew') and
    (j.epoch<>e.epoch or j.holder is distinct from a.id or j.deadline<=clock_timestamp()) then raise sqlstate 'PT409'; end if;
 elsif tool_name='jobs.enqueue' then
  if args-array['request_id','payload']<>'{}' then raise sqlstate '22023'; end if;
  perform koi_private.check_job(p);
  if p?'prospect_id' and not exists(select from koi_private.prospect_candidates where workspace_id=w
    and id=(p->>'prospect_id')::uuid and not blocked and koi_private.job_matches(profile,p)) then raise sqlstate '42501'; end if;
  -- Serialize admission only. Consumers still use SKIP LOCKED.
  perform pg_advisory_xact_lock(hashtextextended(w::text,47));
  day_key:=(clock_timestamp() at time zone 'America/Argentina/Buenos_Aires')::date;
  select b.* into j from koi_private.agent_jobs b where b.workspace_id=w and b.run_day=day_key
   and b.payload->>'kind'=p->>'kind' and b.target is not distinct from (p->>'prospect_id')::uuid
   and (b.target is not null or (b.payload->>'niche'=p->>'niche' and b.payload->>'country'=p->>'country'))
   order by b.created_at limit 1;
  if not found then
   if (select count(*) from koi_private.agent_jobs where workspace_id=w and run_day=day_key)
    >=(select daily_limit from koi_private.agent_job_enabled where workspace_id=w) then raise sqlstate 'PT409'; end if;
   insert into koi_private.agent_jobs(workspace_id,run_day,payload,target)
    values(w,day_key,p,(p->>'prospect_id')::uuid) returning * into j;
  end if;
  if j.payload<>p then raise sqlstate 'PT409'; end if;
 elsif tool_name='jobs.claim' then
  if args-array['request_id','id','kind','niche','country','offer']<>'{}' or (args?'id' and (args->>'id')::uuid is null)
    or (args?'kind' and (args->>'kind' in ('research_prospects','enrich_prospect','draft_prospect','review_prospect','report_daily')) is not true)
  then raise sqlstate '22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended(a.id::text,48));
  select b.* into j from koi_private.agent_jobs b where b.workspace_id=w and not b.finished and b.stop_state is null
   and not exists(select from koi_private.agent_jobs live where live.holder=a.id and live.deadline>clock_timestamp())
   and b.epoch<3 and b.ready_at<=statement_timestamp()
   and koi_private.job_assigned(a.id,b.payload)
   and (b.payload @> (args-array['request_id','id']))
   and (case b.payload->>'kind' when 'draft_prospect' then 'draft'
         when 'enrich_prospect' then 'observe' else 'prospects' end)=any(a.scopes)
   and (not args?'kind' or b.payload->>'kind'=args->>'kind') and (not args?'id' or b.id=(args->>'id')::uuid)
   and (b.target is null or ('claim'=any(a.scopes) and exists(select from koi_private.prospect_candidates x
    where x.workspace_id=w and x.id=b.target and not x.blocked and koi_private.job_matches(x.profile,b.payload) and (x.lease_until is null or x.lease_until<=statement_timestamp()))))
   order by b.ready_at,b.id limit 1 for update of b skip locked;
  if found then
   if j.target is not null then
    perform pg_advisory_xact_lock(hashtextextended(w::text,19));
    select * into c from koi_private.prospect_candidates where workspace_id=w and id=j.target for update;
    if not found or c.blocked or not koi_private.job_matches(c.profile,j.payload) or c.lease_until>clock_timestamp() then raise sqlstate 'PT409'; end if;
    result:=koi_private.radar_command(capability,'claim',jsonb_build_object('id',c.id,'request_id',gen_random_uuid(),'revision',c.revision));
    until_at:=(result->>'until')::timestamptz;
   else until_at:=clock_timestamp()+interval '30 minutes'; end if;
   update koi_private.agent_jobs set holder=a.id,epoch=epoch+1,deadline=until_at,claimed_at=clock_timestamp(),renewals=0,
    ready_at=until_at+interval '5 minutes'*(epoch+1)
    where id=j.id returning * into j;
  end if;
 else
  extra:=case tool_name when 'jobs.fail' then array['reason'] when 'jobs.complete' then array['refs']
    when 'jobs.release' then '{}'::text[] when 'jobs.renew' then '{}'::text[] end;
  if extra is null or args-array['id','request_id','epoch']-extra<>'{}' or jsonb_typeof(args->'epoch') is distinct from 'number'
   then raise sqlstate '22023'; end if;
  if tool_name='jobs.renew' then perform pg_advisory_xact_lock(hashtextextended(a.id::text,48)); end if;
  select * into j from koi_private.agent_jobs where workspace_id=w and id=(args->>'id')::uuid for update;
  if not found or j.holder is distinct from a.id or j.epoch is distinct from (args->>'epoch')::int
    or j.deadline<=clock_timestamp() then raise sqlstate 'PT409'; end if;
  if not koi_private.job_assigned(a.id,j.payload) then raise sqlstate '42501'; end if;
  if tool_name='jobs.renew' and j.renewals>=2 then raise sqlstate 'PT409'; end if;
  if j.target is not null then
   if ('claim'=any(a.scopes)) is not true then raise sqlstate '42501'; end if;
   perform pg_advisory_xact_lock(hashtextextended(w::text,19));
   select * into c from koi_private.prospect_candidates where workspace_id=w and id=j.target for update;
   if c.agent is distinct from a.id or c.lease_until is distinct from j.deadline or
    ((c.blocked or not koi_private.job_matches(c.profile,j.payload)) and tool_name in ('jobs.complete','jobs.renew')) then raise sqlstate 'PT409'; end if;
  end if;
  if tool_name='jobs.fail' and (args->>'reason' in ('unavailable','invalid_source','blocked','timeout','needs_human_review')) is not true
   then raise sqlstate '22023'; end if;
  if tool_name='jobs.complete' then
   if (jsonb_typeof(args->'refs')='array' and jsonb_array_length(args->'refs') between
     1 and (j.payload->>'count')::int
     and jsonb_array_length(args->'refs')=(select count(distinct (value->>'prospect_id')::uuid) from jsonb_array_elements(args->'refs'))) is not true
    then raise sqlstate '22023'; end if;
   perform pg_advisory_xact_lock(hashtextextended(w::text,19));
   for item in select value from jsonb_array_elements(args->'refs') order by value->>'prospect_id' loop
    perform 1 from koi_private.prospect_candidates x where x.workspace_id=w and x.id=(item->>'prospect_id')::uuid for share;
    if (jsonb_typeof(item)='object' and item-array['prospect_id','revision','evidence']='{}'
      and jsonb_typeof(item->'revision')='number'
      and (j.target is null or j.target=(item->>'prospect_id')::uuid)
      and exists(select from koi_private.prospect_candidates x where x.workspace_id=w and not x.blocked
       and x.id=(item->>'prospect_id')::uuid and x.revision=(item->>'revision')::int
       and koi_private.job_matches(x.profile,j.payload)
       and case when j.payload->>'kind' in ('enrich_prospect','draft_prospect') then exists(
         select from koi_private.prospect_calls pc
         join koi_private.prospect_events pe on pe.workspace_id=pc.workspace_id and pe.candidate=pc.candidate
           and pe.actor=pc.actor and pe.action=pc.tool and pe.revision=x.revision-1
         where pc.workspace_id=w and pc.agent=a.id and pc.actor=a.user_id and pc.candidate=x.id
          and pc.tool=case j.payload->>'kind' when 'enrich_prospect' then 'observe' else 'draft' end
          and pc.tool=any(a.scopes) and pc.occurred>j.claimed_at and pe.occurred>j.claimed_at
          and pc.result->>'revision'=x.revision::text)
        else 'prospects'=any(a.scopes) and item->>'evidence'='source' and exists(
         select from koi_private.agent_job_reads r where r.job_id=j.id and r.epoch=j.epoch
         and r.agent=a.id and r.candidate=x.id and r.revision=x.revision and r.observed_at>j.claimed_at) end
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
  until_at:=case when tool_name='jobs.renew' then least(t+interval '30 minutes',j.claimed_at+interval '90 minutes') end;
  if j.target is not null then
   update koi_private.prospect_candidates set lease_until=coalesce(until_at,t) where workspace_id=w and id=j.target;
  end if;
  update koi_private.agent_jobs set renewals=renewals+(tool_name='jobs.renew')::int,holder=case when until_at is not null then a.id end,deadline=until_at,
   stop_state=case when args->>'reason' in ('needs_human_review','blocked') then 'needs_human_review' end,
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


-- Manual operator stop only. No new public RPC or agent scope.
create function koi_private.cancel_agent_job(team uuid,job uuid) returns void
language plpgsql security invoker set search_path=pg_catalog as $$
declare j koi_private.agent_jobs;
begin
 select * into j from koi_private.agent_jobs where workspace_id=team and id=job for update;
 if not found or j.finished then raise sqlstate 'PT409'; end if;
 if j.target is not null then
  perform pg_advisory_xact_lock(hashtextextended(team::text,19));
  update koi_private.prospect_candidates set lease_until=clock_timestamp() where workspace_id=team
   and id=j.target and agent=j.holder and lease_until=j.deadline;
 end if;
 update koi_private.agent_jobs set holder=null,deadline=null,stop_state='cancelled',cancelled_at=clock_timestamp() where id=job;
end $$;
revoke all on function koi_private.cancel_agent_job(uuid,uuid) from public,anon,authenticated;
