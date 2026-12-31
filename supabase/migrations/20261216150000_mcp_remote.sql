-- Short lived, resource-bound capabilities. Only fingerprints persist.
create table koi_private.mcp_sessions(
 agent uuid primary key references koi_private.prospect_agents on delete cascade,
 client_id text not null, resource text not null, redirect_uri text not null,
 challenge text not null, code_digest bytea unique, code_deadline timestamptz not null,
 refresh_digest bytea unique, session_deadline timestamptz not null
);
alter table koi_private.mcp_sessions enable row level security;
revoke all on koi_private.mcp_sessions from public,anon,authenticated;

create function public.koi_mcp_consent(op text,p jsonb) returns jsonb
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
  array['leads','prospects','activity','followups','gift','duplicates','claim','observe','draft','propose','outcome','tasks','agenda','deliveries','projects','inbox','outbound','metrics','pipeline','message_detail','finance'] then raise sqlstate '42501'; end if;
 code:=gen_random_uuid()::text||gen_random_uuid()::text;
 insert into koi_private.prospect_agents(workspace_id,user_id,fingerprint,scopes,expires)
  values(w,actor,sha256(convert_to(gen_random_uuid()::text,'UTF8')),granted,now()) returning id into agent_id;
 insert into koi_private.mcp_sessions values(agent_id,p->>'client',p->>'resource',p->>'redirect',p->>'challenge',
  sha256(convert_to(code,'UTF8')),now()+interval '90 seconds',null,now()+interval '7 days');
 return jsonb_build_object('code',code);
end $$;
revoke all on function public.koi_mcp_consent(text,jsonb) from public,anon;
grant execute on function public.koi_mcp_consent(text,jsonb) to authenticated;

create function public.koi_mcp_exchange(p jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
 s koi_private.mcp_sessions; token text; refresh text; granted text[];
begin
 if p->>'grant_type'='authorization_code' and p->>'code_verifier' ~ '^[a-zA-Z0-9~._-]{43,128}$' then
  select * into s from koi_private.mcp_sessions where code_digest=sha256(convert_to(p->>'code','UTF8'))
   and code_deadline>now() and redirect_uri=p->>'redirect_uri'
   and challenge=rtrim(translate(encode(sha256(convert_to(p->>'code_verifier','UTF8')),'base64'),'+/','-_'),'=') for update;
 elsif p->>'grant_type'='refresh_token' then
  select * into s from koi_private.mcp_sessions where refresh_digest=sha256(convert_to(p->>'refresh_token','UTF8')) for update;
 end if;
 if s.agent is null or s.session_deadline<=now() or s.resource is distinct from p->>'resource' or s.client_id is distinct from p->>'client_id' then raise sqlstate '42501'; end if;
 token:='km_'||gen_random_uuid()::text||gen_random_uuid()::text;
 refresh:='kr_'||gen_random_uuid()::text||gen_random_uuid()::text;
 update koi_private.prospect_agents a set fingerprint=sha256(convert_to(token,'UTF8')),expires=least(s.session_deadline,now()+interval '15 minutes')
  where a.id=s.agent and not revoked and exists(select from public.koi_workspace_members m where m.workspace_id=a.workspace_id and m.user_id=a.user_id and m.role='admin')
  returning scopes into granted;
 if not found then raise sqlstate '42501'; end if;
 update koi_private.mcp_sessions set code_digest=null,refresh_digest=sha256(convert_to(refresh,'UTF8')) where agent=s.agent;
 return jsonb_build_object('access_token',token,'token_type','Bearer','refresh_token',refresh,'expires_in',900,'scope',array_to_string(granted,' '));
end $$;
revoke all on function public.koi_mcp_exchange(jsonb) from public;
grant execute on function public.koi_mcp_exchange(jsonb) to anon;

-- Restore the prior claim automatically on exit. The caller can never choose a user ID.
create function public.koi_mcp_remote(bearer text,audience text,tool_name text,args jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "request.jwt.claim.sub"='' as $$
declare actor uuid;
begin
 select a.user_id into actor from koi_private.prospect_agents a join koi_private.mcp_sessions s on s.agent=a.id
 join public.koi_workspace_members m on m.workspace_id=a.workspace_id and m.user_id=a.user_id
 where m.role='admin' and not a.revoked and a.expires>now() and s.session_deadline>now()
 and s.resource=audience and a.fingerprint=sha256(convert_to(bearer,'UTF8')) for share of a,m;
 if actor is null or octet_length(args::text)>16384 then raise sqlstate '42501'; end if;
 perform set_config('request.jwt.claim.sub',actor::text,true);
 return public.koi_agent_command(bearer,tool_name,args);
end $$;
revoke all on function public.koi_mcp_remote(text,text,text,jsonb) from public;
grant execute on function public.koi_mcp_remote(text,text,text,jsonb) to anon;
