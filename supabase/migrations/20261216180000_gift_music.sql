-- One approved excerpt per workspace. Pin the audio at queue time for reproducible retries.
create table koi_private.gift_music(
 workspace_id uuid primary key references public.koi_workspaces,
 version uuid not null default gen_random_uuid(),
 name text not null check(length(name) between 1 and 100),
 clip text not null check(length(clip) between 30 and 600000 and clip like 'data:audio/mpeg;base64,%'),
 actor uuid not null, approved_at timestamptz not null default now()
);
alter table koi_private.gift_music enable row level security;
revoke all on koi_private.gift_music from public,anon,authenticated;

alter function public.koi_prospect(text,jsonb) rename to prospect_without_music;
alter function public.prospect_without_music(text,jsonb) set schema koi_private;
revoke all on function koi_private.prospect_without_music(text,jsonb) from public,anon,authenticated;

create function public.koi_prospect(op text,p jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
 w uuid; u uuid:=auth.uid(); track koi_private.gift_music; settings jsonb; result jsonb;
begin
 if op not in ('list','music','queue') then
  return koi_private.prospect_without_music(op,p);
 end if;
 begin select workspace_id into strict w from public.koi_workspace_members where user_id=u;
 exception when no_data_found or too_many_rows then raise sqlstate '42501'; end;
 if op='list' then
  result:=koi_private.prospect_without_music(op,p);
  return result||jsonb_build_object('music',(select jsonb_build_object('name',name,'version',version)
    from koi_private.gift_music where workspace_id=w));
 end if;
 perform pg_advisory_xact_lock(hashtextextended(w::text,19));
 if op='music' then
  if not exists(select from public.koi_workspace_members where workspace_id=w and user_id=u and role='admin')
   then raise sqlstate '42501'; end if;
  select * into track from koi_private.gift_music where workspace_id=w;
  if track.version is distinct from (p->>'version')::uuid then raise sqlstate 'PT409'; end if;
  if p->>'remove'='true' then
   delete from koi_private.gift_music where workspace_id=w;
  elsif p->'authorized'='true'::jsonb then
   insert into koi_private.gift_music(workspace_id,name,clip,actor) values(w,trim(p->>'name'),p->>'clip',u)
   on conflict(workspace_id) do update set name=excluded.name,clip=excluded.clip,actor=u,
    version=excluded.version,approved_at=now();
  else raise sqlstate '42501'; end if;
  return 'true'::jsonb;
 end if;
 if p->>'recipe'='tour' then
  settings:=coalesce(p->'settings','{}');
  if not settings?'music' and p->>'silent' is distinct from 'true' then
   select * into track from koi_private.gift_music where workspace_id=w;
   if p?'musicVersion' and track.version is distinct from (p->>'musicVersion')::uuid then raise sqlstate 'PT409'; end if;
   if track.version is not null then
    p:=p||jsonb_build_object('musicVersion',track.version,'settings',settings||
     jsonb_build_object('music',track.clip,'musicAuthorized',true));
   end if;
  end if;
 end if;
 return koi_private.prospect_without_music(op,p);
end $$;
revoke all on function public.koi_prospect(text,jsonb) from public,anon;
grant execute on function public.koi_prospect(text,jsonb) to authenticated;
