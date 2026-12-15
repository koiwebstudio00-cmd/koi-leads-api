begin;
-- Studio tasks (Todoist-style) and the owner's daily agenda.
-- Additive and safe to re-run: new tables, policies and functions only.
-- Apply by hand after 20261215120000_lead_ad_attribution.sql.

create table if not exists public.koi_task_projects (
  workspace_id uuid not null references public.koi_workspaces(id),
  id uuid not null default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 80),
  color text not null default 'orange' check (color in ('orange','red','blue','green','gray')),
  position integer not null default 0,
  archived boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (workspace_id, id)
);
create unique index if not exists koi_task_projects_name on public.koi_task_projects (workspace_id, lower(btrim(name))) where not archived;

create table if not exists public.koi_task_sections (
  workspace_id uuid not null,
  id uuid not null default gen_random_uuid(),
  project_id uuid not null,
  name text not null check (length(btrim(name)) between 1 and 80),
  position integer not null default 0,
  primary key (workspace_id, id),
  foreign key (workspace_id, project_id) references public.koi_task_projects (workspace_id, id)
);
create index if not exists koi_task_sections_project on public.koi_task_sections (workspace_id, project_id, position);

create table if not exists public.koi_task_labels (
  workspace_id uuid not null references public.koi_workspaces(id),
  id uuid not null default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 40),
  color text not null default 'gray' check (color in ('orange','red','blue','green','gray')),
  primary key (workspace_id, id)
);
create unique index if not exists koi_task_labels_name on public.koi_task_labels (workspace_id, lower(btrim(name)));

create table if not exists public.koi_tasks (
  workspace_id uuid not null,
  id uuid not null default gen_random_uuid(),
  project_id uuid,
  section_id uuid,
  parent_id uuid,
  title text not null check (length(btrim(title)) between 1 and 500),
  description text not null default '' check (length(description) <= 4000),
  priority smallint not null default 4 check (priority between 1 and 4),
  due_at timestamptz,
  has_time boolean not null default false,
  recurrence text check (recurrence is null or recurrence ~ '^(daily|weekly|monthly|weekly:[0-6]|every:[1-9][0-9]?:day)$'),
  completed_at timestamptz,
  position integer not null default 0,
  lead_id uuid,
  client_id uuid,
  studio_project_id uuid,
  created_by uuid not null default auth.uid() references auth.users(id),
  request_id uuid not null,
  revision integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, id),
  unique (workspace_id, request_id),
  foreign key (workspace_id, project_id) references public.koi_task_projects (workspace_id, id),
  foreign key (workspace_id, section_id) references public.koi_task_sections (workspace_id, id),
  foreign key (workspace_id, parent_id) references public.koi_tasks (workspace_id, id),
  foreign key (workspace_id, lead_id) references public.koi_leads (workspace_id, id),
  foreign key (workspace_id, client_id) references koi_private.clients (workspace_id, id),
  foreign key (workspace_id, studio_project_id) references koi_private.studio_projects (workspace_id, id)
);
create index if not exists koi_tasks_due on public.koi_tasks (workspace_id, completed_at, due_at, id);
create index if not exists koi_tasks_project on public.koi_tasks (workspace_id, project_id, section_id, position);
create index if not exists koi_tasks_parent on public.koi_tasks (workspace_id, parent_id);

create table if not exists public.koi_task_label_links (
  workspace_id uuid not null,
  task_id uuid not null,
  label_id uuid not null,
  primary key (workspace_id, task_id, label_id),
  foreign key (workspace_id, task_id) references public.koi_tasks (workspace_id, id) on delete cascade,
  foreign key (workspace_id, label_id) references public.koi_task_labels (workspace_id, id) on delete cascade
);

create table if not exists koi_private.owner_agenda_settings (
  workspace_id uuid primary key references public.koi_workspaces(id),
  enabled boolean not null default false,
  owner_phone text check (owner_phone is null or owner_phone ~ '^[1-9][0-9]{9,14}$'),
  owner_user_id uuid,
  morning_time time not null default time '08:30',
  evening_time time not null default time '21:00',
  timezone text not null default 'America/Argentina/Buenos_Aires',
  updated_at timestamptz not null default now(),
  foreign key (workspace_id, owner_user_id) references public.koi_workspace_members (workspace_id, user_id)
);
create table if not exists koi_private.owner_agenda_runs (
  workspace_id uuid not null references public.koi_workspaces(id),
  day date not null,
  slot text not null check (slot in ('morning','evening')),
  status text not null check (status in ('claimed','sent','failed')),
  phone text not null check (phone ~ '^[1-9][0-9]{9,14}$'),
  claimed_at timestamptz not null default now(),
  primary key (workspace_id, day, slot)
);

