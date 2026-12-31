-- A committed Radar finding is a durable side effect. Never retry its job under
-- a different lease. Infinity excludes it from SKIP LOCKED without a sweeper.
create function koi_private.mark_research_progress() returns trigger
language plpgsql security invoker set search_path=pg_catalog as $$
begin
 update koi_private.agent_jobs set ready_at='infinity'
  where id=new.job_id and holder=new.agent and epoch=new.epoch and not finished and deadline>clock_timestamp();
 if not found then raise sqlstate 'PT409'; end if;
 return new;
end $$;
revoke all on function koi_private.mark_research_progress() from public,anon,authenticated;
create trigger research_progress after insert on koi_private.agent_findings
 for each row when (new.candidate is not null) execute function koi_private.mark_research_progress();

-- Older jobs may already have advanced past the attempt that created the candidate.
-- Quarantine those leases. Leave current owners able to finish their own work.
update koi_private.agent_jobs j set ready_at='infinity'
 where not finished and stop_state is null and exists(
  select from koi_private.agent_findings f where f.job_id=j.id and f.candidate is not null);
update koi_private.agent_jobs j set holder=null,deadline=null,stop_state='needs_human_review'
 where not finished and stop_state is null and ready_at='infinity' and
  (holder is null or deadline<=clock_timestamp() or exists(
   select from koi_private.agent_findings f where f.job_id=j.id and f.candidate is not null
    and (f.epoch<>j.epoch or f.agent<>j.holder)));

create function koi_private.guard_research_progress() returns trigger
language plpgsql security invoker set search_path=pg_catalog as $$
begin
 if new.epoch<>old.epoch or (new.holder is not null and new.holder is distinct from old.holder)
 then raise sqlstate 'PT409'; end if;
 new.ready_at:='infinity';
 if new.holder is null and not new.finished and new.stop_state is distinct from 'cancelled' then
  new.stop_state:='needs_human_review';
 end if;
 return new;
end $$;
revoke all on function koi_private.guard_research_progress() from public,anon,authenticated;
create trigger preserve_research_progress before update on koi_private.agent_jobs
 for each row when (old.ready_at='infinity' and not old.finished) execute function koi_private.guard_research_progress();

-- Expiry is visible immediately to jobs.list and to the admin summary, even
-- before the next poll. Do not expose an infinite retry date to clients.
create or replace function koi_private.job_info(j koi_private.agent_jobs, viewer uuid) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('id',j.id,'payload',j.payload,'day',j.run_day,'epoch',j.epoch,
  'status',case when j.stop_state is not null then j.stop_state when j.finished then 'completed'
            when j.target is not null and not exists(select from koi_private.prospect_candidates x
             where x.workspace_id=j.workspace_id and x.id=j.target and not x.blocked) then 'failed'
            when j.deadline>statement_timestamp() then 'leased'
            when j.ready_at='infinity' then 'needs_human_review'
            when j.epoch=3 then 'failed' else 'queued' end,
  'recovery',case when j.ready_at='infinity' and not j.finished and j.stop_state is distinct from 'cancelled'
    and coalesce(j.deadline<=statement_timestamp(),true) then 'partial_research' end,
  'mine',coalesce(j.holder=viewer and j.deadline>statement_timestamp(),false),
  'deadline',j.deadline,'renewals',j.renewals,'max_deadline',j.claimed_at+interval '90 minutes','refs',j.refs,'retry_at',case when j.stop_state is null and not j.finished and j.epoch<3 and isfinite(j.ready_at) then j.ready_at end)
$$;
revoke all on function koi_private.job_info(koi_private.agent_jobs,uuid) from public,anon,authenticated;
