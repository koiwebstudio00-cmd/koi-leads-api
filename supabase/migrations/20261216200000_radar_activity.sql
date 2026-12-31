-- Surface active assignments and a bounded, workspace-scoped history without
-- exposing agent credentials, messages, delivery tokens or artifact contents.
alter function public.koi_prospect(text,jsonb) rename to prospect_before_activity;
alter function public.prospect_before_activity(text,jsonb) set schema koi_private;
revoke all on function koi_private.prospect_before_activity(text,jsonb) from public,anon,authenticated;

create function public.koi_prospect(op text,p jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
 w uuid; result jsonb; target uuid;
begin
 if op not in ('list','history') then
   return koi_private.prospect_before_activity(op,p);
 end if;
 select workspace_id into strict w from public.koi_workspace_members where user_id=auth.uid();
 if op='history' then
   target:=(p->>'id')::uuid;
   return (select coalesce(jsonb_agg(t order by revision desc),'[]') from (
     select e.revision,e.occurred,e.action,e.detail->>'job' as job
     from koi_private.prospect_events e where workspace_id=w and candidate=target
     order by revision desc limit 30
   ) t);
 end if;
 result:=koi_private.prospect_before_activity(op,p);
 return jsonb_set(result,'{items}',(
   select coalesce(jsonb_agg(i.item||jsonb_strip_nulls(jsonb_build_object(
     'reservedUntil',case when not c.blocked and c.lease_until>now() then c.lease_until end,
     'website',coalesce(c.profile->>'website',c.profile->>'web')
   )) order by i.n),'[]')
   from jsonb_array_elements(result->'items') with ordinality i(item,n)
   join koi_private.prospect_candidates c on c.workspace_id=w and c.id=(i.item->>'id')::uuid
 ));
exception when no_data_found or too_many_rows then raise sqlstate '42501';
end $$;
revoke all on function public.koi_prospect(text,jsonb) from public,anon;
grant execute on function public.koi_prospect(text,jsonb) to authenticated;