alter table public.koi_task_projects enable row level security;
alter table public.koi_task_sections enable row level security;
alter table public.koi_task_labels enable row level security;
alter table public.koi_tasks enable row level security;
alter table public.koi_task_label_links enable row level security;
alter table koi_private.owner_agenda_settings enable row level security;
alter table koi_private.owner_agenda_runs enable row level security;
revoke all on public.koi_task_projects, public.koi_task_sections, public.koi_task_labels, public.koi_tasks, public.koi_task_label_links from public, anon, authenticated;
revoke all on koi_private.owner_agenda_settings, koi_private.owner_agenda_runs from public, anon, authenticated;
grant select, insert, update on public.koi_task_projects, public.koi_task_sections, public.koi_task_labels, public.koi_tasks, public.koi_task_label_links to authenticated;

drop policy if exists member_read on public.koi_task_projects;
drop policy if exists member_write on public.koi_task_projects;
drop policy if exists member_read on public.koi_task_sections;
drop policy if exists member_write on public.koi_task_sections;
drop policy if exists member_read on public.koi_task_labels;
drop policy if exists member_write on public.koi_task_labels;
drop policy if exists member_read on public.koi_tasks;
drop policy if exists member_insert on public.koi_tasks;
drop policy if exists member_update on public.koi_tasks;
drop policy if exists member_read on public.koi_task_label_links;
drop policy if exists member_write on public.koi_task_label_links;

create policy member_read on public.koi_task_projects for select to authenticated using (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_task_projects.workspace_id));
create policy member_write on public.koi_task_projects for all to authenticated using (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_task_projects.workspace_id)) with check (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_task_projects.workspace_id));
create policy member_read on public.koi_task_sections for select to authenticated using (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_task_sections.workspace_id));
create policy member_write on public.koi_task_sections for all to authenticated using (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_task_sections.workspace_id)) with check (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_task_sections.workspace_id));
create policy member_read on public.koi_task_labels for select to authenticated using (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_task_labels.workspace_id));
create policy member_write on public.koi_task_labels for all to authenticated using (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_task_labels.workspace_id)) with check (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_task_labels.workspace_id));
create policy member_read on public.koi_tasks for select to authenticated using (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_tasks.workspace_id));
create policy member_insert on public.koi_tasks for insert to authenticated with check (created_by = (select auth.uid()) and exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_tasks.workspace_id));
create policy member_update on public.koi_tasks for update to authenticated using (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_tasks.workspace_id)) with check (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_tasks.workspace_id));
create policy member_read on public.koi_task_label_links for select to authenticated using (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_task_label_links.workspace_id));
create policy member_write on public.koi_task_label_links for all to authenticated using (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_task_label_links.workspace_id)) with check (exists (select 1 from public.koi_workspace_members m where m.user_id = (select auth.uid()) and m.workspace_id = koi_task_label_links.workspace_id));

create or replace function koi_private.task_overdue(due_at timestamptz, has_time boolean, day date)
returns boolean language sql stable set search_path = '' as $$
  select due_at is not null and case when has_time then due_at < now() else (due_at at time zone 'America/Argentina/Buenos_Aires')::date < day end
$$;

create or replace function koi_private.task_labels(w uuid, task uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(l.name order by l.name), '[]')
  from public.koi_task_label_links lk
  join public.koi_task_labels l on l.workspace_id = lk.workspace_id and l.id = lk.label_id
  where lk.workspace_id = w and lk.task_id = task
$$;

