-- Lab isolation probe. Read-only. Output: "k | v" rows; any row means the lab
-- could reach (or has queued a call to) an external integration, and the harness
-- refuses to continue.
select k, v from (
  -- The only tolerated job: the production dispatch expiry sweep 'advance-dispatch' with its
  -- reviewed, byte-identical command (seeded by run-dispatch-timeout.sh). It only calls
  -- public.process_expired_dispatch_attempts, which the outbound_caller probe below covers.
  -- Any other job, or any change to that command, fails isolation.
  select 'cron_jobs' as k, count(*)::text as v from cron.job
  where not (jobname = 'advance-dispatch' and md5(command) = '73037ef453edc5996abaf99c5f41751a')
  having count(*) > 0
  union all
  select 'db_webhook_hooks', count(*)::text from supabase_functions.hooks having count(*) > 0
  union all
  select 'pg_net_queued_requests', count(*)::text from net.http_request_queue having count(*) > 0
  union all
  select 'pg_net_responses', count(*)::text from net._http_response having count(*) > 0
  union all
  select 'foreign_servers', count(*)::text from pg_catalog.pg_foreign_server having count(*) > 0
  union all
  select 'subscriptions', count(*)::text from pg_catalog.pg_subscription having count(*) > 0
  union all
  select 'outbound_extension', extname from pg_catalog.pg_extension
  where extname in ('http', 'dblink', 'postgres_fdw', 'wrappers', 'pg_http')
  union all
  select 'outbound_caller', p.oid::regprocedure::text
  from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace ns on ns.oid = p.pronamespace
  where ns.nspname not in ('pg_catalog', 'information_schema', 'net', 'cron', 'vault', 'extensions',
                           'supabase_functions', 'auth', 'storage', 'realtime', '_realtime',
                           'graphql', 'graphql_public', 'pgbouncer', 'pgsodium', 'supabase_migrations')
    and not exists (select 1 from pg_catalog.pg_depend d
                    where d.classid = 'pg_catalog.pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
    and p.prosrc ~* '(net\s*\.\s*http_|"net"\s*\.|http_request|\mdblink|vault\s*\.|"vault"\s*\.|\mhttp_(get|post|put|delete)\s*\()'
) s
order by k, v;
