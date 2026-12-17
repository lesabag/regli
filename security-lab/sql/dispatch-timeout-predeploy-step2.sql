-- Dispatch timeout reliability, step 2 (2026121702, cron every 5 s) pre-deployment check
-- (read-only). Mirrors the fail-closed preconditions of 2026121702 and requires step 1
-- (2026121701) to be applied with its reviewed post-state. Every gate row must read OK.
select k, v from (
  select 1 as o, 'fn ' || sig as k,
         case when to_regprocedure('public.' || sig) is null then 'MISSING'
              when md5(pg_get_functiondef(to_regprocedure('public.' || sig))) = want
               and (select p.proowner::regrole::text || ' ' || p.proacl::text || ' ' || p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.' || sig))
                   = 'postgres {postgres=X/postgres,service_role=X/postgres} true' then 'OK'
              else 'DIFFERS' end as v
  from (values ('accept_dispatch_attempt(uuid,uuid,uuid)', 'f3654f3d799581bcc56edd17b79e3fe7'),
               ('advance_dispatch_request(uuid,integer)', '72a2875dd674bbcf183a7a640590b7ff'),
               ('decline_dispatch_attempt(uuid,uuid,uuid,integer)', '986be83d0dbd227f101725e40ce6581d'),
               ('process_expired_dispatch_attempts(integer,integer)', '9f8c6e152a872ae681c80e349b89b670')) f(sig, want)
  union all select 3, 'pg_cron >= 1.5 (second intervals)',
         case when string_to_array((select extversion from pg_extension where extname = 'pg_cron'), '.')::int[] >= array[1, 5] then 'OK ' || (select extversion from pg_extension where extname = 'pg_cron') else 'TOO_OLD' end
  union all select 4, 'cron advance-dispatch: one job, reviewed command, postgres/postgres, active, * * * * *',
         case when (select count(*) from cron.job where jobname = 'advance-dispatch') <> 1 then 'JOB_COUNT ' || (select count(*) from cron.job where jobname = 'advance-dispatch')
              when (select md5(command) = '73037ef453edc5996abaf99c5f41751a' and username = 'postgres' and database = 'postgres' and active and schedule = '* * * * *'
                    from cron.job where jobname = 'advance-dispatch') then 'OK jobid=' || (select jobid from cron.job where jobname = 'advance-dispatch')
              else 'DIFFERS' end
  union all select 5, 'migration 2026121701 applied, 2026121702 not',
         case when exists (select 1 from supabase_migrations.schema_migrations where version = '2026121701')
               and not exists (select 1 from supabase_migrations.schema_migrations where version = '2026121702') then 'OK' else 'DIFFERS' end
  union all select 6, 'events since step 1: dispatch_timeout_advance_failed',
         case when (select count(*) from public.dispatch_events where event_type = 'dispatch_timeout_advance_failed') = 0 then 'OK' else 'FAILURES' end
  union all select 7, 'pending attempts right now (informational)',
         (select count(*)::text from public.dispatch_attempts where status = 'pending')
) s order by o, k;
