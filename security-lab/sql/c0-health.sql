-- Hotfix C0 deployment health (read-only; last 10 minutes). Run before and after every step:
--   REGLI_EXPECTED_PROJECT_REF=<ref> security-lab/scripts/remote-readonly-query.sh security-lab/sql/c0-health.sql
-- cron 29 (run-scheduled-dispatch) is the only pg_net job, so net._http_response holds its
-- ACTUAL HTTP outcomes. Response bodies are classified, never selected.
-- Expected after C0: only "http 200 run-scheduled-dispatch-ok" (about 10 per 10 minutes), zero
-- AUTH-REJECTED / 5xx, cron 29 and 33 runs succeeded, no stuck pending attempts.
select k, v from (
  select 'cron29 http ' || coalesce(r.status_code::text, 'none') || ' '
         || case when r.timed_out then 'TIMEOUT'
                 when r.error_msg is not null then 'TRANSPORT-ERROR'
                 when r.content ~ '"scanned"' then 'run-scheduled-dispatch-ok'
                 when r.content ~ '"(Unauthorized|Forbidden)"' then 'AUTH-REJECTED'
                 when r.content ~ '"Server misconfigured"' then 'MISCONFIGURED'
                 else 'other' end as k,
         count(*)::text as v
    from net._http_response r where r.created > now() - interval '10 minutes' group by 1
  union all select 'cron' || d.jobid || ' runs ' || d.status, count(*)::text
    from cron.job_run_details d where d.jobid in (29, 33) and d.start_time > now() - interval '10 minutes' group by d.jobid, d.status
  union all select 'cron33 last run', coalesce((select status || ' ' || to_char(end_time, 'HH24:MI:SS') from cron.job_run_details where jobid = 33 order by start_time desc limit 1), 'none')
  union all select 'dispatch pending attempts expired > 2 min (stuck)', count(*)::text
    from public.dispatch_attempts where status = 'pending' and expires_at < now() - interval '2 minutes'
  union all select 'dispatch attempts created (10 min)', count(*)::text
    from public.dispatch_attempts where created_at > now() - interval '10 minutes'
  union all select 'scheduled open unassigned due within 5 min, idle', count(*)::text
    from public.walk_requests where booking_timing = 'scheduled' and status = 'open' and walker_id is null
      and scheduled_for < now() + interval '5 minutes' and smart_dispatch_state = 'idle'
  union all select 'c0 recorded', (select (count(*) > 0)::text from supabase_migrations.schema_migrations where version = '2026120901')
) s order by k;
