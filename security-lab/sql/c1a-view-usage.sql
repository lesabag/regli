-- Hotfix C1a: cumulative pg_stat_statements calls on the view / overlap RPC per API role
-- (read-only; counts only, no query text, no customer data). Statements denied by
-- privileges are not recorded, so this detects live callers only BEFORE C1a is applied.
select k, v from (
  select 'view calls ' || r.role as k, coalesce((select sum(calls) from extensions.pg_stat_statements
      where userid = r.role::regrole and query ilike '%provider_dispatchable_walk_requests%'), 0)::text as v
    from unnest(array['anon', 'authenticated']) as r(role)
  union all select 'overlap calls anon', coalesce((select sum(calls) from extensions.pg_stat_statements
      where userid = 'anon'::regrole and query ilike '%find_client_booking_overlaps%'), 0)::text
  union all select 'pgss stats_reset', (select stats_reset::text from extensions.pg_stat_statements_info)
  union all select 'pgss dealloc', (select dealloc::text from extensions.pg_stat_statements_info)
) s order by k;
