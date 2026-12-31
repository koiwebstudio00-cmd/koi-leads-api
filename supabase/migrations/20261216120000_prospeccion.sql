-- Applied atomically by schema-migrations. Only the bounded RPC is exposed.
create table koi_private.prospect_batches(
 workspace_id uuid references public.koi_workspaces, digest text, actor uuid not null,
 imported_at timestamptz default now(), payload jsonb not null, report jsonb not null,
 primary key(workspace_id,digest)
);
create table koi_private.prospect_candidates(
 workspace_id uuid references public.koi_workspaces, id uuid default gen_random_uuid(),
 batch text not null, created timestamptz default now(), revision int default 1,
 profile jsonb not null, blocked boolean not null default false,
 lead uuid, flow jsonb not null default '{}', primary key(workspace_id,id),
 foreign key(workspace_id,lead) references public.koi_leads(workspace_id,id)
);
create table koi_private.prospect_channels(
 workspace_id uuid, identity_key text check(length(identity_key)<=600), candidate uuid not null,
 primary key(workspace_id,identity_key),
 foreign key(workspace_id,candidate) references koi_private.prospect_candidates
);
create table koi_private.prospect_optouts(
 workspace_id uuid references public.koi_workspaces, identity_key text, primary key(workspace_id,identity_key)
);
alter table koi_private.prospect_optouts enable row level security;
revoke all on koi_private.prospect_optouts from public,anon,authenticated;
create table koi_private.prospect_events(
 workspace_id uuid, candidate uuid, actor uuid, action text, revision int, detail jsonb, occurred timestamptz default now(),
 primary key(workspace_id,candidate,revision)
);
create table koi_private.prospect_policy(
 workspace_id uuid primary key references public.koi_workspaces, enabled boolean default true,
 per_item numeric default 0.18, per_batch numeric default 1.20, max_jobs int default 20
);
alter table koi_private.prospect_batches enable row level security;
alter table koi_private.prospect_candidates enable row level security;
alter table koi_private.prospect_channels enable row level security;
alter table koi_private.prospect_events enable row level security;
alter table koi_private.prospect_policy enable row level security;
revoke all on koi_private.prospect_batches,koi_private.prospect_channels,koi_private.prospect_events,
 koi_private.prospect_candidates,koi_private.prospect_policy from public,anon,authenticated;

create table koi_private.prospect_media(
 workspace_id uuid, candidate uuid, spec jsonb not null, artifact jsonb, lease uuid,
 primary key(workspace_id,candidate),foreign key(workspace_id,candidate) references koi_private.prospect_candidates
);
alter table koi_private.prospect_media enable row level security;
revoke all on koi_private.prospect_media from public,anon,authenticated;

create function public.koi_prospect(op text,p jsonb) returns jsonb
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
    phone_no:=regexp_replace(r->>'phone','[ +().-]','','g');
    if phone_no !~ '^[1-9][0-9]{9,14}$' then phone_no:=null; end if;
    mail:=lower(trim(r->>'email'));
    if mail !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then mail:=null; end if;
    personal:=coalesce(r->>'personal'='true',false) and coalesce(split_part(mail,'@',1),'') not in
     ('info','ventas','contacto','hola','admin','recepcion','reservas','soporte','office','contact','sales');
    if not personal then r:=r||'{"personal":false}'; end if;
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
     when c.id is not null and c.profile @> r and (not stop or c.blocked) then 'duplicate'
     else 'enrich' end;
    if stop then
     insert into koi_private.prospect_optouts select w,k from unnest(keys) k on conflict do nothing;
    end if;
    if stop or kind='conflict' then
     update koi_private.prospect_candidates set blocked=true,revision=revision+1,
       flow=(flow-'approval'-'share')||'{"paused":true}' where workspace_id=w and id=any(ids) and not blocked;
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
  f:=(f-'approval'-'share')||'{"paused":true}';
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
 elsif op='interest' and c.lead is not null and not f?'job' then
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
revoke all on function public.koi_prospect(text,jsonb) from public,anon;
grant execute on function public.koi_prospect(text,jsonb) to authenticated;

create unique index prospect_share on koi_private.prospect_candidates((flow->>'share')) where flow?'share';
create function public.koi_prospect_demo(ticket uuid) returns jsonb
language sql security definer set search_path=pg_catalog as $$
 update koi_private.prospect_candidates set flow=jsonb_set(flow,'{views}',to_jsonb((flow->>'views')::int+1))
 where flow?'share' and flow->>'share'=ticket::text and not blocked and flow->>'job'='approved'
 and (flow->>'expires')::timestamptz>now() and (flow->>'views')::int<30
 returning (select m.artifact-'prompt' from koi_private.prospect_media m where m.candidate=prospect_candidates.id and m.workspace_id=prospect_candidates.workspace_id)
$$;
revoke all on function public.koi_prospect_demo(uuid) from public;
grant execute on function public.koi_prospect_demo(uuid) to anon,authenticated;

-- A reply stops follow-ups. Only a human can confirm positive intent.
create function koi_private.prospect_reply() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare lid uuid;
begin
 if new.historical then return new; end if;
 if tg_table_name='chat_messages' then

  select lead_id into lid from public.koi_conversations where workspace_id=new.workspace_id and id=new.conversation_id;
 else
  select lead_id into lid from public.koi_inbox_conversations where workspace_id=new.workspace_id and id=new.conversation_id;
 end if;
 update koi_private.prospect_candidates set revision=revision+1,
 flow=(flow-'approval'-'draft')||jsonb_build_object('paused',true,'reply',coalesce(flow->>'reply','other'))
 where workspace_id=new.workspace_id and lead=lid and created<=new.sent_at and (not flow?'paused' or flow?'approval' or flow?'draft');
 return new;
end $$;
revoke all on function koi_private.prospect_reply() from public,anon,authenticated;
create trigger prospect_chat_reply after insert on koi_private.chat_messages for each row when(new.direction='in') execute function koi_private.prospect_reply();
create trigger prospect_inbox_reply after insert on koi_private.inbox_messages for each row when(new.direction='in') execute function koi_private.prospect_reply();

create function koi_private.prospect_followup_close() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if old.flow?'followup' and (new.blocked or new.flow?'paused' or old.flow->>'step' is distinct from new.flow->>'step') then
  update public.koi_followups set status='completed' where workspace_id=old.workspace_id
   and id=(old.flow->>'followup')::uuid and lead_id=old.lead and status='pending';
 end if;
 return new;
end $$;
revoke all on function koi_private.prospect_followup_close() from public,anon,authenticated;
create trigger prospect_close after update on koi_private.prospect_candidates for each row execute function koi_private.prospect_followup_close();
