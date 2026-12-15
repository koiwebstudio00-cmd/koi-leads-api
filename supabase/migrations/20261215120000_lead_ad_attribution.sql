begin;

-- Creative fields stay next to the private first-touch row. Click ids are not copied
-- onto the lead: the public origin row only has what the team needs to see.
alter table koi_private.stats_first_touch
  add column headline text,
  add column body text,
  add column image_url text,
  add column source_url text,
  add column source_type text,
  add column ad_set_name text;

-- One origin per lead. An ad replaces organic/unknown. A later ad does not replace
-- the first ad. Attribution failures must not roll back message storage: callers
-- catch exceptions from these helpers.
create table public.koi_lead_ad_origins (
  workspace_id uuid not null,
  lead_id uuid primary key,
  kind text not null check (kind in ('ad','organic','unknown')),
  ad_id text,
  ad_name text,
  ad_set_id text,
  ad_set_name text,
  campaign_id text,
  campaign_name text,
  headline text,
  body text,
  image_url text,
  source_url text,
  source_type text,
  updated_at timestamptz not null default now(),
  foreign key (workspace_id, lead_id) references public.koi_leads(workspace_id, id) on delete cascade
);
create index koi_lead_ad_origins_workspace on public.koi_lead_ad_origins(workspace_id, kind);
create index koi_lead_ad_origins_ad on public.koi_lead_ad_origins(workspace_id, ad_id) where kind='ad';
alter table public.koi_lead_ad_origins enable row level security;
revoke all on public.koi_lead_ad_origins from public, anon, authenticated;
grant select on public.koi_lead_ad_origins to authenticated;
create policy member_read on public.koi_lead_ad_origins for select to authenticated
  using (workspace_id in (select workspace_id from public.koi_workspace_members where user_id=(select auth.uid())));

create function koi_private.ad_origin_json(kind text, ad_id text, ad_name text, campaign text, ad_set text, headline text, body text, image_url text, source_url text)
returns jsonb language sql immutable set search_path='' as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'kind', kind, 'id', ad_id, 'name', ad_name, 'campaign', campaign, 'adSet', ad_set,
    'headline', headline, 'body', body, 'imageUrl', image_url, 'sourceUrl', source_url))
$$;
revoke all on function koi_private.ad_origin_json(text,text,text,text,text,text,text,text,text) from public, anon;
grant execute on function koi_private.ad_origin_json(text,text,text,text,text,text,text,text,text) to authenticated;

create function koi_private.remember_lead_origin(w uuid, lead uuid, kind text, fields jsonb)
returns void language plpgsql set search_path='' as $$
begin
  if lead is null or kind not in ('ad','organic','unknown') then return; end if;
  if not exists(select 1 from public.koi_leads where id=lead and workspace_id=w) then return; end if;
  insert into public.koi_lead_ad_origins as o
    (workspace_id, lead_id, kind, ad_id, ad_name, ad_set_id, ad_set_name, campaign_id, campaign_name, headline, body, image_url, source_url, source_type)
  values (w, lead, kind,
    nullif(left(fields->>'ad_id',200),''), nullif(left(fields->>'ad_name',250),''),
    nullif(left(fields->>'ad_set_id',200),''), nullif(left(fields->>'ad_set_name',250),''),
    nullif(left(fields->>'campaign_id',200),''), nullif(left(fields->>'campaign_name',250),''),
    nullif(left(fields->>'headline',500),''), nullif(left(fields->>'body',2000),''),
    nullif(left(fields->>'image_url',2000),''), nullif(left(fields->>'source_url',2000),''),
    nullif(left(fields->>'source_type',40),''))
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
    updated_at=clock_timestamp()
  where o.kind is distinct from 'ad' or excluded.kind='ad';
end $$;
revoke all on function koi_private.remember_lead_origin(uuid,uuid,text,jsonb) from public, anon, authenticated;

