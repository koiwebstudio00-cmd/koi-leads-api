-- Reconcile installations whose ledger already records earlier Radar/MCP bodies.
-- Keep policy overrides and immutable intake reports. Apply as a single transaction.
alter table koi_private.prospect_policy alter column per_item set default 0.18,
 alter column per_batch set default 1.20, alter column max_jobs set default 20;
create or replace function koi_private.koi_prospect(op text,p jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public,koi_private as $$
declare
 job_data jsonb; w uuid; u uuid:=auth.uid(); r jsonb; keys text[]; ids uuid[]; leads uuid[]; target uuid;
 c koi_private.prospect_candidates; pol koi_private.prospect_policy;
 phone_no text; mail text; dest text; channel text; stop boolean; personal boolean;
 kind text; report jsonb:='[]'; hash text; n int:=0; f jsonb; amount numeric; msg text;
 today date:=(now() at time zone 'America/Argentina/Buenos_Aires')::date;
begin
 select workspace_id into strict w from public.koi_workspace_members where user_id=u;
 if octet_length(p::text)>12000000 then raise sqlstate '22023'; end if;
 if op='meetings' then
  return (select coalesce(jsonb_agg(t),'[]') from (
    select id,title,starts_at from koi_private.delivery_items di
    where workspace_id=w and di.kind='meeting' and status='scheduled'
      and starts_at between now()-interval '90 days' and now()+interval '180 days'
    order by starts_at desc limit 250
  ) t);
 end if;
 if op='metrics' then
  with stats as (
   select x.id,x.lead,x.flow,l.stage,mt.id as meeting from koi_private.prospect_candidates x
   left join public.koi_leads l on l.workspace_id=w and l.id=x.lead and l.deleted_at is null
   left join koi_private.delivery_items mt on mt.id=(x.flow->>'meeting')::uuid and mt.workspace_id=w and mt.kind='meeting'
   where x.workspace_id=w
  )
  select jsonb_build_object('contacted',count(*) filter(where flow?'step'),
    'replies',count(*) filter(where flow?'step' and flow?'reply'),
    'positive',count(*) filter(where flow->>'reply'='positive'),
    'meetings',count(distinct meeting),'booked',count(*) filter(where flow?'step' and meeting is not null),
    'proposals',count(distinct lead) filter(where stage='proposal'),
    'won',count(distinct lead) filter(where stage='won'),
    'converted',count(*) filter(where flow?'step' and stage='won'),
    'apiCost',case when not exists(select from stats where (flow->>'reserved')::numeric>0 and
       (flow->>'actual' is null or (flow->>'reserved')::numeric>(flow->>'estimate')::numeric))
       then coalesce(sum((flow->>'actual')::numeric),0) end,
    'revenue',case when exists(select from koi_private.finance_owners where workspace_id=w and user_id=u)
       then (select coalesce(jsonb_agg(t),'[]') from (
         select fm.currency,sum(fm.amount)::text as total from koi_private.finance_movements fm
         where fm.workspace_id=w and fm.type='income' and fm.status='settled'
         and exists(select from koi_private.client_contacts cc join stats st on st.lead=cc.lead_id and st.stage='won'
          where cc.workspace_id=w and cc.client_id=fm.client_id and fm.settled_on>=(cc.converted_at at time zone 'America/Argentina/Buenos_Aires')::date)
         group by fm.currency
       ) t) end) into r from stats;
  return r;
 end if;
 if op='summary' then
  return (select jsonb_build_object(
   'newToday',count(*) filter(where (created at time zone 'America/Argentina/Buenos_Aires')::date=today),
   'ready',count(*) filter(where not blocked and flow->>'job' in ('approved','ready')),
   'pending',count(*) filter(where not blocked and flow?'draft' and not flow?'approval'),
   'meetings',(select count(*) from koi_private.delivery_items di where workspace_id=w and di.kind='meeting' and status='scheduled'
    and (starts_at at time zone 'America/Argentina/Buenos_Aires')::date=today))
   from koi_private.prospect_candidates where workspace_id=w);
 end if;
 if op='list' then
  return (select jsonb_build_object('items',coalesce(jsonb_agg(jsonb_build_object(
   'id',a.id,'revision',a.revision,'created',a.created,'profile',(select jsonb_object_agg(key,value) from jsonb_each(a.profile)
    where key in ('name','company','category','country','product','score','source','offer','observation','evidence',
    'email','phone','instagram','linkedin','channel','verified','personal')),
   'blocked',a.blocked,'lead',a.lead,'flow',a.flow-'inputs','stage',l.stage)
   order by a.created desc,a.id),'[]'),
   'newToday',count(*) filter(where (a.created at time zone 'America/Argentina/Buenos_Aires')::date=today),
   'meetings',(select count(*) from koi_private.delivery_items di where workspace_id=w and di.kind='meeting' and status='scheduled'
     and (starts_at at time zone 'America/Argentina/Buenos_Aires')::date=today))
   from koi_private.prospect_candidates a left join public.koi_leads l on l.workspace_id=w and l.id=a.lead and l.deleted_at is null
   where a.workspace_id=w);
 end if;
 perform pg_advisory_xact_lock(hashtextextended(w::text,19));
 if op in ('preview','commit') then
  if coalesce(jsonb_array_length(p->'rows'),0) not between 1 and 2000 then raise sqlstate '22023'; end if;
  hash:=encode(sha256(convert_to((p->'rows')::text,'UTF8')),'hex');
  select b.report into r from koi_private.prospect_batches b where b.workspace_id=w and b.digest=hash;
  if found then return r||'{"replay":true}'; end if;
  -- Execute identical reconciliation for both paths. Preview rolls back its subtransaction.
  begin
   for r in select value from jsonb_array_elements(p->'rows') loop
    n:=n+1;
    if jsonb_typeof(r)<>'object' or exists(select from jsonb_each(r) where key in
     ('name','email','phone','company','source','channel','offer','score','verified','personal','category','product',
      'country','observation','instagram','linkedin','do_not_contact','consent','source_id') and jsonb_typeof(value) in ('object','array'))
    then raise sqlstate '22023'; end if;
    select coalesce(jsonb_object_agg(key,case when key='evidence' then to_jsonb(value#>>'{}') else value end),'{}') into r from jsonb_each(r)
      where value not in ('null','""','[]','{}');
    -- Imported identity hints are not a human confirmation. Keep the raw batch for audit.
    r:=(r-'verified_by'-'verified_at'-'verified')||'{"verified":false}';
    if r?'consent' then
     r:=jsonb_set(r,'{consent}',to_jsonb(lower(regexp_replace(r->>'consent','^[[:space:]]+|[[:space:]]+$','','g'))));
    end if;
    phone_no:=regexp_replace(r->>'phone','[ +().-]','','g');
    if phone_no !~ '^[1-9][0-9]{9,14}$' then phone_no:=null; end if;
    mail:=lower(trim(r->>'email'));
    if mail !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then mail:=null; end if;
    personal:=coalesce(lower(trim(r->>'personal'))='true',false) and coalesce(split_part(mail,'@',1),'') not in
     ('info','ventas','contacto','hola','admin','recepcion','reservas','soporte','office','contact','sales');
    r:=r||jsonb_build_object('personal',personal);
    if r?'instagram' then
     r:=jsonb_set(r,'{instagram}',to_jsonb(lower(regexp_replace(regexp_replace(trim(r->>'instagram'),'^((https?://)?(www[.])?instagram[.]com/|@)','','i'),'[/?#].*$',''))));
     if r->>'instagram' !~ '^[a-z0-9._]{1,30}$' then r:=r-'instagram'; end if;
    end if;
    if r?'linkedin' then
     r:=jsonb_set(r,'{linkedin}',to_jsonb(lower(regexp_replace(regexp_replace(trim(r->>'linkedin'),'^(https?://)?(www[.])?','','i'),'[?#].*$',''))));
     if r->>'linkedin' !~ '^linkedin[.]com/in/[^/]+/?$' then r:=r-'linkedin'; end if;
    end if;
    stop:=lower(coalesce(r->>'do_not_contact','false')) not in ('false','0','no') or coalesce(r->>'consent'='denied',false);
    keys:=array_remove(array['phone:'||phone_no,'email:'||mail,
     'source:'||jsonb_build_array(r->>'source',r->>'source_id')::text || case when r?'source_id' then '' end,
     'linkedin:'||lower(rtrim(r->>'linkedin','/')),'instagram:'||lower(ltrim(r->>'instagram','@'))],null);
    if jsonb_typeof(r->'identifiers')='array' then
     keys:=keys||array(select distinct lower(trim(value)) from jsonb_array_elements_text(r->'identifiers')
      where lower(trim(value)) ~ '^(email:[^@ ]+@[^@ ]+[.][^@ ]+|phone:[1-9][0-9]{9,14}|linkedin:linkedin[.]com/in/[a-z0-9_-]+)$' and length(value)<300);
    end if;
    select array_agg(distinct candidate) into ids from koi_private.prospect_channels where workspace_id=w and identity_key=any(keys);
    select array_agg(id) into leads from public.koi_leads where workspace_id=w and ('phone:'||phone=any(keys) or 'email:'||lower(email)=any(keys));
    select * into c from koi_private.prospect_candidates where workspace_id=w and id=ids[1];
    stop:=stop or exists(select from koi_private.prospect_optouts where workspace_id=w and identity_key=any(keys))
      or exists(select from public.koi_suppressions where workspace_id=w and ('phone:'||phone)=any(keys))
      or exists(select from public.koi_leads where workspace_id=w and id=any(leads) and (consent='denied' or deleted_at is not null));
    r:=(r-'phone'-'email')||jsonb_strip_nulls(jsonb_build_object('phone',phone_no,'email',mail));
    kind:=case
     when exists(select from public.koi_leads where workspace_id=w and id=any(leads) and
       ((name<>'' and lower(name)<>lower(r->>'name')) or (email<>'' and lower(email)<>mail) or phone<>phone_no))
      or (ids is not null and c.profile->>'company'<>r->>'company' and not (c.profile->>'email'=mail or c.profile->>'phone'=phone_no) is true)
      or cardinality(ids)>1 or cardinality(leads)>1 or
      ((ids is not null or leads is not null) and (not personal or r?'instagram' and exists(
       select from koi_private.prospect_channels where workspace_id=w and identity_key='instagram:'||lower(ltrim(r->>'instagram','@')))))
      or c.id is not null and (c.profile->>'personal' is distinct from 'true' or c.lead<>leads[1]
        or c.profile->>'channel'<>r->>'channel'
        or c.profile->>'name'<>r->>'name' or c.profile->>'email'<>mail or c.profile->>'phone'<>phone_no)
      then 'conflict'
     when cardinality(keys)=0 or not (r ?| array['name','company']) or not r?'source'
      or not (r ?| array['email','phone','linkedin','instagram','website']) then 'discard'
     when c.id is null and leads is null then 'new'
     when c.id is not null and c.profile @> (r-'verified') and (not stop or c.blocked) then 'duplicate'
     else 'enrich' end;
    if stop then
     insert into koi_private.prospect_optouts select w,k from unnest(keys) k on conflict do nothing;
    end if;
    if stop or kind='conflict' then
     update koi_private.prospect_candidates set blocked=true,revision=revision+1,
       flow=(flow-'approval'-'draft'-'share')||'{"paused":true}'||
       case when flow?'job' then '{"job":"cancelled"}'::jsonb else '{}'::jsonb end where workspace_id=w and id=any(ids) and not blocked;
    end if;
    if kind in ('new','enrich') then
     if c.id is null then
      insert into koi_private.prospect_candidates(workspace_id,batch,profile,blocked,lead)
       values(w,hash,r,stop,leads[1]) returning id into target;
     else
      target:=c.id;
      update koi_private.prospect_candidates set profile=r||profile,lead=coalesce(lead,leads[1]),flow=flow-'approval'-'draft',blocked=blocked or stop,revision=revision+1
       where workspace_id=w and id=target;
     end if;
     insert into koi_private.prospect_channels select w,k,target from unnest(keys) k on conflict do nothing;
    end if;
    report:=report||jsonb_build_object('row',n,'kind',kind,'blocked',stop or kind='conflict' or coalesce(c.blocked,false));
   end loop;
   if op='preview' then raise sqlstate 'P9001'; end if;
  exception when sqlstate 'P9001' then null; end;
  r:=jsonb_build_object('rows',report,'digest',hash);
  if op='commit' then
   if p->'preview' is distinct from r then raise sqlstate 'PT409'; end if;
   insert into koi_private.prospect_batches(workspace_id,digest,actor,payload,report) values(w,hash,u,p->'rows',r);
  end if;
  return r;
 end if;
 select * into c from koi_private.prospect_candidates where workspace_id=w and id=(p->>'id')::uuid for update;
 if not found or c.revision is distinct from (p->>'revision')::int then raise sqlstate 'PT409'; end if;
 f:=c.flow; r:=c.profile; phone_no:=r->>'phone'; mail:=r->>'email';
 channel:=coalesce(r->>'channel',case when mail is not null then 'email' when phone_no is not null then 'whatsapp' end);
 dest:=case channel when 'email' then mail when 'whatsapp' then phone_no when 'linkedin' then r->>'linkedin' when 'instagram' then r->>'instagram' end;
 if op not in ('block','revoke','unshare','pause') and
   (c.blocked or exists(select from public.koi_suppressions where workspace_id=w and phone=phone_no)
    or exists(select from public.koi_leads where workspace_id=w and (id=c.lead or phone=phone_no or lower(email)=mail)
      and (consent='denied' or deleted_at is not null or id is distinct from c.lead)))
 then raise sqlstate '42501'; end if;
 if op='meeting' and c.lead is not null then
  if p->>'meeting' is null then f:=f-'meeting';
  elsif exists(select from koi_private.delivery_items di where workspace_id=w and di.kind='meeting' and id=(p->>'meeting')::uuid)
    then f:=f||jsonb_build_object('meeting',(p->>'meeting')::uuid);
  else raise sqlstate '42501'; end if;
 elsif op='verify' and p->>'confirmed'='true' and p->>'offer' in ('A','B')
   and p->>'channel' in ('email','whatsapp','instagram','linkedin')
   and length(trim(p->>'observation')) between 1 and 300 and length(trim(p->>'evidence')) between 1 and 500
   and (p->>'channel'<>'email' or split_part(mail,'@',1) not in ('info','ventas','contacto','hola','admin','recepcion','reservas','soporte','office','contact','sales'))
   and not f?'step' and not f?'reply' and r ? (case when p->>'channel'='whatsapp' then 'phone' else p->>'channel' end) then
  c.profile:=r||jsonb_build_object('verified',true,'personal',true,'verified_by',u,'verified_at',now(),
   'offer',p->>'offer','channel',p->>'channel','observation',trim(p->>'observation'),'evidence',trim(p->>'evidence'));
  f:=f-'approval'-'draft';
 elsif op='block' then
  insert into koi_private.prospect_optouts select w,identity_key from koi_private.prospect_channels
    where workspace_id=w and candidate=c.id on conflict do nothing;
  c.blocked:=true;
  f:=(f-'approval'-'draft'-'share')||'{"paused":true}'||
    case when f?'job' then '{"job":"cancelled"}'::jsonb else '{}'::jsonb end;
  if phone_no is not null then
   insert into public.koi_suppressions(workspace_id,phone,reason) values(w,phone_no,'Prospección') on conflict do nothing;
  end if;
 elsif op='pause' then
  f:=(f-'approval'-'draft')||'{"paused":true,"reply":"other"}';
 elsif op='draft' then
  msg:=trim(p->>'body');
  if (f->>'due')::timestamptz>now() and not f?'paused' then raise sqlstate 'PT409'; end if;
  if coalesce(length(msg),0) not between 1 and 1000 or dest is null
   or r->>'verified' is distinct from 'true' or r->>'personal' is distinct from 'true'
   or r->>'offer' is null or r->>'offer' not in ('A','B') or not r?'observation' or not r?'evidence'
   or (f?'paused' and (not f?'share' or strpos(msg,f->>'share')=0))
   or (not f?'paused' and coalesce((f->>'step')::int,0)>=4) then raise sqlstate '22023'; end if;
  f:=(f-'approval')||jsonb_build_object('draft',jsonb_build_object('body',msg,'destination',dest,'channel',channel));
 elsif op='approve' and f?'draft' and f->'draft'=p->'draft' and f#>>'{draft,destination}'=dest and f#>>'{draft,channel}'=channel and not f?'approval' and (not f?'paused' or (f?'share' and (f->>'expires')::timestamptz>now() and (f->>'views')::int<30)) then
  if c.lead is null then
   insert into public.koi_leads(workspace_id,created_by,name,email,company,phone,source,product,extra)
   values(w,u,coalesce(r->>'name',''),coalesce(mail,''),coalesce(r->>'company',''),phone_no,r->>'source',
    case when r->>'product' in ('cubiko','zyro','toki','estudio') then r->>'product' else '' end,
    jsonb_build_object('prospect_id',c.id,'offer',r->>'offer')) returning id into c.lead;
  end if;
  f:=f||jsonb_build_object('approval',f->'draft','approvedBy',u,'approvedAt',now());
 elsif op='revoke' then f:=f-'approval';
 elsif op='record' and f?'approval' and not f?'paused' then
  n:=coalesce((f->>'step')::int,0);
  if n>=4 or (f->>'due')::timestamptz>now() then raise sqlstate 'PT409'; end if;
  f:=(f-'approval'-'draft')||jsonb_build_object('step',n+1,'first',coalesce((f->>'first')::timestamptz,now()),
   'due',coalesce((f->>'first')::timestamptz,now())+(array[2,5,9,null])[n+1]*interval '1 day');
  if n<3 then
   insert into public.koi_followups(workspace_id,lead_id,title,due_at,request_id,created_by)
    values(w,c.lead,'Prospección · Revisar día '||(array[2,5,9])[n+1],(f->>'due')::timestamptz,gen_random_uuid(),u)
    returning id into target;
   f:=f||jsonb_build_object('followup',target);
  end if;
 elsif op='interest' and c.lead is not null and not f?'job' and f->>'reply' is distinct from 'positive' then
  f:=(f-'approval'-'draft')||'{"reply":"positive","paused":true}';
 elsif op='queue' and f->>'reply'='positive' and (not f?'job' or f->>'job' in ('failed','needs_review','ready'))
    and p->>'authorized'='true' and p->>'recipe' in ('tour','coach') then
  select * into pol from koi_private.prospect_policy where workspace_id=w;
  n:=coalesce((f->>'attempt')::int,0)+1;
  amount:=case when p->>'recipe'='coach' and p->>'paid'='true' then 0.06 else 0 end;
  if amount>0 and not exists(select from public.koi_workspace_members where workspace_id=w and user_id=u and role='admin') then raise sqlstate '42501'; end if;
  if n>3 or pol.enabled=false or amount+coalesce((f->>'reserved')::numeric,0)>coalesce(pol.per_item,0.18)
   or (select count(*)>=coalesce(pol.max_jobs,20) or coalesce(sum((flow->>'reserved')::numeric),0)+coalesce((f->>'reserved')::numeric,0)+amount>coalesce(pol.per_batch,1.20)
    from koi_private.prospect_candidates where workspace_id=w and batch=c.batch and flow?'job' and id<>c.id)
   or jsonb_typeof(p->'inputs') is distinct from 'array' or jsonb_array_length(p->'inputs') not between 1 and 10
   then raise sqlstate '22023'; end if;
  insert into koi_private.prospect_media(workspace_id,candidate,spec)
   values(w,c.id,p-'id'-'revision') on conflict(workspace_id,candidate) do update set spec=excluded.spec,artifact=null,lease=null;
  f:=(f-'completed'-'error'-'started'-'usage')||jsonb_build_object('requestedBy',u,'attempt',n,'estimate',amount,'reserved',amount+coalesce((f->>'reserved')::numeric,0),
   'actual',case when amount=0 then 0 end,'job','queued','queued',clock_timestamp(),'recipe',p->>'recipe','version',2);
 elsif op='start' and (f->>'job'='queued' or (f->>'job'='processing' and (f->>'started')::timestamptz<now()-interval '3 minutes')) then
  if exists(select from koi_private.prospect_policy where workspace_id=w and not enabled) or ((f->>'estimate')::numeric>0 and not exists(select from public.koi_workspace_members where workspace_id=w and user_id=(f->>'requestedBy')::uuid and role='admin'))
    or (f->>'job'='processing' and ((f->>'estimate')::numeric>0 or coalesce((f->>'recoveries')::int,0)>=2)) then
   f:=f||'{"job":"failed","error":"Proceso interrumpido. Revisá el gasto y los permisos antes de reintentar."}';
  else
   update koi_private.prospect_media set lease=gen_random_uuid() where workspace_id=w and candidate=c.id
    returning jsonb_build_object('spec',spec,'lease',lease) into job_data;
   f:=f||jsonb_build_object('job','processing','started',clock_timestamp(),'recoveries',
     case when f->>'job'='processing' then coalesce((f->>'recoveries')::int,0)+1 else 0 end);
  end if;
 elsif op='finish' and f->>'job'='processing' then
  if not exists(select from koi_private.prospect_media where workspace_id=w and candidate=c.id and lease=(p->>'lease')::uuid) then raise sqlstate 'PT409'; end if;
  if p?'error' or exists(select from koi_private.prospect_policy where workspace_id=w and not enabled)
   or (p#>>'{artifact,recipe}') is distinct from f->>'recipe'
   or (f->>'recipe'='tour' and coalesce(p#>>'{artifact,video}','') not like 'data:video/mp4;base64,%')
   or (f->>'recipe'='coach' and coalesce(jsonb_array_length(p#>'{artifact,inputs}'),0)<>10)
  then f:=f||jsonb_build_object('job','failed','error',coalesce(left(p->>'error',250),'Revisá las fuentes autorizadas o la pausa del equipo.'));
  else
   update koi_private.prospect_media set artifact=p->'artifact',lease=null,spec='{}' where workspace_id=w and candidate=c.id;
   f:=(f-'error')||jsonb_build_object('job','needs_review','completed',clock_timestamp(),'actual',p->'actual','usage',p->'usage');
  end if;
 elsif op='artifact' and f->>'job' in ('needs_review','ready','approved') then
  return (select artifact from koi_private.prospect_media where workspace_id=w and candidate=c.id);
 elsif op='ready' and f->>'job'='needs_review' then f:=f||'{"job":"ready"}';
 elsif op='publish' and f->>'job'='ready' then
  if f->>'recipe'='coach' and not exists(select from koi_private.prospect_media m where
   m.workspace_id=w and m.candidate=c.id and jsonb_array_length(m.artifact#>'{guide,knowledge}')>0)
   then raise sqlstate '42501'; end if;
  f:=f||jsonb_build_object('job','approved','share',gen_random_uuid(),'expires',now()+interval '24 hours','views',0);
 elsif op='unshare' and f?'share' then f:=(f-'share'-'draft'-'approval')||'{"job":"ready"}';
 else raise sqlstate 'PT409'; end if;
 insert into koi_private.prospect_events values(w,c.id,u,op,c.revision,
  jsonb_build_object('draft',coalesce(f->'draft',c.flow->'draft'),'job',f->>'job','meeting',f->>'meeting','lead',c.lead),now());
 update koi_private.prospect_candidates set profile=c.profile,flow=f,revision=revision+1,lead=c.lead,blocked=c.blocked
  where workspace_id=w and id=c.id;
 return jsonb_build_object('revision',c.revision+1,'job',f->>'job')||coalesce(job_data,'{}');
exception when no_data_found or too_many_rows then raise sqlstate '42501';
end $$;
revoke all on function koi_private.koi_prospect(text,jsonb) from public,anon,authenticated;
create or replace function koi_private.agent_studio(w uuid, section text, filters jsonb) returns jsonb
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

create or replace function public.koi_agent_command(capability text,tool_name text,args jsonb) returns jsonb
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

-- Keep the eligibility test consistent for the public view and the worker.
create or replace function koi_private.radar_eligible(c koi_private.prospect_candidates) returns boolean
language sql stable set search_path=pg_catalog as $$
 select not c.blocked and c.lead is not null and exists(
   select from public.koi_leads l where l.workspace_id=c.workspace_id and l.id=c.lead
   and l.consent is distinct from 'denied' and l.deleted_at is null
   and not exists(select from public.koi_suppressions s where s.workspace_id=c.workspace_id
     and s.phone in (l.phone,c.profile->>'phone')))
 and not exists(select from public.koi_leads l where l.workspace_id=c.workspace_id and l.id<>c.lead
   and (l.phone=c.profile->>'phone' or lower(l.email)=c.profile->>'email'))
 and not exists(select from koi_private.prospect_channels ch join koi_private.prospect_optouts o using(workspace_id,identity_key)
   where ch.workspace_id=c.workspace_id and ch.candidate=c.id)
$$;
revoke all on function koi_private.radar_eligible(koi_private.prospect_candidates) from public,anon,authenticated;

-- A withdrawal persists even when the CRM entry later changes or is re-imported.
create or replace function koi_private.cancel_radar() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare lid uuid; tel text; mail text;
begin
 if tg_table_name='koi_leads' then
  if new.consent is distinct from 'denied' and new.deleted_at is null then return new; end if;
  lid:=new.id; mail:=nullif(lower(new.email),'');
 end if;
 tel:=nullif(new.phone,'');
 with stopped as (
  update koi_private.prospect_candidates c set blocked=true,revision=revision+1,
    flow=(flow-'share'-'draft'-'approval')||'{"paused":true}'||
    case when flow?'job' then '{"job":"cancelled"}'::jsonb else '{}'::jsonb end
   where c.workspace_id=new.workspace_id and not blocked and
    (c.lead=lid or c.profile->>'phone'=tel or c.profile->>'email'=mail or
     exists(select from public.koi_leads l where l.workspace_id=c.workspace_id and l.id=c.lead and l.phone=tel))
   returning c.id,c.revision,c.flow
 ), audit as (
  insert into koi_private.prospect_events
   select new.workspace_id,id,auth.uid(),'suppression',revision-1,jsonb_build_object('job',flow->>'job'),now()
   from stopped on conflict do nothing
 )
 insert into koi_private.prospect_optouts select ch.workspace_id,ch.identity_key
   from koi_private.prospect_channels ch join stopped on stopped.id=ch.candidate
   where ch.workspace_id=new.workspace_id on conflict do nothing;
 return new;
end $$;
revoke all on function koi_private.cancel_radar() from public,anon,authenticated;
create trigger radar_crm_stop after insert or update of consent,deleted_at on public.koi_leads
 for each row when (new.consent='denied' or new.deleted_at is not null) execute function koi_private.cancel_radar();
create trigger radar_phone_stop after insert or update of phone on public.koi_suppressions
 for each row execute function koi_private.cancel_radar();

-- Retire old links, approvals based only on file flags and pre-existing denials.
update koi_private.prospect_candidates c set blocked=true, revision=revision+1,
 flow=(flow-'share'-'approval'-'draft')||'{"paused":true}'||
 case when flow?'job' then '{"job":"cancelled"}'::jsonb else '{}'::jsonb end
 where not blocked and (lower(trim(profile->>'consent'))='denied'
 or exists(select from public.koi_suppressions s where s.workspace_id=c.workspace_id and s.phone=c.profile->>'phone')
 or exists(select from public.koi_leads l where l.workspace_id=c.workspace_id and
 (l.id=c.lead or l.phone=c.profile->>'phone' or lower(l.email)=c.profile->>'email') and
 (l.consent='denied' or l.deleted_at is not null)));
insert into koi_private.prospect_optouts select ch.workspace_id,ch.identity_key from koi_private.prospect_channels ch
 join koi_private.prospect_candidates c on c.workspace_id=ch.workspace_id and c.id=ch.candidate where c.blocked on conflict do nothing;
update koi_private.prospect_candidates c set revision=revision+1,profile=profile||'{"verified":false}',
 flow=flow-'approval'-'draft'
 where profile->>'verified'='true' and not exists(select from koi_private.prospect_events e
 where e.workspace_id=c.workspace_id and e.candidate=c.id and e.action='verify');
-- A separate process can drain the persisted queue after an API restart.
-- Only jobs requested by current members of this machine's workspace are visible.
create or replace function koi_private.prospect_worker(op text,p jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "request.jwt.claim.sub"='' as $$
declare w uuid; actor uuid; result jsonb;
begin
 select workspace_id into w from koi_private.machine_bindings where role_name=session_user and kind='worker';
 if w is null then raise sqlstate '42501'; end if;
 if op='next' then
  select jsonb_build_object('id',c.id,'revision',c.revision) into result
  from koi_private.prospect_candidates c
  where c.workspace_id=w and koi_private.radar_eligible(c) and
   (c.flow->>'job'='queued' or (c.flow->>'job'='processing' and (c.flow->>'started')::timestamptz<now()-interval '3 minutes'))
   and (p->>'paid'='true' or (c.flow->>'estimate')::numeric=0)
   and exists(select from public.koi_workspace_members m where m.workspace_id=w and m.user_id=(c.flow->>'requestedBy')::uuid)
  order by (c.flow->>'queued')::timestamptz limit 1;
  return result;
 end if;
 if op not in ('start','finish') or op is null then raise sqlstate '42501'; end if;
 select m.user_id into actor from koi_private.prospect_candidates c join public.koi_workspace_members m
 on m.workspace_id=w and m.user_id=(c.flow->>'requestedBy')::uuid
 where c.workspace_id=w and c.id=(p->>'id')::uuid;
 if actor is null then raise sqlstate '42501';end if;
 perform set_config('request.jwt.claim.sub',actor::text,true);
 return public.koi_prospect(op,p);
end $$;
revoke all on function koi_private.prospect_worker(text,jsonb) from public,anon,authenticated;
grant execute on function koi_private.prospect_worker(text,jsonb) to koi_campaign_worker;

-- Return only the published video or approved FAQ. Raw inputs, prompts, citations and sources stay private.
create or replace function public.koi_prospect_demo(ticket uuid) returns jsonb
language sql security definer set search_path=pg_catalog as $$
 update koi_private.prospect_candidates c set flow=jsonb_set(flow,'{views}',to_jsonb((flow->>'views')::int+1))
 from koi_private.prospect_media m
 where m.workspace_id=c.workspace_id and m.candidate=c.id and c.flow?'share' and c.flow->>'share'=ticket::text
 and koi_private.radar_eligible(c) and c.flow->>'job'='approved'
 and (c.flow->>'expires')::timestamptz>now() and (c.flow->>'views')::int<30
 returning case when m.artifact->>'recipe'='tour' then jsonb_build_object('recipe','tour','video',m.artifact->>'video')
 when jsonb_array_length(m.artifact#>'{guide,knowledge}')>0 then
 jsonb_build_object('recipe','coach','title',m.artifact->>'title','guide',jsonb_build_object('knowledge',
 (select jsonb_agg(jsonb_build_object('topic',k->>'topic','question',k->>'question','answer',k->>'answer','source',n) order by n)
 from jsonb_array_elements(m.artifact#>'{guide,knowledge}') with ordinality as cards(k,n)))) end
$$;

-- Replace grants for the same user, client and resource. Old access and refresh tokens stop together.
create function koi_private.replace_mcp_grant() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare a koi_private.prospect_agents;
begin
 select * into strict a from koi_private.prospect_agents where id=new.agent;
 perform pg_advisory_xact_lock(hashtextextended(a.user_id::text,23));
 update koi_private.prospect_agents g set revoked=true from koi_private.mcp_sessions s
 where s.agent=g.id and g.workspace_id=a.workspace_id and g.user_id=a.user_id
 and s.client_id=new.client_id and s.resource=new.resource and not g.revoked and g.id<>a.id;
 return new;
end $$;
revoke all on function koi_private.replace_mcp_grant() from public,anon,authenticated;
create trigger radar_replace_grant before insert on koi_private.mcp_sessions for each row execute function koi_private.replace_mcp_grant();

-- Versioned entry points fail closed when only the earlier filenames were recorded.
create function public.koi_radar_v2(op text,p jsonb) returns jsonb language sql security invoker set search_path=pg_catalog
 as $$ select public.koi_prospect(op,p) $$;
revoke all on function public.koi_radar_v2(text,jsonb) from public,anon;
grant execute on function public.koi_radar_v2(text,jsonb) to authenticated;
create function public.koi_demo_v2(ticket uuid) returns jsonb language sql security invoker set search_path=pg_catalog
 as $$ select public.koi_prospect_demo(ticket) $$;
revoke all on function public.koi_demo_v2(uuid) from public;
grant execute on function public.koi_demo_v2(uuid) to anon,authenticated;

-- Check configured scope reductions before using or rotating a capability.
-- No client/user metadata is returned. Revocation commits even on rejection by the gateway.
create function public.koi_mcp_current(credential text,kind text,allowed jsonb) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
declare digest bytea; a koi_private.prospect_agents; s koi_private.mcp_sessions;
begin
 if length(credential) not between 32 and 256 or jsonb_typeof(allowed) is distinct from 'array' then return false; end if;
 digest:=sha256(convert_to(credential,'UTF8'));
 select ms.* into s from koi_private.mcp_sessions ms join koi_private.prospect_agents g on g.id=ms.agent
 where case kind when 'access' then g.fingerprint=digest when 'refresh' then ms.refresh_digest=digest
 when 'code' then ms.code_digest=digest else false end;
 if not found then return false; end if;
 select * into a from koi_private.prospect_agents where id=s.agent and not revoked;
 if not found then return false; end if;
 if exists(select from jsonb_array_elements(allowed) v where v->>'id'=s.client_id
   and v->>'redirect'=s.redirect_uri and v->'scopes' @> to_jsonb(a.scopes)) then return true; end if;
 update koi_private.prospect_agents set revoked=true where id=s.agent;
 return false;
end $$;
revoke all on function public.koi_mcp_current(text,text,jsonb) from public;
grant execute on function public.koi_mcp_current(text,text,jsonb) to anon;

create function koi_private.radar_worker_v2(op text,p jsonb) returns jsonb language sql security invoker set search_path=pg_catalog
 as $$ select koi_private.prospect_worker(op,p) $$;
revoke all on function koi_private.radar_worker_v2(text,jsonb) from public,anon,authenticated;
grant execute on function koi_private.radar_worker_v2(text,jsonb) to koi_campaign_worker;

-- Installed last. No workspace data or authenticated identity needed by the startup probe.
create function public.koi_radar_schema_v2() returns boolean language sql stable security definer set search_path=pg_catalog as $$
 select to_regprocedure('public.koi_radar_v2(text,jsonb)') is not null
 and to_regprocedure('public.koi_demo_v2(uuid)') is not null
 and to_regprocedure('koi_private.radar_worker_v2(text,jsonb)') is not null
 and to_regprocedure('public.koi_mcp_current(text,text,jsonb)') is not null
 and exists(select from pg_trigger where tgname='radar_crm_stop' and tgrelid='public.koi_leads'::regclass and tgenabled='O')
 and exists(select from pg_trigger where tgname='radar_phone_stop' and tgrelid='public.koi_suppressions'::regclass and tgenabled='O')
$$;
revoke all on function public.koi_radar_schema_v2() from public;
grant execute on function public.koi_radar_schema_v2() to anon,authenticated;
