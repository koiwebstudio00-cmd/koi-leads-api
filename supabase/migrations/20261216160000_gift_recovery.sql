-- A separate process can drain the persisted queue after an API restart.
-- Only jobs requested by current members of this machine's workspace are visible.
create function koi_private.prospect_worker(op text,p jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "request.jwt.claim.sub"='' as $$
declare w uuid; actor uuid; result jsonb;
begin
 select workspace_id into w from koi_private.machine_bindings where role_name=session_user and kind='worker';
 if w is null then raise sqlstate '42501'; end if;
 if op='next' then
  select jsonb_build_object('id',c.id,'revision',c.revision) into result
  from koi_private.prospect_candidates c
  where c.workspace_id=w and not c.blocked and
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
