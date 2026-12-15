begin;

-- Numeric Meta ad account id (without the act_ prefix), used to open Ads Manager.
-- source_url was already stored; this only adds the account id and republishes it.
alter table public.koi_lead_ad_origins add column if not exists ad_account_id text;

create or replace function koi_private.meta_ad_account_id(value text) returns text
language sql immutable set search_path='' as $$
  select case when cleaned ~ '^[0-9]{5,32}$' then cleaned end
  from (select regexp_replace(left(btrim(coalesce(value,'')),40), '^act_', '') as cleaned) s
$$;
revoke all on function koi_private.meta_ad_account_id(text) from public, anon, authenticated;

create or replace function koi_private.remember_lead_origin(w uuid, lead uuid, kind text, fields jsonb)
returns void language plpgsql set search_path='' as $$
declare account_id text := koi_private.meta_ad_account_id(fields->>'ad_account_id');
begin
  if lead is null or kind not in ('ad','organic','unknown') then return; end if;
  if not exists(select 1 from public.koi_leads where id=lead and workspace_id=w) then return; end if;
  insert into public.koi_lead_ad_origins as o
    (workspace_id, lead_id, kind, ad_id, ad_name, ad_set_id, ad_set_name, campaign_id, campaign_name, headline, body, image_url, source_url, source_type, ad_account_id)
  values (w, lead, kind,
    nullif(left(fields->>'ad_id',200),''), nullif(left(fields->>'ad_name',250),''),
    nullif(left(fields->>'ad_set_id',200),''), nullif(left(fields->>'ad_set_name',250),''),
    nullif(left(fields->>'campaign_id',200),''), nullif(left(fields->>'campaign_name',250),''),
    nullif(left(fields->>'headline',500),''), nullif(left(fields->>'body',2000),''),
    nullif(left(fields->>'image_url',2000),''), nullif(left(fields->>'source_url',2000),''),
    nullif(left(fields->>'source_type',40),''), account_id)
  on conflict (lead_id) do update set
    kind=case when o.kind='ad' and excluded.kind<>'ad' then o.kind else excluded.kind end,
    ad_id=case when o.ad_id is not null and excluded.ad_id is not null and o.ad_id is distinct from excluded.ad_id then o.ad_id else coalesce(o.ad_id, excluded.ad_id) end,
    ad_name=case when o.ad_id is not null and excluded.ad_id is not null and o.ad_id is distinct from excluded.ad_id then o.ad_name else coalesce(o.ad_name, excluded.ad_name) end,
    ad_set_id=case when o.ad_id is not null and excluded.ad_id is not null and o.ad_id is distinct from excluded.ad_id then o.ad_set_id else coalesce(o.ad_set_id, excluded.ad_set_id) end,
    ad_set_name=case when o.ad_id is not null and excluded.ad_id is not null and o.ad_id is distinct from excluded.ad_id then o.ad_set_name else coalesce(o.ad_set_name, excluded.ad_set_name) end,
    campaign_id=case when o.ad_id is not null and excluded.ad_id is not null and o.ad_id is distinct from excluded.ad_id then o.campaign_id else coalesce(o.campaign_id, excluded.campaign_id) end,
    campaign_name=case when o.ad_id is not null and excluded.ad_id is not null and o.ad_id is distinct from excluded.ad_id then o.campaign_name else coalesce(o.campaign_name, excluded.campaign_name) end,
    headline=case when o.ad_id is not null and excluded.ad_id is not null and o.ad_id is distinct from excluded.ad_id then o.headline else coalesce(o.headline, excluded.headline) end,
    body=case when o.ad_id is not null and excluded.ad_id is not null and o.ad_id is distinct from excluded.ad_id then o.body else coalesce(o.body, excluded.body) end,
    image_url=case when o.ad_id is not null and excluded.ad_id is not null and o.ad_id is distinct from excluded.ad_id then o.image_url else coalesce(o.image_url, excluded.image_url) end,
    source_url=case when o.ad_id is not null and excluded.ad_id is not null and o.ad_id is distinct from excluded.ad_id then o.source_url else coalesce(o.source_url, excluded.source_url) end,
    source_type=case when o.ad_id is not null and excluded.ad_id is not null and o.ad_id is distinct from excluded.ad_id then o.source_type else coalesce(o.source_type, excluded.source_type) end,
    ad_account_id=case when o.ad_id is not null and excluded.ad_id is not null and o.ad_id is distinct from excluded.ad_id then o.ad_account_id else coalesce(o.ad_account_id, excluded.ad_account_id) end,
    updated_at=clock_timestamp()
  where o.kind is distinct from 'ad' or excluded.kind='ad';