create function koi_private.remember_conversation_ad(w uuid, c uuid)
returns void language plpgsql set search_path='' as $$
declare t koi_private.stats_first_touch; lead uuid;
begin
  select * into t from koi_private.stats_first_touch where conversation_id=c and workspace_id=w;
  if not found then return; end if;
  select lead_id into lead from public.koi_inbox_conversations where id=c and workspace_id=w and channel='whatsapp';
  perform koi_private.remember_lead_origin(w, lead, 'ad', jsonb_build_object(
    'ad_id', t.ad_id, 'ad_name', t.ad_name, 'ad_set_id', t.ad_set_id, 'ad_set_name', t.ad_set_name,
    'campaign_id', t.campaign_id, 'campaign_name', t.campaign_name,
    'headline', t.headline, 'body', t.body, 'image_url', t.image_url, 'source_url', t.source_url, 'source_type', t.source_type));
end $$;
revoke all on function koi_private.remember_conversation_ad(uuid,uuid) from public, anon, authenticated;

create function koi_private.remember_conversation_organic(w uuid, c uuid)
returns void language plpgsql set search_path='' as $$
declare lead uuid;
begin
  if exists(select 1 from koi_private.stats_first_touch where conversation_id=c and workspace_id=w) then return; end if;
  select lead_id into lead from public.koi_inbox_conversations where id=c and workspace_id=w and channel='whatsapp';
  perform koi_private.remember_lead_origin(w, lead, 'organic', '{}'::jsonb);
end $$;
revoke all on function koi_private.remember_conversation_organic(uuid,uuid) from public, anon, authenticated;

create or replace function koi_private.stats_capture_touch(w uuid, a uuid, c uuid, m jsonb, sent timestamptz)
returns void language plpgsql set search_path='' as $$
declare
  ad jsonb := coalesce(nullif(m->'ad','null'), m->'adAttribution');
  ref jsonb := m->'referral';
  click text := left(coalesce(nullif(ref->>'ctwa_clid',''),nullif(m->>'ctwa_clid','')),500);
  adid text := left(coalesce(nullif(ad->>'adId',''),
    case when ref->>'source_type'='ad' then nullif(ref->>'source_id','') end,
    case when m->>'ctwa_source_type'='ad' then nullif(m->>'ctwa_source_id','') end),200);
  moment timestamptz := sent;
  ts text := m->>'ctwa_captured_at';
  prev koi_private.stats_first_touch;
  compatible boolean;
  v_headline text;
  v_body text;
  v_image text;
  v_source_url text;
  v_source_type text;
  v_ad_set_name text;
