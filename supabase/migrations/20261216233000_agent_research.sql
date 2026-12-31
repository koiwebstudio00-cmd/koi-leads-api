-- Source receipts contain no raw contact details. A rejected match never identifies an existing record.
create table koi_private.agent_findings(
 job_id uuid references koi_private.agent_jobs, epoch int not null, agent uuid not null,
 request_id uuid not null, candidate uuid, revision int, source_digest bytea not null,
 outcome text not null check(outcome in ('new','enriched','skipped')),
 created_at timestamptz not null default clock_timestamp(),
 primary key(agent,request_id), unique(job_id,candidate)
);
alter table koi_private.agent_findings enable row level security;
revoke all on koi_private.agent_findings from public,anon,authenticated;

-- Business destinations only. Never resolve or download submitted URLs.
create function koi_private.business_channel(k text,v text) returns text
language plpgsql immutable strict set search_path=pg_catalog as $$
declare s text:=lower(trim(v)); host text;
begin
 if length(s)>500 or k<>'phone' and s ~ '[[:space:][:cntrl:]]' then return null; end if;
 if k='phone' then
  s:=regexp_replace(v,'[ +().-]','','g');
  if s ~ '^[1-9][0-9]{9,14}$' then return s; end if;
 elsif k='email' then
  if s ~ '^[^@]+@[a-z0-9.-]+[.][a-z]{2,}$' then return s; end if;
 else
  s:=regexp_replace(regexp_replace(s,'^(https?://)?(www[.])?',''),'[?#].*$','');
  s:=rtrim(s,'/');
  if k='website' then
   host:=split_part(s,'/',1);
   if host ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]{2,63}$'
    and host !~ '(^|[.])(internal|local|localhost|instagram[.]com|linkedin[.]com|youtube[.]com|youtu[.]be)$'
    then return 'https://'||host; end if;
  elsif k='instagram' then
   s:=regexp_replace(s,'^(instagram[.]com/|@)','');
   if s ~ '^[a-z0-9_][a-z0-9._]{0,29}$' and s not in ('p','reel','reels','explore','stories','accounts') then return s; end if;
  elsif k='linkedin' and s ~ '^linkedin[.]com/company/[a-z0-9_-]{1,120}$' then return s;
  elsif k='youtube' and s ~ '^youtube[.]com/@[a-z0-9_.-]{2,100}$' then return s;
  end if;
 end if;
 return null;
end $$;
revoke all on function koi_private.business_channel(text,text) from public,anon,authenticated;

create function koi_private.business_keys(p jsonb) returns text[]
language sql immutable set search_path=pg_catalog as $$
 select array_remove(array_agg(k||':'||koi_private.business_channel(k,p->>k)),null)
 from unnest(array['website','instagram','linkedin','youtube','email','phone']) k
$$;
revoke all on function koi_private.business_keys(jsonb) from public,anon,authenticated;

create function koi_private.business_conflict(w uuid,p jsonb) returns boolean
language sql stable set search_path=pg_catalog as $$
 with keys as (select koi_private.business_keys(p) ids)
 select exists(select from koi_private.prospect_optouts,keys where workspace_id=w and identity_key=any(ids))
  or exists(select from public.koi_suppressions,keys where workspace_id=w and 'phone:'||phone=any(ids))
  or exists(select from public.koi_leads l,keys where l.workspace_id=w and
    (lower(trim(l.company))=lower(trim(p->>'company')) or lower(trim(l.name))=lower(trim(p->>'company'))
     or 'phone:'||l.phone=any(ids) or 'email:'||lower(trim(l.email))=any(ids)
     or koi_private.business_keys(l.extra) && ids))
$$;
revoke all on function koi_private.business_conflict(uuid,jsonb) from public,anon,authenticated;

create function koi_private.submit_business(j koi_private.agent_jobs,a koi_private.prospect_agents,b jsonb,rid uuid)
returns jsonb language plpgsql set search_path=pg_catalog as $$
declare
 w uuid:=j.workspace_id; c koi_private.prospect_candidates; ch jsonb:='{}'; p jsonb; k text; v text; normalized text;
 link text:=b->>'source_url'; matches boolean:=false; ids uuid[]; keys text[]; outcome text:='skipped';
 ref uuid; rev int; label text:=trim(b->>'company'); fingerprint bytea;