-- One place for the morning/evening digest and the home screen.
create or replace function koi_private.agenda_items(w uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  with day as (select (now() at time zone 'America/Argentina/Buenos_Aires')::date as d),
  items as (
    select 'task' as kind, t.id::text as id, t.title, t.due_at, t.has_time,
      koi_private.task_overdue(t.due_at, t.has_time, day.d) as overdue, t.priority, t.revision,
      null::text as detail, '/tareas/hoy' as href
    from public.koi_tasks t cross join day
    where t.workspace_id = w and t.completed_at is null and t.due_at is not null
      and (t.due_at at time zone 'America/Argentina/Buenos_Aires')::date <= day.d
    union all
    select 'followup', f.id::text, f.title, f.due_at, true, f.due_at < now(), 4, f.revision, l.name, '/seguimientos?task=' || f.id
    from public.koi_followups f
    join public.koi_leads l on l.workspace_id = f.workspace_id and l.id = f.lead_id
    cross join day
    where f.workspace_id = w and f.status = 'pending' and l.deleted_at is null and f.due_at is not null
      and (f.due_at at time zone 'America/Argentina/Buenos_Aires')::date <= day.d
    union all
    select 'delivery', i.id::text, i.title, i.due_date::timestamp at time zone 'America/Argentina/Buenos_Aires', false,
      i.due_date < day.d, 4, i.revision, null, '/entregas/' || i.id
    from koi_private.delivery_items i cross join day
    where i.workspace_id = w and i.kind in ('task','milestone') and i.status <> 'done' and i.due_date is not null and i.due_date <= day.d
    union all
    select 'meeting', i.id::text, i.title, i.starts_at, true, i.starts_at < now(), 4, i.revision, nullif(i.location, ''), '/agenda'
    from koi_private.delivery_items i cross join day
    where i.workspace_id = w and i.kind = 'meeting' and i.status = 'scheduled' and i.starts_at is not null
      and (i.starts_at at time zone 'America/Argentina/Buenos_Aires')::date = day.d
    union all
    select 'payment', m.id::text, m.concept, m.due_date::timestamp at time zone 'America/Argentina/Buenos_Aires', false,
      m.due_date < day.d, 4, m.revision, m.amount::text || ' ' || m.currency, '/finanzas'
    from koi_private.finance_movements m cross join day
    where m.workspace_id = w and m.status = 'pending' and m.due_date is not null and m.due_date <= day.d
    union all
    select 'reply', c.id::text, coalesce(nullif(btrim(l.name), ''), nullif(btrim(c.name), ''), c.phone), c.updated_at, false, false, 4, 0, null, '/conversaciones/' || c.id
    from public.koi_conversations c
    left join public.koi_leads l on l.workspace_id = c.workspace_id and l.id = c.lead_id and l.deleted_at is null
    where c.workspace_id = w and not c.archived and koi_private.chat_needs_reply(c.id)
      and not exists (select 1 from public.koi_suppressions s where s.workspace_id = w and s.phone = c.phone)
    union all
    select 'reply', c.id::text, coalesce(nullif(btrim(l.name), ''), l.phone), c.updated_at, false, false, 4, 0, null, '/inbox/' || c.id
    from public.koi_inbox_conversations c
    join public.koi_leads l on l.workspace_id = c.workspace_id and l.id = c.lead_id
    where c.workspace_id = w and not c.archived and l.deleted_at is null
      and c.last_live_inbound_at > coalesce(c.last_outbound_at, '-infinity')
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'kind', kind, 'id', id, 'title', title, 'dueAt', due_at, 'hasTime', has_time, 'overdue', overdue,
    'priority', priority, 'revision', revision, 'detail', detail, 'href', href
  ) order by overdue desc, due_at nulls last, title), '[]') from items
$$;