begin
  if click is null and adid is null then
    begin perform koi_private.remember_conversation_organic(w, c); exception when others then null; end;
    return;
  end if;
  v_headline:=left(coalesce(nullif(ref->>'headline',''), nullif(m->>'ctwa_headline','')),500);
  v_body:=left(coalesce(nullif(ref->>'body',''), nullif(m->>'ctwa_body','')),2000);
  v_image:=left(coalesce(nullif(ref->>'image_url',''), nullif(ref->>'media_url',''), nullif(ref->>'thumbnail_url',''),
    nullif(m->>'ctwa_image_url',''), nullif(ref#>>'{image,url}','')),2000);
  v_source_url:=left(coalesce(nullif(ref->>'source_url',''), nullif(m->>'ctwa_source_url','')),2000);
  v_source_type:=left(coalesce(nullif(ref->>'source_type',''), nullif(m->>'ctwa_source_type','')),40);
  v_ad_set_name:=left(nullif(ad->>'adSetName',''),250);
  if moment is null and ts ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' and pg_input_is_valid(ts,'timestamp with time zone') then
    moment := ts::timestamptz;
  end if;
  perform 1 from public.koi_inbox_conversations
    where workspace_id=w and account_id=a and id=c and channel='whatsapp' for update;
  if not found then return; end if;
  select * into prev from koi_private.stats_first_touch where conversation_id=c;
  if found then
    compatible := (prev.click_id is null or click is null or prev.click_id=click)
      and (prev.ad_id is null or adid is null or prev.ad_id=adid);
    if not compatible and (moment is null or (prev.occurred_at is not null and moment >= prev.occurred_at)) then
      return;
    end if;
    if compatible then
      update koi_private.stats_first_touch set
        occurred_at=least(occurred_at,moment), click_id=coalesce(click_id,click),
        ad_id=coalesce(ad_id,adid), ad_name=coalesce(nullif(left(ad->>'name',250),''),ad_name),
        campaign_id=coalesce(campaign_id,nullif(left(ad->>'campaignId',200),'')),
        campaign_name=coalesce(nullif(left(ad->>'campaignName',250),''),campaign_name),
        ad_set_id=coalesce(ad_set_id,nullif(left(ad->>'adSetId',200),'')),
        ad_set_name=coalesce(ad_set_name,v_ad_set_name),
        ad_account_id=coalesce(ad_account_id,nullif(left(ad->>'adAccountId',200),'')),
        headline=coalesce(headline,v_headline), body=coalesce(body,v_body), image_url=coalesce(image_url,v_image),
        source_url=coalesce(source_url,v_source_url), source_type=coalesce(source_type,v_source_type)
        where conversation_id=c;
      begin perform koi_private.remember_conversation_ad(w, c); exception when others then null; end;
      return;
    end if;
  end if;
  insert into koi_private.stats_first_touch as t
    (workspace_id,account_id,conversation_id,occurred_at,click_id,ad_id,ad_name,campaign_id,campaign_name,ad_set_id,ad_set_name,ad_account_id,headline,body,image_url,source_url,source_type)
    values(w,a,c,moment,click,adid,nullif(left(ad->>'name',250),''),
      nullif(left(ad->>'campaignId',200),''),nullif(left(ad->>'campaignName',250),''),
      nullif(left(ad->>'adSetId',200),''),v_ad_set_name,nullif(left(ad->>'adAccountId',200),''),
      v_headline,v_body,v_image,v_source_url,v_source_type)
    on conflict(conversation_id) do update set occurred_at=excluded.occurred_at,click_id=excluded.click_id,
      ad_id=excluded.ad_id,ad_name=excluded.ad_name,campaign_id=excluded.campaign_id,campaign_name=excluded.campaign_name,
      ad_set_id=excluded.ad_set_id,ad_set_name=excluded.ad_set_name,ad_account_id=excluded.ad_account_id,
      headline=excluded.headline,body=excluded.body,image_url=excluded.image_url,source_url=excluded.source_url,source_type=excluded.source_type;
  begin perform koi_private.remember_conversation_ad(w, c); exception when others then null; end;
end $$;

create function koi_private.remember_organic_event(e koi_private.inbox_events)
returns void language plpgsql set search_path='' as $$
declare lead uuid; conv uuid;
begin
  select c.lead_id, c.id into lead, conv
  from koi_private.inbox_messages m
  join public.koi_inbox_conversations c on c.id=m.conversation_id and c.workspace_id=m.workspace_id
  where m.workspace_id=e.workspace_id and m.account_id=e.account_id and m.direction='in'
    and m.external_id=e.payload#>>'{message,platformMessageId}' and c.channel='whatsapp';
  if lead is null then return; end if;
  if exists(select 1 from koi_private.stats_first_touch where conversation_id=conv and workspace_id=e.workspace_id) then return; end if;
  perform koi_private.remember_lead_origin(e.workspace_id, lead, 'organic', '{}'::jsonb);
end $$;
revoke all on function koi_private.remember_organic_event(koi_private.inbox_events) from public, anon, authenticated;

create or replace function koi_private.stats_capture_event(e koi_private.inbox_events)
returns void language plpgsql set search_path='' as $$
declare msg record; meta jsonb;
begin
  if e.kind <> 'message.received' then return; end if;
  meta := coalesce(nullif(e.payload#>'{message,metadata}','null'),'{}'::jsonb)
    || coalesce(nullif(e.payload->'metadata','null'),'{}'::jsonb);
  if meta ?| array['referral','ad','adAttribution','ctwa_clid','ctwa_source_id'] then
    select conversation_id,sent_at into msg from koi_private.inbox_messages
      where workspace_id=e.workspace_id and account_id=e.account_id and direction='in'
        and external_id=e.payload#>>'{message,platformMessageId}';
    if found then perform koi_private.stats_capture_touch(e.workspace_id,e.account_id,msg.conversation_id,meta,msg.sent_at); end if;
    return;
  end if;
  begin perform koi_private.remember_organic_event(e); exception when others then null; end;
end $$;

-- Evolution / Baileys: contextInfo.externalAdReply. A failure here must not reject the message.
create function koi_private.note_evolution_origin(w uuid, lead uuid, referral jsonb, outbound boolean)
returns void language plpgsql set search_path='' as $$
declare
  source_type text := nullif(left(referral->>'sourceType',40),'');
  source_id text := nullif(left(referral->>'sourceId',200),'');
  click text := nullif(left(referral->>'ctwaClid',500),'');
begin
  if outbound or lead is null then return; end if;
  if referral is not null and jsonb_typeof(referral)='object' and (source_id is not null or click is not null)
     and (source_type is null or source_type='ad') then
    perform koi_private.remember_lead_origin(w, lead, 'ad', jsonb_build_object(
      'ad_id', source_id,
      'ad_name', nullif(left(referral->>'title',250),''),
      'headline', nullif(left(referral->>'title',500),''),
      'body', nullif(left(referral->>'body',2000),''),
      'image_url', nullif(left(referral->>'imageUrl',2000),''),
      'source_url', nullif(left(referral->>'sourceUrl',2000),''),
      'source_type', coalesce(source_type,'ad')));
    return;
  end if;
  perform koi_private.remember_lead_origin(w, lead, 'organic', '{}'::jsonb);
end $$;
revoke all on function koi_private.note_evolution_origin(uuid,uuid,jsonb,boolean) from public, anon, authenticated;

create or replace function koi_private.chat_ingest(w uuid, account text, data jsonb) returns jsonb
language plpgsql set search_path='' as $$
declare
  peer_id text:=data->>'peer'; phone_number text:=data->>'phone'; provider text:=data->>'providerId';
  c public.koi_conversations; lead uuid; assignee uuid; delivery_state text; message_time timestamptz;
  outbound boolean:=coalesce((data->>'outbound')::boolean,false);
  ranks text[]:=array['error','sent','delivered','read'];
begin
  if not exists(select 1 from koi_private.chat_instances(w) i where i.instance=account) then raise exception 'Unknown instance' using errcode='42501'; end if;
  if coalesce(char_length(provider),0) not between 1 and 200 then raise exception 'Invalid message ID' using errcode='22023'; end if;
  if data->>'kind'='receipt' then
    delivery_state:=data->>'delivery';
    insert into koi_private.chat_receipts values(w,account,provider,delivery_state)
    on conflict(workspace_id,instance,provider_id) do update set delivery=excluded.delivery
    where array_position(ranks,excluded.delivery)>array_position(ranks,koi_private.chat_receipts.delivery);
    update koi_private.chat_messages set delivery=delivery_state where workspace_id=w and instance=account and provider_id=provider
    and direction='out' and array_position(ranks,delivery_state)>coalesce(array_position(ranks,delivery),0);
    return '{"stored":true}';
  end if;
  if data->>'kind'='reaction' then
    if coalesce(peer_id,'') !~ '^[0-9]{1,25}@(s\.whatsapp\.net|lid)$'
      or coalesce(char_length(data->>'targetId'),0) not between 1 and 200
      or data->>'emoji' is null or char_length(data->>'emoji')>64
      or coalesce((data->>'occurredMs')::bigint,-1) not between 0 and 4102444800000 then
      raise exception 'Invalid reaction' using errcode='22023';
    end if;
    insert into koi_private.chat_reactions as r (workspace_id,instance,peer,target_provider_id,outbound,emoji,occurred_ms,event_provider_id)
    values(w,account,peer_id,data->>'targetId',outbound,data->>'emoji',(data->>'occurredMs')::bigint,provider)
    on conflict on constraint chat_reactions_pkey do update set
      emoji=excluded.emoji,occurred_ms=excluded.occurred_ms,event_provider_id=excluded.event_provider_id
    where (excluded.occurred_ms,excluded.event_provider_id)>(r.occurred_ms,r.event_provider_id);
    return '{"stored":true}';
  end if;
  if data->>'kind' is distinct from 'message' or coalesce(peer_id,'') !~ '^[0-9]{1,25}@(s\.whatsapp\.net|lid)$' then
    raise exception 'Invalid message' using errcode='22023';
  end if;
  if exists(select 1 from koi_private.chat_messages where workspace_id=w and instance=account and provider_id=provider) then
    if data ? 'adReferral' then
      begin
        perform koi_private.note_evolution_origin(w,
          (select lead_id from public.koi_conversations where workspace_id=w and instance=account and peer=peer_id),
          data->'adReferral', outbound);
      exception when others then null;
      end;
    end if;
    return '{"stored":true}';
  end if;
  select id,assigned_to into lead,assignee from public.koi_leads where workspace_id=w and id=koi_private.match_chat_lead(w,phone_number) and deleted_at is null for update;
  message_time:=least(now(),coalesce((data->>'sentAt')::timestamptz,now()));
  insert into public.koi_conversations(workspace_id,instance,peer,phone,name,lead_id,assigned_to,updated_at)
  values(w,account,peer_id,phone_number,left(coalesce(data->>'name',''),120),lead,assignee,message_time)
  on conflict(workspace_id,instance,peer) do update set lead_id=coalesce(koi_conversations.lead_id,excluded.lead_id), phone=coalesce(excluded.phone,koi_conversations.phone),
    name=coalesce(nullif(excluded.name,''),koi_conversations.name) returning * into c;
  select delivery into delivery_state from koi_private.chat_receipts where workspace_id=w and instance=account and provider_id=provider;
  insert into koi_private.chat_messages(workspace_id,conversation_id,instance,direction,body,sent_at,historical,status,provider_id,delivery,attachment_name,attachment_mime,quote_provider_id,quote_text)
  values(w,c.id,account,case when outbound then 'out' else 'in' end,left(coalesce(data->>'text',''),10000),message_time,coalesce((data->>'historical')::boolean,false),
    case when outbound then 'accepted' else 'received' end,provider,case when outbound then delivery_state end,
    left(data->>'fileName',120),data->>'mime',left(data->>'quoteId',200),left(data->>'quoteText',250)) on conflict(workspace_id,instance,provider_id) do nothing;
  if not outbound and not coalesce((data->>'historical')::boolean,false) and phone_number is not null and lower(btrim(data->>'text')) in ('baja','stop','no me contacten','no me escriban más','no me escriban mas') then
    insert into public.koi_suppressions(workspace_id,phone,reason) select w,p,'Baja solicitada por WhatsApp' from (
      select phone_number as p union select l.phone from public.koi_leads l where l.id=c.lead_id and l.workspace_id=w
    ) phones on conflict do nothing;
    update public.koi_campaign_recipients set status='skipped',reason='suppressed',lease_token=null,lease_until=null,updated_at=now()
    where workspace_id=w and (phone=phone_number or lead_id=c.lead_id) and status in ('queued','leased');
  end if;
  begin
    perform koi_private.note_evolution_origin(w, c.lead_id, data->'adReferral', outbound);
  exception when others then null;
  end;
  return '{"stored":true}';
end $$;

create or replace function koi_private.inbox_row(c public.koi_inbox_conversations,actor uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
 select jsonb_build_object('id',c.id,'accountId',c.account_id,'channel',c.channel,'leadId',c.lead_id,
 'name',coalesce(nullif(l.name,''),nullif(i.display_name,''),i.username,l.phone,'Contacto'),
 'originKind', case when c.channel<>'whatsapp' then null
   else coalesce(origin.kind, case when touch.conversation_id is not null then 'ad' else 'unknown' end) end,
 'adOrigin', case when c.channel='whatsapp' and coalesce(origin.kind, case when touch.conversation_id is not null then 'ad' end)='ad'
   then koi_private.ad_origin_json('ad', coalesce(origin.ad_id, touch.ad_id), coalesce(origin.ad_name, touch.ad_name),
     coalesce(origin.campaign_name, touch.campaign_name), coalesce(origin.ad_set_name, touch.ad_set_name),
     coalesce(origin.headline, touch.headline), coalesce(origin.body, touch.body), coalesce(origin.image_url, touch.image_url),
     coalesce(origin.source_url, touch.source_url)) end,
 'phone',l.phone,'username',i.username,'company',l.company,'product',l.product,'stage',l.stage,
 'assignedTo',l.assigned_to,'archived',c.archived,'accountLabel',a.label,'accountAddress',a.address,'accountState',a.state,
 'updatedAt',c.updated_at,'lastMessageAt',coalesce(m.sent_at,c.created_at),'lastMessage',case when m.id is not null then koi_private.inbox_message_view(m,true) end,
 'unread',greatest(case when coalesce(r.marked_unread,false) then 1 else 0 end,
  (select count(*) from koi_private.inbox_messages u where u.workspace_id=c.workspace_id and u.conversation_id=c.id and u.direction='in' and not u.historical and u.sent_at<=now() and u.seq>coalesce(r.through_seq,0))),
 'readRevision',coalesce(r.revision,0),
 'pendingReply',coalesce(c.last_live_inbound_at>coalesce(c.last_outbound_at,'-infinity'),false),
 'replyWindow',koi_private.inbox_effective_window(c,a,now(),true))
 from public.koi_leads l join koi_private.inbox_identities i on i.id=c.identity_id
 join public.koi_inbox_accounts a on a.id=c.account_id
 left join public.koi_lead_ad_origins origin on origin.lead_id=c.lead_id and origin.workspace_id=c.workspace_id
 left join koi_private.stats_first_touch touch on touch.conversation_id=c.id and touch.workspace_id=c.workspace_id
 left join koi_private.inbox_reads r on r.conversation_id=c.id and r.user_id=actor
 left join lateral (select * from koi_private.inbox_messages where workspace_id=c.workspace_id and conversation_id=c.id order by sent_at desc,id desc limit 1) m on true
 where l.id=c.lead_id and l.workspace_id=c.workspace_id and l.deleted_at is null
$$;

create or replace function koi_private.chat_row(c public.koi_conversations, actor uuid) returns jsonb
language sql stable set search_path='' as $$
  select (to_jsonb(c)-'workspace_id'-'peer'-'instance') || jsonb_build_object(
    'lead_id',l.id,'name',coalesce(nullif(l.name,''),nullif(c.name,''),c.phone,'Contacto de WhatsApp'),
    'product',l.product,'stage',l.stage,'company',l.company,
    'instance_label',i.label,'instance_id',i.id,
    'suppressed',exists(select 1 from public.koi_suppressions s where s.workspace_id=c.workspace_id and s.phone=c.phone),
    'unread',(select count(*) from koi_private.chat_messages m where m.conversation_id=c.id and m.direction='in' and not m.historical and m.seq>coalesce(r.last_seq,0)),
    'pending_reply',koi_private.chat_needs_reply(c.id) and not exists(select 1 from public.koi_suppressions s where s.workspace_id=c.workspace_id and s.phone=c.phone),
    'last_message',koi_private.chat_message_json(last_message),
    'origin_kind', coalesce(origin.kind,'unknown'),
    'ad_origin', case when origin.kind='ad' then koi_private.ad_origin_json('ad', origin.ad_id, origin.ad_name, origin.campaign_name, origin.ad_set_name, origin.headline, origin.body, origin.image_url, origin.source_url) end
  )
  from koi_private.chat_instances(c.workspace_id) i
  left join public.koi_leads l on l.id=c.lead_id and l.workspace_id=c.workspace_id and l.deleted_at is null
  left join public.koi_lead_ad_origins origin on origin.lead_id=c.lead_id and origin.workspace_id=c.workspace_id
  left join koi_private.chat_reads r on r.conversation_id=c.id and r.user_id=actor
  left join lateral (select m.* from koi_private.chat_messages m where m.conversation_id=c.id order by m.sent_at desc,m.seq desc limit 1) last_message on true
  where i.instance=c.instance
$$;

create or replace function koi_private.crm_filtered(p jsonb) returns setof public.koi_leads language sql stable security invoker set search_path='' as $$
 select l.* from public.koi_leads l
 where l.deleted_at is null and (coalesce(p->>'product','')='' or l.product=nullif(p->>'product','unassigned') or (p->>'product'='unassigned' and l.product=''))
 and (coalesce(p->>'search','')='' or strpos(lower(concat_ws(' ',l.name,l.company,l.phone,l.email)),lower(p->>'search'))>0)
 and (coalesce(p->>'stage','')='' or l.stage=p->>'stage')
 and (coalesce(p->>'tag','')='' or l.tags @> array[p->>'tag'])
 and (coalesce(p->>'listId','')='' or exists(select 1 from public.koi_lead_list_members m where m.lead_id=l.id and m.workspace_id=l.workspace_id and m.list_id=(p->>'listId')::uuid))
 and (coalesce(p->>'assignedTo','')='' or (p->>'assignedTo'='unassigned' and l.assigned_to is null) or l.assigned_to=nullif(nullif(p->>'assignedTo',''),'unassigned')::uuid)
 and (coalesce(p->>'ad','')=''
   or (p->>'ad'='ad' and exists(select 1 from public.koi_lead_ad_origins o where o.lead_id=l.id and o.workspace_id=l.workspace_id and o.kind='ad'))
   or (p->>'ad'='organic' and exists(select 1 from public.koi_lead_ad_origins o where o.lead_id=l.id and o.workspace_id=l.workspace_id and o.kind='organic'))
   or (p->>'ad'='unknown' and not exists(select 1 from public.koi_lead_ad_origins o where o.lead_id=l.id and o.workspace_id=l.workspace_id and o.kind in ('ad','organic')))
   or (p->>'ad' not in ('ad','organic','unknown') and exists(select 1 from public.koi_lead_ad_origins o where o.lead_id=l.id and o.workspace_id=l.workspace_id and o.kind='ad' and o.ad_id=p->>'ad')))
$$;

create function public.koi_lead_ad_origins(ids uuid[]) returns jsonb
language sql stable security invoker set search_path='' as $$
  select coalesce(jsonb_object_agg(o.lead_id::text, koi_private.ad_origin_json(
    o.kind, o.ad_id, o.ad_name, o.campaign_name, o.ad_set_name, o.headline, o.body, o.image_url, o.source_url)), '{}'::jsonb)
  from public.koi_lead_ad_origins o
  where o.lead_id = any(ids)
$$;
revoke all on function public.koi_lead_ad_origins(uuid[]) from public, anon;
grant execute on function public.koi_lead_ad_origins(uuid[]) to authenticated;

create function public.koi_ad_origin_summary() returns jsonb
language sql stable security invoker set search_path='' as $$
  select jsonb_build_object(
    'ad', (select count(*) from public.koi_lead_ad_origins where kind='ad'),
    'organic', (select count(*) from public.koi_lead_ad_origins where kind='organic'),
    'unknown', (select count(*) from public.koi_leads l where l.deleted_at is null and not exists(
      select 1 from public.koi_lead_ad_origins o where o.lead_id=l.id and o.kind in ('ad','organic'))),
    'ads', coalesce((select jsonb_agg(jsonb_build_object('id', ad_id, 'name', name, 'campaign', campaign, 'count', n) order by n desc, coalesce(name, ad_id))
      from (select ad_id, max(ad_name) as name, max(campaign_name) as campaign, count(*)::int as n
        from public.koi_lead_ad_origins where kind='ad' and ad_id is not null group by ad_id) s), '[]'::jsonb))
$$;
revoke all on function public.koi_ad_origin_summary() from public, anon;
grant execute on function public.koi_ad_origin_summary() to authenticated;

-- Names missing from the webhook can be filled later. Blanks only; never replaces a stored ad.
create function koi_private.apply_meta_ad_names(w uuid, p jsonb)
returns void language plpgsql security definer set search_path='' as $$
declare adid text := left(nullif(btrim(p->>'adId'),''),200);
begin
  if adid is null or adid !~ '^[0-9]{1,32}$' then return; end if;
  update koi_private.stats_first_touch set
    ad_name=coalesce(ad_name, nullif(left(p->>'name',250),'')),
    campaign_id=coalesce(campaign_id, nullif(left(p->>'campaignId',200),'')),
    campaign_name=coalesce(campaign_name, nullif(left(p->>'campaignName',250),'')),
    ad_set_id=coalesce(ad_set_id, nullif(left(p->>'adSetId',200),'')),
    ad_set_name=coalesce(ad_set_name, nullif(left(p->>'adSetName',250),'')),
    headline=coalesce(headline, nullif(left(p->>'headline',500),'')),
    body=coalesce(body, nullif(left(p->>'body',2000),'')),
    image_url=coalesce(image_url, nullif(left(p->>'imageUrl',2000),''))
  where workspace_id=w and ad_id=adid;
  update public.koi_lead_ad_origins set
    ad_name=coalesce(ad_name, nullif(left(p->>'name',250),'')),
    campaign_id=coalesce(campaign_id, nullif(left(p->>'campaignId',200),'')),
    campaign_name=coalesce(campaign_name, nullif(left(p->>'campaignName',250),'')),
    ad_set_id=coalesce(ad_set_id, nullif(left(p->>'adSetId',200),'')),
    ad_set_name=coalesce(ad_set_name, nullif(left(p->>'adSetName',250),'')),
    headline=coalesce(headline, nullif(left(p->>'headline',500),'')),
    body=coalesce(body, nullif(left(p->>'body',2000),'')),
    image_url=coalesce(image_url, nullif(left(p->>'imageUrl',2000),'')),
    updated_at=clock_timestamp()
  where workspace_id=w and kind='ad' and ad_id=adid;
exception when others then
  return;
end $$;
revoke all on function koi_private.apply_meta_ad_names(uuid,jsonb) from public, anon, authenticated;

do $patch$
declare f text; anchor text; added text;
begin
  select pg_get_functiondef('koi_private.inbox_command(text,jsonb)'::regprocedure) into f;
  anchor := 'if p_action not in (''account_snapshot'',''claim_event'',''finish_event'',''fail_event'',''claim_sync'',''finish_sync'',''fail_sync'') then raise exception ''Ingest action denied'' using errcode=''42501''; end if;';
  if strpos(f, 'apply_ad_names')>0 then return; end if;
  if strpos(f, anchor)=0 then raise exception 'Unexpected ingest allow list'; end if;
  added := 'if p_action not in (''account_snapshot'',''claim_event'',''finish_event'',''fail_event'',''claim_sync'',''finish_sync'',''fail_sync'',''apply_ad_names'') then raise exception ''Ingest action denied'' using errcode=''42501''; end if;';
  f := replace(f, anchor, added);
  anchor := 'actor:=b.actor_id;';
  if strpos(f, anchor)=0 then raise exception 'Unexpected ingest actor assignment'; end if;
  f := replace(f, anchor, anchor || $body$
   if p_action='apply_ad_names' then
     perform koi_private.apply_meta_ad_names(b.workspace_id, p);
     return '{}'::jsonb;
   end if;
   $body$);
  execute f;
end $patch$;

-- Existing paid touches become the lead origin. WhatsApp conversations with no ad
-- referral are organic, including history captured before this migration.
insert into public.koi_lead_ad_origins
  (workspace_id, lead_id, kind, ad_id, ad_name, ad_set_id, ad_set_name, campaign_id, campaign_name, headline, body, image_url, source_url, source_type)
select distinct on (c.lead_id)
  c.workspace_id, c.lead_id, 'ad', t.ad_id, t.ad_name, t.ad_set_id, t.ad_set_name, t.campaign_id, t.campaign_name,
  t.headline, t.body, t.image_url, t.source_url, t.source_type
from koi_private.stats_first_touch t
join public.koi_inbox_conversations c on c.id=t.conversation_id and c.workspace_id=t.workspace_id
where c.lead_id is not null
order by c.lead_id, t.occurred_at nulls last, t.conversation_id
on conflict (lead_id) do nothing;

insert into public.koi_lead_ad_origins (workspace_id, lead_id, kind)
select distinct l.workspace_id, l.id, 'organic'
from public.koi_leads l
where l.deleted_at is null
and (
  exists (select 1 from public.koi_inbox_conversations c
    join koi_private.inbox_messages m on m.conversation_id=c.id and m.workspace_id=c.workspace_id and m.direction='in'
    where c.lead_id=l.id and c.workspace_id=l.workspace_id and c.channel='whatsapp')
  or exists (select 1 from public.koi_conversations c
    join koi_private.chat_messages m on m.conversation_id=c.id and m.workspace_id=c.workspace_id and m.direction='in'
    where c.lead_id=l.id and c.workspace_id=l.workspace_id)
)
and not exists (select 1 from public.koi_lead_ad_origins o where o.lead_id=l.id)
on conflict (lead_id) do nothing;

commit;