begin
 if (jsonb_typeof(b)='object' and b-array['company','country','category','offer','channels','source_url']='{}'
   and jsonb_typeof(b->'company')='string' and length(label) between 2 and 120 and label !~ '[@[:cntrl:]]'
   and b->>'category'=j.payload->>'niche' and b->>'offer'=j.payload->>'offer' and b->>'country'=j.payload->>'country'
   and jsonb_typeof(b->'channels')='object'
   and (b->'channels')-array['website','instagram','linkedin','youtube','phone','email']='{}'
   and length(link)<=500 and link ~* '^https://[a-z0-9.-]+(/[a-z0-9@._/-]*)?$'
   and link !~ '[.][.]' and link !~* '/(login|auth|reset|token|invite)(/|$)') is not true
 then raise sqlstate '22023'; end if;
 for k,v in select key,value from jsonb_each_text(b->'channels') loop
  normalized:=koi_private.business_channel(k,v);
  if jsonb_typeof(b->'channels'->k)<>'string' or normalized is null or length(v)>250 or v ~ '[?#]'
    or (k='email' and split_part(normalized,'@',1) not in ('info','ventas','contacto','hola','reservas','office','contact','sales'))
    or (k='website' and v !~* '^(https?://)?[a-z0-9.-]+/?$')
  then raise sqlstate '22023'; end if;
  ch:=ch||jsonb_build_object(k,normalized);
  if k not in ('email','phone') and normalized=koi_private.business_channel(k,link)
    and (k<>'instagram' or link ~* '^https://(www[.])?instagram[.]com/') then matches:=true; end if;
 end loop;
 if not matches then raise sqlstate '22023'; end if;
 p:=ch||jsonb_build_object('name',label,'company',label,'source',link,'category',b->>'category',
    'country',b->>'country','offer',b->>'offer','personal',false,'verified',false,'consent','unknown');
 keys:=koi_private.business_keys(ch);
 fingerprint:=sha256(convert_to(link,'UTF8'));
 if (select count(*) from koi_private.agent_findings where job_id=j.id and candidate is not null)>=(j.payload->>'count')::int
   or (select count(*) from koi_private.agent_findings where job_id=j.id)>=60 then raise sqlstate 'PT409'; end if;
 select array_agg(distinct x.id) into ids from koi_private.prospect_candidates x where x.workspace_id=w and
  (koi_private.business_keys(x.profile) && keys or lower(trim(x.profile->>'company'))=lower(label)
    or lower(trim(x.profile->>'name'))=lower(label)
    or exists(select from koi_private.prospect_channels pc where pc.workspace_id=w and pc.candidate=x.id and pc.identity_key=any(keys)));
 if not koi_private.business_conflict(w,p) then
  if ids is null then
   insert into koi_private.prospect_candidates(workspace_id,batch,profile)
    values(w,'research-'||j.id::text,p) returning id,revision into ref,rev;
   outcome:='new';
  elsif cardinality(ids)=1 and array['claim','observe'] <@ a.scopes then
   select * into c from koi_private.prospect_candidates where workspace_id=w and id=ids[1] for update;
   -- Only add a previously absent, sourced public destination. Never merge by name alone,
   -- overwrite a claimed field, change a verified identity or revive a stopped workflow.
   if not c.blocked and c.lead is null and c.flow='{}' and coalesce(c.lease_until,'-infinity')<=clock_timestamp()
    and c.profile->>'verified'='false' and c.profile->>'personal'='false'
    and coalesce(c.profile->>'consent','unknown')='unknown' and not c.profile?'do_not_contact'
    and lower(trim(c.profile->>'company'))=lower(label) and koi_private.job_matches(c.profile,j.payload)
    and not koi_private.business_conflict(w,c.profile)
    and not exists(select from koi_private.agent_findings where job_id=j.id and candidate=c.id)
    and exists(select from jsonb_each_text(ch) t where t.key not in ('email','phone')
       and t.value=koi_private.business_channel(t.key,c.profile->>t.key))
    and exists(select from jsonb_each_text(ch) t where t.key not in ('email','phone') and not c.profile?t.key
       and t.value=koi_private.business_channel(t.key,link))
    and not exists(select from jsonb_each_text(ch) t where (c.profile?t.key and
       koi_private.business_channel(t.key,c.profile->>t.key) is distinct from t.value)
       or (t.key in ('phone','email') and not c.profile?t.key))
   then
    update koi_private.prospect_candidates set profile=ch||profile||jsonb_build_object('business_source',link,'consent','unknown'),
     revision=revision+1 where workspace_id=w and id=c.id returning id,revision into ref,rev;
    insert into koi_private.prospect_events values(w,ref,a.user_id,'research_enrich',c.revision,jsonb_build_object('job',j.id,'epoch',j.epoch),now());
    outcome:='enriched';
   end if;
  end if;
 end if;
 if ref is not null then
  insert into koi_private.prospect_channels select w,key,ref from unnest(keys) key on conflict do nothing;
 end if;
 insert into koi_private.agent_findings(job_id,epoch,agent,request_id,candidate,revision,source_digest,outcome)
 values(j.id,j.epoch,a.id,rid,ref,rev,fingerprint,outcome);
 return jsonb_strip_nulls(jsonb_build_object('outcome',outcome,'prospect_id',ref,'revision',rev,'request_id',rid));