end $$;

create or replace function koi_private.remember_conversation_ad(w uuid, c uuid)
returns void language plpgsql set search_path='' as $$
declare t koi_private.stats_first_touch; lead uuid;
begin
  select * into t from koi_private.stats_first_touch where conversation_id=c and workspace_id=w;
  if not found then return; end if;
  select lead_id into lead from public.koi_inbox_conversations where id=c and workspace_id=w and channel='whatsapp';
  perform koi_private.remember_lead_origin(w, lead, 'ad', jsonb_build_object(
    'ad_id', t.ad_id, 'ad_name', t.ad_name, 'ad_set_id', t.ad_set_id, 'ad_set_name', t.ad_set_name,
    'campaign_id', t.campaign_id, 'campaign_name', t.campaign_name,
    'headline', t.headline, 'body', t.body, 'image_url', t.image_url, 'source_url', t.source_url,
    'source_type', t.source_type, 'ad_account_id', t.ad_account_id));
end $$;

-- Extra argument so existing 9-arg callers keep compiling until they are replaced below.
create or replace function koi_private.ad_origin_json(kind text, ad_id text, ad_name text, campaign text, ad_set text, headline text, body text, image_url text, source_url text, ad_account_id text)
returns jsonb language sql immutable set search_path='' as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'kind', kind, 'id', ad_id, 'name', ad_name, 'campaign', campaign, 'adSet', ad_set,
    'headline', headline, 'body', body, 'imageUrl', image_url, 'sourceUrl', source_url,
    'adAccountId', koi_private.meta_ad_account_id(ad_account_id)))
$$;
revoke all on function koi_private.ad_origin_json(text,text,text,text,text,text,text,text,text,text) from public, anon;
grant execute on function koi_private.ad_origin_json(text,text,text,text,text,text,text,text,text,text) to authenticated;

do $patch$
declare f text;
begin
  select pg_get_functiondef('koi_private.inbox_row(public.koi_inbox_conversations,uuid)'::regprocedure) into f;
  if strpos(f, 'touch.ad_account_id')=0 then
    if strpos(f, 'coalesce(origin.source_url, touch.source_url))')=0 then
      raise exception 'Unexpected inbox ad origin projection';
    end if;
    execute replace(f, 'coalesce(origin.source_url, touch.source_url))',
      'coalesce(origin.source_url, touch.source_url), coalesce(origin.ad_account_id, touch.ad_account_id))');
  end if;

  select pg_get_functiondef('koi_private.chat_row(public.koi_conversations,uuid)'::regprocedure) into f;
  if strpos(f, 'origin.ad_account_id')=0 then
    if strpos(f, 'origin.image_url, origin.source_url)')=0 then
      raise exception 'Unexpected chat ad origin projection';
    end if;
    execute replace(f, 'origin.image_url, origin.source_url)',
      'origin.image_url, origin.source_url, origin.ad_account_id)');
  end if;

  select pg_get_functiondef('public.koi_lead_ad_origins(uuid[])'::regprocedure) into f;
  if strpos(f, 'o.ad_account_id')=0 then
    if strpos(f, 'o.image_url, o.source_url)')=0 then
      raise exception 'Unexpected lead ad origin projection';
    end if;
    execute replace(f, 'o.image_url, o.source_url)', 'o.image_url, o.source_url, o.ad_account_id)');
  end if;
end $patch$;

drop function if exists koi_private.ad_origin_json(text,text,text,text,text,text,text,text,text);

create or replace function koi_private.apply_meta_ad_names(w uuid, p jsonb)
returns void language plpgsql security definer set search_path='' as $$
declare
  adid text := left(nullif(btrim(p->>'adId'),''),200);
  meta_account text := koi_private.meta_ad_account_id(p->>'adAccountId');
