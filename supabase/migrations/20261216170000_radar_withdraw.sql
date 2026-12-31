-- Preserve the immutable intake report and prevent stale confirmations from recreating a batch.
alter table koi_private.prospect_batches add column withdrawn_at timestamptz, add column withdrawn_by uuid;
create index prospect_batch_members on koi_private.prospect_candidates(workspace_id,batch);
alter function public.koi_prospect(text,jsonb) set schema koi_private;
revoke all on function koi_private.koi_prospect(text,jsonb) from public,anon,authenticated;
create function public.koi_prospect(op text,p jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
 w uuid; u uuid:=auth.uid(); d text; b koi_private.prospect_batches; n int; result jsonb;
begin
 if op not in ('preview','commit','withdraw','batches') then
   return koi_private.koi_prospect(op,p);
 end if;
 select workspace_id into strict w from public.koi_workspace_members where user_id=u;
 if op in ('batches','withdraw') and not exists(
  select from public.koi_workspace_members where user_id=u and workspace_id=w and role='admin'
 ) then raise sqlstate '42501'; end if;
 if op='batches' then
  return (select coalesce(jsonb_agg(t),'[]') from (
   select digest,imported_at,jsonb_array_length(report->'rows') as size,withdrawn_at
   from koi_private.prospect_batches where workspace_id=w order by imported_at desc,digest limit 20
  ) t);
 end if;
 perform pg_advisory_xact_lock(hashtextextended(w::text,19));
 if op in ('preview','commit') then
  result:=koi_private.koi_prospect(op,p);
  if exists(select from koi_private.prospect_batches where workspace_id=w and digest=result->>'digest' and withdrawn_at is not null) then
   if op='commit' then raise sqlstate 'PT409'; end if;
   return result||'{"withdrawn":true}'::jsonb;
  end if;
  return result;
 end if;
 d:=p->>'digest';
 select * into b from koi_private.prospect_batches where workspace_id=w and digest=d for update;
 if not found then raise sqlstate 'PT409'; end if;
 n:=jsonb_array_length(b.report->'rows');
 if b.withdrawn_at is not null then return jsonb_build_object('withdrawn',n,'replay',true); end if;
 -- Mixed imports may have enriched another batch or recorded a suppression. Never undo those.
 if exists(select from jsonb_array_elements(b.report->'rows') r where r->>'kind'<>'new' or r->>'blocked'<>'false')
 or exists(select from koi_private.prospect_candidates c where c.workspace_id=w and c.batch=d and
   (c.revision<>1 or c.flow<>'{}' or c.blocked or c.lead is not null or c.agent is not null))
 or (select count(*) from koi_private.prospect_candidates where workspace_id=w and batch=d)<>n
 then raise sqlstate 'PT409'; end if;
 delete from koi_private.prospect_channels k using koi_private.prospect_candidates c
  where k.workspace_id=w and c.workspace_id=w and c.batch=d and k.candidate=c.id;
 delete from koi_private.prospect_candidates where workspace_id=w and batch=d;
 update koi_private.prospect_batches set withdrawn_at=now(),withdrawn_by=u where workspace_id=w and digest=d;
 return jsonb_build_object('withdrawn',n);
end $$;
revoke all on function public.koi_prospect(text,jsonb) from public,anon;
grant execute on function public.koi_prospect(text,jsonb) to authenticated;