end $$;
revoke all on function koi_private.submit_business(koi_private.agent_jobs,koi_private.prospect_agents,jsonb,uuid) from public,anon,authenticated;

-- Preserve the phase 2 API and the pre-existing standalone propose contract.
alter function public.koi_agent_command(text,text,jsonb) set schema koi_private;
alter function koi_private.koi_agent_command(text,text,jsonb) rename to jobs_before_research;
revoke all on function koi_private.jobs_before_research(text,text,jsonb) from public,anon,authenticated;

create function public.koi_agent_command(capability text,tool_name text,args jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
 a koi_private.prospect_agents; j koi_private.agent_jobs; e koi_private.agent_job_events; f koi_private.agent_findings;
 c koi_private.prospect_candidates; w uuid; rid uuid; digest_in bytea; result jsonb; item jsonb;
 proposing boolean:=tool_name='propose'; job_target uuid;
begin
 if tool_name='jobs.enqueue' and args#>>'{payload,kind}'='research_prospects'
    and (args#>'{payload,allowed_sources}' ? 'public_web') is not true then raise sqlstate '22023'; end if;
 if tool_name not in ('propose','jobs.claim','jobs.complete') then
  return koi_private.jobs_before_research(capability,tool_name,args);
 end if;
 if jsonb_typeof(args) is distinct from 'object' or octet_length(args::text)>16384 then raise sqlstate '22023'; end if;
 select g.* into a from koi_private.prospect_agents g join public.koi_workspace_members m using(workspace_id,user_id)
  where g.user_id=auth.uid() and length(capability)>=32 and g.fingerprint=sha256(convert_to(capability,'UTF8'))
   and not g.revoked and g.expires>clock_timestamp() and tool_name=any(g.scopes) for share of g,m;
 if not found then raise sqlstate '42501'; end if;
 w:=a.workspace_id;
 if tool_name='jobs.claim' then
  result:=koi_private.jobs_before_research(capability,tool_name,args);
  if result#>>'{payload,kind}'='research_prospects' and
    (('propose'=any(a.scopes)) is not true or not result#>'{payload,allowed_sources}' ? 'public_web')
   then raise sqlstate '42501'; end if;
  return result;
 end if;
 if proposing and not args ?| array['job_id','epoch','business'] then
  if exists(select from koi_private.agent_jobs where workspace_id=w and holder=a.id and deadline>clock_timestamp()
     and payload->>'kind'='research_prospects') then raise sqlstate '42501'; end if;
  return koi_private.jobs_before_research(capability,tool_name,args);
 end if;
 job_target:=(case when proposing then args->>'job_id' else args->>'id' end)::uuid;
 if not proposing and not exists(select from koi_private.agent_jobs where workspace_id=w and id=job_target
       and payload->>'kind'='research_prospects') then
  return koi_private.jobs_before_research(capability,tool_name,args);
 end if;
 perform 1 from koi_private.agent_job_enabled where workspace_id=w for share;
 if not found or not array['jobs.claim','prospects','propose'] <@ a.scopes then raise sqlstate '42501'; end if;
 rid:=(args->>'request_id')::uuid;
 if rid is null or jsonb_typeof(args->'epoch') is distinct from 'number'
    or (proposing and args-array['request_id','job_id','epoch','business']<>'{}')
    or (not proposing and args-array['request_id','id','epoch','refs','zero']<>'{}') then raise sqlstate '22023'; end if;
 digest_in:=sha256(convert_to(args::text,'UTF8'));
 perform pg_advisory_xact_lock(hashtextextended(a.id::text||rid::text,37));
 select * into j from koi_private.agent_jobs where workspace_id=w and id=job_target for update;
 if not found or j.payload->>'kind'<>'research_prospects' or not (j.payload->'allowed_sources'?'public_web')
  or not koi_private.job_assigned(a.id,j.payload) then raise sqlstate '42501'; end if;
 select * into e from koi_private.agent_job_events where agent=a.id and request_id=rid;
 if found then
  if e.op<>tool_name or e.digest<>digest_in then raise sqlstate 'PT409'; end if;
  if not proposing and j.finished then return koi_private.job_info(j,a.id); end if;
 end if;
 if j.holder is distinct from a.id or j.epoch is distinct from (args->>'epoch')::int or j.deadline<=clock_timestamp()
  then raise sqlstate 'PT409'; end if;
 perform pg_advisory_xact_lock(hashtextextended(w::text,19));
 if proposing then
  if e.request_id is not null then
   select * into strict f from koi_private.agent_findings where agent=a.id and request_id=rid;
   return jsonb_strip_nulls(jsonb_build_object('outcome',f.outcome,'prospect_id',f.candidate,'revision',f.revision,'request_id',rid));
  end if;
  if exists(select from koi_private.prospect_calls where agent=a.id and request_id=rid) then raise sqlstate 'PT409'; end if;
  result:=koi_private.submit_business(j,a,args->'business',rid);
 else
  if jsonb_typeof(args->'refs') is distinct from 'array' then raise sqlstate '22023'; end if;
  if args->'refs'='[]' then
   if ((args->'zero')-array['reason','proposal_request_id']='{}' and args#>>'{zero,reason}'='no_new_match'
    and exists(select from koi_private.agent_findings where job_id=j.id and epoch=j.epoch and agent=a.id and outcome='skipped'
      and request_id=(args#>>'{zero,proposal_request_id}')::uuid and created_at>=j.claimed_at)
    and not exists(select from koi_private.agent_findings where job_id=j.id and candidate is not null)) is not true
    then raise sqlstate '22023'; end if;
  else
   if args?'zero' or jsonb_array_length(args->'refs')>(j.payload->>'count')::int
    or jsonb_array_length(args->'refs')<>(select count(distinct (value->>'prospect_id')::uuid) from jsonb_array_elements(args->'refs'))
    then raise sqlstate '22023'; end if;
   for item in select value from jsonb_array_elements(args->'refs') order by value->>'prospect_id' loop
    select * into c from koi_private.prospect_candidates where workspace_id=w and id=(item->>'prospect_id')::uuid for share;
    if not found or c.blocked or c.lead is not null or c.flow<>'{}' or not koi_private.job_matches(c.profile,j.payload)
      or koi_private.business_conflict(w,c.profile)
      or item<>jsonb_build_object('prospect_id',c.id,'revision',c.revision,'evidence','source')
      or not exists(select from koi_private.agent_findings where job_id=j.id and epoch=j.epoch and agent=a.id
       and candidate=c.id and revision=c.revision and created_at>=j.claimed_at
       and source_digest=sha256(convert_to(case when outcome='new' then c.profile->>'source' else c.profile->>'business_source' end,'UTF8')))
    then raise sqlstate '22023'; end if;
   end loop;
  end if;
  update koi_private.agent_jobs set holder=null,deadline=null,finished=true,refs=args->'refs'
   where id=j.id and deadline>clock_timestamp() returning * into j;
  if not found then raise sqlstate 'PT409'; end if;
  result:=koi_private.job_info(j,a.id);
 end if;
 if (proposing and j.deadline<=clock_timestamp()) or a.expires<=clock_timestamp() then raise sqlstate 'PT409'; end if;
 insert into koi_private.agent_job_events(workspace_id,actor,agent,op,request_id,digest,job_id,epoch,reason)
  values(w,a.user_id,a.id,tool_name,rid,digest_in,j.id,j.epoch,case when proposing then result->>'outcome' else args#>>'{zero,reason}' end);
 return result;
end $$;
revoke all on function public.koi_agent_command(text,text,jsonb) from public,anon;
grant execute on function public.koi_agent_command(text,text,jsonb) to authenticated;

-- Admin-only counts. No credentials, identities, destinations or raw evidence.
create function public.koi_agent_job_summary() returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare w uuid; today date:=(statement_timestamp() at time zone 'America/Argentina/Buenos_Aires')::date;
begin
 select m.workspace_id into w from public.koi_workspace_members m
 join koi_private.agent_job_enabled g using(workspace_id) where m.user_id=auth.uid() and m.role='admin';
 if not found then raise sqlstate '42501'; end if;
 return (with daily as (
  select j.id,koi_private.job_info(j,null)->>'status' state,j.refs from koi_private.agent_jobs j
  where j.workspace_id=w and j.run_day=today and j.payload->>'kind'='research_prospects'
 ), accepted as (
  select f.outcome from daily d join koi_private.agent_findings f on f.job_id=d.id
   where d.state='completed' and d.refs @> jsonb_build_array(jsonb_build_object('prospect_id',f.candidate))
 )
 select jsonb_build_object('day',today,'queued',count(*) filter(where state='queued'),
  'leased',count(*) filter(where state='leased'),'completed',count(*) filter(where state='completed'),
  'review',count(*) filter(where state in ('needs_human_review','failed')),
  'cancelled',count(*) filter(where state='cancelled'),
  'new', (select count(*) from accepted where outcome='new'),
  'enriched',(select count(*) from accepted where outcome='enriched')) from daily);
end $$;
revoke all on function public.koi_agent_job_summary() from public,anon;
grant execute on function public.koi_agent_job_summary() to authenticated;
