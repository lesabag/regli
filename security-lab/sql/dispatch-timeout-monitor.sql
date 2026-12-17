-- Dispatch timeout reliability monitor (read-only; counts and timings only, no customer data,
-- no cron command text). One statement, "k | v" rows. Healthy after 2026121701/02:
--   schedule '5 seconds' active, ~120 runs / 10 min, 0 failed, max gap <= ~6 s, short runs,
--   0 stuck expired offers, 0 advance failures, deadlock counter flat between checks.
with job as (select jobid from cron.job where jobname = 'advance-dispatch'),
runs as (
  select d.start_time, d.end_time, d.status,
         extract(epoch from d.start_time - lag(d.start_time) over (order by d.start_time)) as gap_s,
         extract(epoch from d.end_time - d.start_time) * 1000 as dur_ms
  from cron.job_run_details d where d.jobid = (select jobid from job) and d.start_time > now() - interval '10 minutes'
),
adv as (
  select extract(epoch from b.created_at - a.expires_at) as lat_s
  from public.dispatch_attempts a
  join public.dispatch_attempts b on b.request_id = a.request_id and b.attempt_no > a.attempt_no
   and b.attempt_no = (select min(c.attempt_no) from public.dispatch_attempts c where c.request_id = a.request_id and c.attempt_no > a.attempt_no)
  where a.status = 'expired' and a.expires_at > now() - interval '24 hours'
)
select k, v from (
  select 1 as o, 'cron advance-dispatch schedule / active' as k,
         coalesce((select schedule || ' / ' || active from cron.job where jobname = 'advance-dispatch'), 'MISSING') as v
  union all select 2, 'cron advance-dispatch command md5 (reviewed 73037ef4...)',
         coalesce((select md5(command) from cron.job where jobname = 'advance-dispatch'), 'MISSING')
  union all select 3, 'runs 10 min: succeeded / failed / running',
         (select count(*) filter (where status = 'succeeded') || ' / ' || count(*) filter (where status not in ('succeeded', 'running', 'starting')) || ' / ' || count(*) filter (where status in ('running', 'starting')) from runs)
  union all select 4, 'runs 10 min: max gap s / duration p50 ms / max ms',
         (select coalesce(round(max(gap_s)::numeric, 1)::text, '-') || ' / ' || coalesce(round((percentile_cont(0.5) within group (order by dur_ms))::numeric, 1)::text, '-') || ' / ' || coalesce(round(max(dur_ms)::numeric, 1)::text, '-') from runs)
  union all select 5, 'STUCK: expired pending offers on open unassigned bookings (> 15 s past expiry)',
         (select count(*)::text from public.dispatch_attempts da join public.walk_requests wr on wr.id = da.request_id
          where da.status = 'pending' and da.expires_at < now() - interval '15 seconds' and wr.status = 'open' and wr.walker_id is null)
  union all select 6, 'expired pending offers on closed/assigned bookings (> 15 s, sweep cleanup)',
         (select count(*)::text from public.dispatch_attempts da join public.walk_requests wr on wr.id = da.request_id
          where da.status = 'pending' and da.expires_at < now() - interval '15 seconds' and (wr.status <> 'open' or wr.walker_id is not null))
  union all select 7, 'offer -> next offer after expiry, 24 h: count / p50 s / max s',
         (select count(*) || ' / ' || coalesce(round((percentile_cont(0.5) within group (order by lat_s))::numeric, 1)::text, '-') || ' / ' || coalesce(round(max(lat_s)::numeric, 1)::text, '-') from adv)
  union all select 8, 'events 24 h: dispatch_timeout_advanced / dispatch_timeout_reported / dispatch_declined',
         (select count(*) filter (where event_type = 'dispatch_timeout_advanced') || ' / ' || count(*) filter (where event_type = 'dispatch_timeout_reported') || ' / ' || count(*) filter (where event_type = 'dispatch_declined')
          from public.dispatch_events where created_at > now() - interval '24 hours')
  union all select 9, 'events 24 h: dispatch_timeout_advance_failed (must be 0)',
         (select count(*)::text from public.dispatch_events where created_at > now() - interval '24 hours' and event_type = 'dispatch_timeout_advance_failed')
  union all select 10, 'events 24 h: dispatch_accept_rejected by reason',
         coalesce((select string_agg(r || '=' || n, ', ' order by r) from (select payload ->> 'reason' as r, count(*) as n from public.dispatch_events
          where created_at > now() - interval '24 hours' and event_type = 'dispatch_accept_rejected' group by 1) x), 'none')
  union all select 11, 'events 24 h: dispatch_decline_ignored by reason',
         coalesce((select string_agg(coalesce(r, 'legacy') || '=' || n, ', ' order by r) from (select payload ->> 'reason' as r, count(*) as n from public.dispatch_events
          where created_at > now() - interval '24 hours' and event_type = 'dispatch_decline_ignored' group by 1) x), 'none')
  union all select 12, 'deadlocks (pg_stat_database, cumulative; compare between checks)',
         (select deadlocks::text from pg_stat_database where datname = current_database())
  union all select 13, 'cron.job_run_details rows / size',
         (select count(*) || ' / ' || pg_size_pretty(pg_total_relation_size('cron.job_run_details')) from cron.job_run_details)
) s order by o;
