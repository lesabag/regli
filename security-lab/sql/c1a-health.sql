-- Hotfix C1a deployment health gate (read-only; counts only, no customer data, no cron
-- command text). "gate:" rows must equal expected/c1a-health-ok.txt; "info:" rows are
-- reported only. Used before and after the migration and in each monitoring window.
select k, v from (
  select 'gate: cron29 active' as k, coalesce((select active::text from cron.job where jobid = 29), 'missing') as v
  union all select 'gate: cron33 active', coalesce((select active::text from cron.job where jobid = 33), 'missing')
  union all select 'gate: cron29 succeeded within 3 min', (exists (select 1 from cron.job_run_details where jobid = 29 and status = 'succeeded' and end_time > now() - interval '3 minutes'))::text
  union all select 'gate: cron33 succeeded within 3 min', (exists (select 1 from cron.job_run_details where jobid = 33 and status = 'succeeded' and end_time > now() - interval '3 minutes'))::text
  union all select 'gate: cron29/33 failed runs (30 min)', count(*)::text from cron.job_run_details where jobid in (29, 33) and status <> 'succeeded' and start_time > now() - interval '30 minutes' and status <> 'running'
  union all select 'gate: cron29 http auth/misconfigured (30 min)', count(*)::text from net._http_response where created > now() - interval '30 minutes' and content ~ '"(Unauthorized|Forbidden|Server misconfigured)"'
  union all select 'gate: stuck pending attempts (expired > 2 min)', count(*)::text from public.dispatch_attempts where status = 'pending' and expires_at < now() - interval '2 minutes'
  union all select 'gate: requests with 2+ pending attempts', count(*)::text from (select request_id from public.dispatch_attempts where status = 'pending' group by 1 having count(*) > 1) x
  union all select 'gate: overdue scheduled (open, unassigned, idle, due > 2 min)', count(*)::text from public.walk_requests
    where booking_timing = 'scheduled' and status = 'open' and walker_id is null and scheduled_for < now() - interval '2 minutes' and coalesce(smart_dispatch_state::text, 'idle') = 'idle'
  union all select 'gate: stuck dispatching (expired > 2 min, no pending attempt)', count(*)::text from public.walk_requests w
    where w.status = 'open' and w.smart_dispatch_state::text = 'dispatching' and w.smart_dispatch_expires_at < now() - interval '2 minutes'
      and not exists (select 1 from public.dispatch_attempts a where a.request_id = w.id and a.status = 'pending')
  union all select 'info: cron29 http timeouts/transport errors (30 min)', count(*)::text from net._http_response where created > now() - interval '30 minutes' and (timed_out or error_msg is not null)
  union all select 'info: requests created (30 min)', count(*)::text from public.walk_requests where created_at > now() - interval '30 minutes'
  union all select 'info: requests updated (30 min)', count(*)::text from public.walk_requests where updated_at > now() - interval '30 minutes'
) s order by k;