begin
  if adid is null or adid !~ '^[0-9]{1,32}$' then return; end if;
  update koi_private.stats_first_touch set
    ad_name=case when nullif(left(p->>'name',250),'') is null then ad_name
      when ad_name is null or btrim(ad_name)='' or ad_name=headline then nullif(left(p->>'name',250),'') else ad_name end,
    campaign_id=coalesce(campaign_id, nullif(left(p->>'campaignId',200),'')),
    campaign_name=coalesce(campaign_name, nullif(left(p->>'campaignName',250),'')),
    ad_set_id=coalesce(ad_set_id, nullif(left(p->>'adSetId',200),'')),
    ad_set_name=coalesce(ad_set_name, nullif(left(p->>'adSetName',250),'')),
    headline=coalesce(headline, nullif(left(p->>'headline',500),'')),
    body=coalesce(body, nullif(left(p->>'body',2000),'')),
    image_url=coalesce(image_url, nullif(left(p->>'imageUrl',2000),'')),
    ad_account_id=coalesce(koi_private.meta_ad_account_id(ad_account_id), meta_account)
  where workspace_id=w and ad_id=adid;
  update public.koi_lead_ad_origins set
    ad_name=case when nullif(left(p->>'name',250),'') is null then ad_name
      when ad_name is null or btrim(ad_name)='' or ad_name=headline then nullif(left(p->>'name',250),'') else ad_name end,
    campaign_id=coalesce(campaign_id, nullif(left(p->>'campaignId',200),'')),
    campaign_name=coalesce(campaign_name, nullif(left(p->>'campaignName',250),'')),
    ad_set_id=coalesce(ad_set_id, nullif(left(p->>'adSetId',200),'')),
    ad_set_name=coalesce(ad_set_name, nullif(left(p->>'adSetName',250),'')),
    headline=coalesce(headline, nullif(left(p->>'headline',500),'')),
    body=coalesce(body, nullif(left(p->>'body',2000),'')),
    image_url=coalesce(image_url, nullif(left(p->>'imageUrl',2000),'')),
    ad_account_id=coalesce(koi_private.meta_ad_account_id(ad_account_id), meta_account),
    updated_at=clock_timestamp()
  where workspace_id=w and kind='ad' and ad_id=adid;
end $$;

-- Copy the account id and permalink already stored on the private first touch.
update public.koi_lead_ad_origins o set
  ad_account_id = coalesce(o.ad_account_id, koi_private.meta_ad_account_id(sub.ad_account_id)),
  source_url = coalesce(o.source_url, nullif(left(sub.source_url,2000),''))
from (
  select distinct on (c.lead_id) c.lead_id, t.ad_id, t.ad_account_id, t.source_url
  from koi_private.stats_first_touch t
  join public.koi_inbox_conversations c on c.id=t.conversation_id and c.workspace_id=t.workspace_id
  where c.lead_id is not null
  order by c.lead_id, (t.ad_account_id is null), t.occurred_at nulls last, t.conversation_id
) sub
where o.lead_id=sub.lead_id and o.kind='ad'
  and (o.ad_id is null or sub.ad_id is null or o.ad_id=sub.ad_id)
  and (o.ad_account_id is null or o.source_url is null);

-- Ads whose stored name is only the shared creative headline still need a Graph lookup.
create or replace function koi_private.unresolved_ad_ids(w uuid, lim int) returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(ad_id), '[]'::jsonb) from (
    select ad_id from (
      select ad_id from public.koi_lead_ad_origins
      where workspace_id=w and kind='ad' and ad_id ~ '^[0-9]{5,32}$'
        and (ad_name is null or btrim(ad_name)='' or ad_name=headline)
      union
      select ad_id from koi_private.stats_first_touch
      where workspace_id=w and ad_id ~ '^[0-9]{5,32}$'
        and (ad_name is null or btrim(ad_name)='' or ad_name=headline)
    ) ids
    limit least(greatest(coalesce(lim,10),1),50)
  ) page
$$;
revoke all on function koi_private.unresolved_ad_ids(uuid,int) from public, anon, authenticated;

do $names$
declare f text; anchor text;
begin
  select pg_get_functiondef('koi_private.inbox_command(text,jsonb)'::regprocedure) into f;
  anchor := '''apply_ad_names'') then raise exception ''Ingest action denied''';
  if strpos(f, 'list_unresolved_ads')=0 then
    if strpos(f, anchor)=0 then raise exception 'Unexpected ingest allow list for ad names'; end if;
    f := replace(f, anchor, '''apply_ad_names'',''list_unresolved_ads'') then raise exception ''Ingest action denied''');
    anchor := 'if p_action=''apply_ad_names'' then';
    if strpos(f, anchor)=0 then raise exception 'Unexpected apply_ad_names branch'; end if;
    f := replace(f, anchor, $body$if p_action='list_unresolved_ads' then
     return koi_private.unresolved_ad_ids(b.workspace_id, coalesce((p->>'limit')::int, 10));
   end if;
   if p_action='apply_ad_names' then$body$);
    execute f;
  end if;
end $names$;

commit;