create or replace function koi_private.studio_task_command(action text, p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  w uuid;
  member_role text;
  day date := (now() at time zone 'America/Argentina/Buenos_Aires')::date;
  view_name text := coalesce(p->>'view', 'today');
  task public.koi_tasks;
  pid uuid;
  sid uuid;
  lid uuid;
  label_name text;
  result jsonb;
begin
  select workspace_id, role into w, member_role from public.koi_workspace_members where user_id = actor;
  if w is null then raise exception 'Membership required' using errcode = '42501'; end if;

  if action = 'agenda' then return koi_private.agenda_items(w); end if;

  if action = 'settings_get' then
    if member_role <> 'admin' then raise exception 'Admin required' using errcode = '42501'; end if;
    return coalesce((select jsonb_build_object(
      'enabled', enabled, 'phone', owner_phone, 'morning', to_char(morning_time, 'HH24:MI'),
      'evening', to_char(evening_time, 'HH24:MI'), 'timezone', timezone
    ) from koi_private.owner_agenda_settings where workspace_id = w),
    jsonb_build_object('enabled', false, 'phone', null, 'morning', '08:30', 'evening', '21:00', 'timezone', 'America/Argentina/Buenos_Aires'));
  end if;

  if action = 'settings_save' then
    if member_role <> 'admin' then raise exception 'Admin required' using errcode = '42501'; end if;
    if coalesce((p->>'enabled')::boolean, false) and coalesce(p->>'phone', '') !~ '^[1-9][0-9]{9,14}$' then
      raise exception 'Owner phone required' using errcode = '22023';
    end if;
    insert into koi_private.owner_agenda_settings (workspace_id, enabled, owner_phone, owner_user_id, morning_time, evening_time)
    values (w, coalesce((p->>'enabled')::boolean, false), nullif(p->>'phone', ''), actor, coalesce((p->>'morning')::time, time '08:30'), coalesce((p->>'evening')::time, time '21:00'))
    on conflict (workspace_id) do update set enabled = excluded.enabled, owner_phone = excluded.owner_phone, owner_user_id = excluded.owner_user_id,
      morning_time = excluded.morning_time, evening_time = excluded.evening_time, updated_at = now();
    return koi_private.studio_task_command('settings_get', '{}');
  end if;

  if action = 'projects' then
    return coalesce((select jsonb_agg(jsonb_build_object('id', pr.id, 'name', pr.name, 'color', pr.color, 'position', pr.position) order by pr.position, pr.name)
      from public.koi_task_projects pr where pr.workspace_id = w and not pr.archived), '[]');
  end if;
  if action = 'project_create' then
    insert into public.koi_task_projects (workspace_id, name, color)
    values (w, btrim(p->>'name'), coalesce(nullif(p->>'color', ''), 'orange'))
    on conflict (workspace_id, lower(btrim(name))) where not archived do nothing
    returning id into pid;
    if pid is null then
      select id into pid from public.koi_task_projects where workspace_id = w and lower(btrim(name)) = lower(btrim(p->>'name')) and not archived;
    end if;
    return jsonb_build_object('id', pid, 'name', btrim(p->>'name'));
  end if;
  if action = 'sections' then
    return coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'projectId', s.project_id, 'name', s.name, 'position', s.position) order by s.position, s.name)
      from public.koi_task_sections s where s.workspace_id = w and (coalesce(p->>'projectId', '') = '' or s.project_id = (p->>'projectId')::uuid)), '[]');
  end if;
  if action = 'section_create' then
    if not exists (select 1 from public.koi_task_projects where workspace_id = w and id = (p->>'projectId')::uuid and not archived) then
      raise exception 'Project missing' using errcode = 'PT404';
    end if;
    insert into public.koi_task_sections (workspace_id, project_id, name) values (w, (p->>'projectId')::uuid, btrim(p->>'name')) returning id into sid;
    return jsonb_build_object('id', sid, 'projectId', p->>'projectId', 'name', btrim(p->>'name'));
  end if;
  if action = 'labels' then
    return coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'color', l.color) order by l.name)
      from public.koi_task_labels l where l.workspace_id = w), '[]');
  end if;

  if action = 'list' then
    if view_name not in ('inbox','today','upcoming','project') then raise exception 'Invalid view' using errcode = '22023'; end if;
    return jsonb_build_object('view', view_name, 'tasks', coalesce((
      select jsonb_agg(row_to_json(q)::jsonb order by q.overdue desc, q.priority, q.due_at nulls last, q.position, q.title) from (
        select t.id, 'task' as source, t.title, t.description, t.priority::int, t.due_at, t.has_time, t.recurrence, t.completed_at,
          t.parent_id, t.section_id, t.project_id, t.lead_id, t.client_id, t.studio_project_id, t.revision, t.position,
          koi_private.task_overdue(t.due_at, t.has_time, day) as overdue, koi_private.task_labels(w, t.id) as labels,
          l.name as lead_name, null::text as href
        from public.koi_tasks t
        left join public.koi_leads l on l.workspace_id = t.workspace_id and l.id = t.lead_id
        where t.workspace_id = w and t.completed_at is null
          and (view_name <> 'inbox' or t.project_id is null)
          and (view_name <> 'project' or t.project_id = (p->>'projectId')::uuid)
          and (view_name <> 'today' or (t.due_at is not null and (t.due_at at time zone 'America/Argentina/Buenos_Aires')::date <= day))
          and (view_name <> 'upcoming' or (t.due_at is not null and (t.due_at at time zone 'America/Argentina/Buenos_Aires')::date > day and (t.due_at at time zone 'America/Argentina/Buenos_Aires')::date <= day + 14))
          and (coalesce(p->>'search', '') = '' or strpos(lower(t.title), lower(p->>'search')) > 0)
        union all
        select f.id, 'followup', f.title, '', 4, f.due_at, true, null, case when f.status = 'completed' then f.completed_at end,
          null, null, null, f.lead_id, null, null, f.revision, 0, f.due_at < now(), '[]'::jsonb, l.name, '/contactos/' || f.lead_id
        from public.koi_followups f
        join public.koi_leads l on l.workspace_id = f.workspace_id and l.id = f.lead_id
        where view_name in ('today','upcoming') and f.workspace_id = w and f.status = 'pending' and l.deleted_at is null and f.due_at is not null
          and ((view_name = 'today' and (f.due_at at time zone 'America/Argentina/Buenos_Aires')::date <= day)
            or (view_name = 'upcoming' and (f.due_at at time zone 'America/Argentina/Buenos_Aires')::date > day and (f.due_at at time zone 'America/Argentina/Buenos_Aires')::date <= day + 14))
          and (coalesce(p->>'search', '') = '' or strpos(lower(f.title), lower(p->>'search')) > 0)
        union all
        select i.id, 'delivery', i.title, '', 4, i.due_date::timestamp at time zone 'America/Argentina/Buenos_Aires', false, null, null,
          null, null, i.project_id, null, i.client_id, i.project_id, i.revision, i.position, i.due_date < day, '[]'::jsonb, null, '/entregas/' || i.id
        from koi_private.delivery_items i
        where view_name in ('today','upcoming') and i.workspace_id = w and i.kind = 'task' and i.status <> 'done' and i.due_date is not null
          and ((view_name = 'today' and i.due_date <= day) or (view_name = 'upcoming' and i.due_date > day and i.due_date <= day + 14))
          and (coalesce(p->>'search', '') = '' or strpos(lower(i.title), lower(p->>'search')) > 0)
      ) q
    ), '[]'));
  end if;

  if action = 'get' then
    select * into task from public.koi_tasks where workspace_id = w and id = (p->>'id')::uuid;
    if not found then raise exception 'Task missing' using errcode = 'PT404'; end if;
    return to_jsonb(task) || jsonb_build_object('labels', koi_private.task_labels(w, task.id));
  end if;

  if coalesce(p->>'projectName', '') <> '' and coalesce(p->>'projectId', '') = '' then
    insert into public.koi_task_projects (workspace_id, name) values (w, btrim(p->>'projectName'))
    on conflict (workspace_id, lower(btrim(name))) where not archived do nothing;
    select id into pid from public.koi_task_projects where workspace_id = w and lower(btrim(name)) = lower(btrim(p->>'projectName')) and not archived;
  else
    pid := nullif(p->>'projectId', '')::uuid;
  end if;
  if pid is not null and not exists (select 1 from public.koi_task_projects where workspace_id = w and id = pid) then
    raise exception 'Project missing' using errcode = 'PT404';
  end if;
  sid := nullif(p->>'sectionId', '')::uuid;
  if sid is not null and not exists (select 1 from public.koi_task_sections where workspace_id = w and id = sid and project_id = pid) then
    raise exception 'Section missing' using errcode = '22023';
  end if;
  if coalesce(p->>'leadId', '') <> '' and not exists (select 1 from public.koi_leads where workspace_id = w and id = (p->>'leadId')::uuid and deleted_at is null) then
    raise exception 'Lead missing' using errcode = 'PT404';
  end if;
  if coalesce(p->>'clientId', '') <> '' and not exists (select 1 from koi_private.clients where workspace_id = w and id = (p->>'clientId')::uuid) then
    raise exception 'Client missing' using errcode = 'PT404';
  end if;
  if coalesce(p->>'studioProjectId', '') <> '' and not exists (select 1 from koi_private.studio_projects where workspace_id = w and id = (p->>'studioProjectId')::uuid) then
    raise exception 'Studio project missing' using errcode = 'PT404';
  end if;

  if action = 'create' then
    if coalesce(p->>'parentId', '') <> '' and not exists (select 1 from public.koi_tasks where workspace_id = w and id = (p->>'parentId')::uuid) then
      raise exception 'Parent missing' using errcode = 'PT404';
    end if;
    insert into public.koi_tasks (workspace_id, project_id, section_id, parent_id, title, description, priority, due_at, has_time, recurrence, lead_id, client_id, studio_project_id, request_id, position)
    values (w, pid, sid, nullif(p->>'parentId', '')::uuid, btrim(p->>'title'), coalesce(p->>'description', ''), coalesce((p->>'priority')::int, 4),
      nullif(p->>'dueAt', '')::timestamptz, coalesce((p->>'hasTime')::boolean, false), nullif(p->>'recurrence', ''),
      nullif(p->>'leadId', '')::uuid, nullif(p->>'clientId', '')::uuid, nullif(p->>'studioProjectId', '')::uuid, (p->>'key')::uuid,
      coalesce((select max(position) + 1 from public.koi_tasks where workspace_id = w), 1))
    on conflict (workspace_id, request_id) do nothing;
    select * into task from public.koi_tasks where workspace_id = w and request_id = (p->>'key')::uuid;
    if task.title <> btrim(p->>'title') then raise exception 'Task conflict' using errcode = 'PT409'; end if;
  elsif action = 'update' then
    select * into task from public.koi_tasks where workspace_id = w and id = (p->>'id')::uuid;
    if not found then raise exception 'Task missing' using errcode = 'PT404'; end if;
    update public.koi_tasks set
      title = case when p ? 'title' then btrim(p->>'title') else title end,
      description = case when p ? 'description' then coalesce(p->>'description', '') else description end,
      priority = case when p ? 'priority' then (p->>'priority')::int else priority end,
      due_at = case when p ? 'dueAt' then nullif(p->>'dueAt', '')::timestamptz else due_at end,
      has_time = case when p ? 'hasTime' then coalesce((p->>'hasTime')::boolean, false) else has_time end,
      recurrence = case when p ? 'recurrence' then nullif(p->>'recurrence', '') else recurrence end,
      project_id = case when p ? 'projectId' or p ? 'projectName' then pid else project_id end,
      section_id = case when p ? 'sectionId' then sid else section_id end,
      lead_id = case when p ? 'leadId' then nullif(p->>'leadId', '')::uuid else lead_id end,
      client_id = case when p ? 'clientId' then nullif(p->>'clientId', '')::uuid else client_id end,
      studio_project_id = case when p ? 'studioProjectId' then nullif(p->>'studioProjectId', '')::uuid else studio_project_id end,
      revision = revision + 1, updated_at = now()
    where workspace_id = w and id = task.id and revision = (p->>'revision')::int
    returning * into task;
    if not found then raise exception 'Stale task' using errcode = 'PT409'; end if;
  elsif action = 'complete' then
    select * into task from public.koi_tasks where workspace_id = w and id = (p->>'id')::uuid and completed_at is null;
    if not found then raise exception 'Task missing' using errcode = 'PT404'; end if;
    if coalesce(p->>'nextDue', '') <> '' then
      update public.koi_tasks set due_at = (p->>'nextDue')::timestamptz, has_time = coalesce((p->>'hasTime')::boolean, has_time),
        completed_at = null, revision = revision + 1, updated_at = now()
      where workspace_id = w and id = task.id and revision = (p->>'revision')::int returning * into task;
    else
      update public.koi_tasks set completed_at = now(), revision = revision + 1, updated_at = now()
      where workspace_id = w and id = task.id and revision = (p->>'revision')::int returning * into task;
    end if;
    if not found then raise exception 'Stale task' using errcode = 'PT409'; end if;
  else
    raise exception 'Unknown action' using errcode = '22023';
  end if;

  if p ? 'labels' then
    delete from public.koi_task_label_links where workspace_id = w and task_id = task.id;
    for label_name in select jsonb_array_elements_text(coalesce(p->'labels', '[]'::jsonb)) loop
      insert into public.koi_task_labels (workspace_id, name) values (w, btrim(label_name))
      on conflict (workspace_id, lower(btrim(name))) do nothing;
      select id into lid from public.koi_task_labels where workspace_id = w and lower(btrim(name)) = lower(btrim(label_name));
      insert into public.koi_task_label_links (workspace_id, task_id, label_id) values (w, task.id, lid) on conflict do nothing;
    end loop;
  end if;
  return to_jsonb(task) || jsonb_build_object('labels', koi_private.task_labels(w, task.id), 'source', 'task');
