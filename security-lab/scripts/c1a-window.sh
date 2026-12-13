#!/usr/bin/env bash
# Hotfix C1a monitoring window (read-only; counts only, no customer data, no secrets).
#   c1a-window.sh <start ISO UTC> <end ISO UTC>
# Reports dispatch / booking / notification activity in [start, end), the health gates, and
# re-verifies that the C1a state is still exactly expected/c1a-postdeploy.txt.
set -euo pipefail
umask 077
S="${1:?usage: c1a-window.sh <start ISO UTC> <end ISO UTC>}"; E="${2:?end}"
[[ "$S" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$ && "$E" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$ ]] || { echo "ISO UTC timestamps required" >&2; exit 64; }
LAB="$(cd "$(dirname "$0")/.." && pwd)"
D="$(mktemp -d /tmp/regli-c1a-window.XXXXXX)"
q() { REGLI_EXPECTED_PROJECT_REF=proexrcjtijepaiupvqp "$LAB/scripts/remote-readonly-query.sh" "$1" 2>/dev/null; }
cat >"$D/w.sql" <<SQL
select k, v from (
  select 'cron' || d.jobid || ' runs ' || d.status as k, count(*)::text as v from cron.job_run_details d where d.jobid in (29, 33) and d.start_time >= '$S' and d.start_time < '$E' group by d.jobid, d.status
  union all select 'cron29 http ' || case when r.timed_out then 'TIMEOUT' when r.error_msg is not null then 'TRANSPORT-ERROR' when r.content ~ '"scanned"' then 'ok'
      when r.content ~ '"(Unauthorized|Forbidden)"' then 'AUTH-REJECTED' when r.content ~ '"Server misconfigured"' then 'MISCONFIGURED' else 'other' end, count(*)::text
    from net._http_response r where r.created >= '$S' and r.created < '$E' group by 1
  union all select 'event ' || event_type, count(*)::text from public.dispatch_events where created_at >= '$S' and created_at < '$E' group by event_type
  union all select 'attempts created ' || status::text, count(*)::text from public.dispatch_attempts where created_at >= '$S' and created_at < '$E' group by status
  union all select 'requests created ' || coalesce(booking_timing, '-') || ' ' || status, count(*)::text from public.walk_requests where created_at >= '$S' and created_at < '$E' group by 1
  union all select 'requests updated (any)', count(*)::text from public.walk_requests where updated_at >= '$S' and updated_at < '$E'
  union all select 'requests cancelled (updated in window)', count(*)::text from public.walk_requests where status = 'cancelled' and updated_at >= '$S' and updated_at < '$E'
  union all select 'requests completed (updated in window)', count(*)::text from public.walk_requests where status = 'completed' and updated_at >= '$S' and updated_at < '$E'
  union all select 'tracking updates (last_location_update in window)', count(*)::text from public.walk_requests where last_location_update >= '$S' and last_location_update < '$E'
  union all select 'ratings created', count(*)::text from public.ratings where created_at >= '$S' and created_at < '$E'
  union all select 'pgss provider_dispatchable_walk_requests calls ' || userid::regrole::text || ' (cumulative; baseline authenticated 13452)', sum(calls)::text
    from extensions.pg_stat_statements where query ilike '%provider_dispatchable_walk_requests%' and userid in ('anon'::regrole, 'authenticated'::regrole) group by userid
  union all select 'pgss find_client_booking_overlaps calls ' || userid::regrole::text || ' (cumulative)', sum(calls)::text
    from extensions.pg_stat_statements where query ilike '%find_client_booking_overlaps%' and userid in ('anon'::regrole, 'authenticated'::regrole) group by userid
  union all select 'notifications ' || type, count(*)::text from public.notifications where created_at >= '$S' and created_at < '$E' group by type
) s order by k;
SQL
echo "== activity $S .. $E"; q "$D/w.sql"
echo "== health gates"; q "$LAB/sql/c1a-health.sql" | tee "$D/health.txt"
diff <(grep '^gate:' "$D/health.txt") "$LAB/expected/c1a-health-ok.txt" >/dev/null && echo "HEALTH: PASS" || echo "HEALTH: FAIL"
echo "== C1a state"; q "$LAB/sql/c1a-state.sql" >"$D/c1a.txt"
diff "$LAB/expected/c1a-postdeploy.txt" "$D/c1a.txt" >/dev/null && echo "C1a STATE: PASS (equals expected/c1a-postdeploy.txt)" || { echo "C1a STATE: FAIL"; diff "$LAB/expected/c1a-postdeploy.txt" "$D/c1a.txt" || true; }
rm -rf "$D"