end $$;

create or replace function public.koi_studio_task_command(action text, p jsonb default '{}')
returns jsonb language sql security invoker set search_path = '' as $$
  select koi_private.studio_task_command(action, p)
$$;

-- Machine path used by the campaign worker. Never granted to signed-in users.
create or replace function koi_private.owner_agenda_worker(action text, p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  w uuid := (p->>'workspaceId')::uuid;
  settings koi_private.owner_agenda_settings;
  slot text;
  local_day date;
  local_time time;
  morning time;
  evening time;
begin
  if action = 'snapshot' then
    return koi_private.agenda_items(w);
  end if;
  select * into settings from koi_private.owner_agenda_settings where workspace_id = w;
  if action = 'claim' then
    if settings.workspace_id is null or not settings.enabled or settings.owner_phone is null then return '[]'::jsonb; end if;
    local_day := (now() at time zone settings.timezone)::date;
    local_time := (now() at time zone settings.timezone)::time;
    morning := coalesce((p->>'morning')::time, settings.morning_time);
    evening := coalesce((p->>'evening')::time, settings.evening_time);
    slot := case when local_time >= evening then 'evening' when local_time >= morning then 'morning' end;
    if slot is null then return '[]'::jsonb; end if;
    return (
      with claimed as (
        insert into koi_private.owner_agenda_runs (workspace_id, day, slot, status, phone)
        values (w, local_day, slot, 'claimed', settings.owner_phone)
        on conflict (workspace_id, day, slot) do update set status = 'claimed', claimed_at = now(), phone = excluded.phone
          where koi_private.owner_agenda_runs.status = 'failed'
             or (koi_private.owner_agenda_runs.status = 'claimed' and koi_private.owner_agenda_runs.claimed_at < now() - interval '3 minutes')
        returning workspace_id, day, slot, phone
      )
      select coalesce(jsonb_agg(jsonb_build_object('workspaceId', workspace_id, 'day', day, 'slot', slot, 'phone', phone)), '[]') from claimed
    );
  end if;
  if action = 'mark' then
    update koi_private.owner_agenda_runs set status = p->>'status'
    where workspace_id = w and day = (p->>'day')::date and slot = p->>'slot' and status = 'claimed' and phone = p->>'phone';
    return '{"ok":true}';
  end if;
  if action = 'push' then
    -- In-app push only for the user who saved the owner number. Never a broadcast.
    insert into koi_private.push_jobs (device_id, event_key, title, body, path, expires_at)
    select d.id, 'agenda:' || (p->>'day') || ':' || (p->>'slot'), left(p->>'title', 120), left(p->>'body', 180), '/tareas/hoy', now() + interval '18 hours'
    from koi_private.push_devices d
    join koi_private.owner_agenda_settings s on s.workspace_id = d.workspace_id and s.owner_user_id = d.user_id
    where d.workspace_id = w and s.owner_phone = p->>'phone'
    on conflict do nothing;
    return '{"ok":true}';
  end if;
  raise exception 'Unknown action' using errcode = '22023';
end $$;

revoke all on function koi_private.task_overdue(timestamptz, boolean, date), koi_private.task_labels(uuid, uuid), koi_private.agenda_items(uuid),
  koi_private.studio_task_command(text, jsonb), public.koi_studio_task_command(text, jsonb), koi_private.owner_agenda_worker(text, jsonb)
  from public, anon, authenticated;
grant execute on function koi_private.studio_task_command(text, jsonb), public.koi_studio_task_command(text, jsonb) to authenticated;
grant execute on function koi_private.owner_agenda_worker(text, jsonb) to koi_campaign_worker;
commit;
