-- Dispatch timeout reliability pre-deployment check (read-only). Mirrors the fail-closed
-- preconditions of 2026121701 / 2026121702 against production. Every row must read OK.
select k, v from (
  select 1 as o, 'fn ' || sig as k,
         case when to_regprocedure('public.' || sig) is null then 'MISSING'
              when md5(pg_get_functiondef(to_regprocedure('public.' || sig))) = want
               and (select p.proowner::regrole::text || ' ' || p.proacl::text || ' ' || p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.' || sig))
                   = 'postgres {postgres=X/postgres,service_role=X/postgres} true' then 'OK'
              else 'DIFFERS' end as v
  from (values ('accept_dispatch_attempt(uuid,uuid,uuid)', 'b0b682b1743894ef71f96d2adbb6112c'),
               ('advance_dispatch_request(uuid,integer)', '72a2875dd674bbcf183a7a640590b7ff'),
               ('decline_dispatch_attempt(uuid,uuid,uuid,integer)', '641b5577e3a4aea6658d4a3f77ea172e'),
               ('process_expired_dispatch_attempts(integer,integer)', '32389854e7eb87f333b868bb9574ea17')) f(sig, want)
  union all select 2, 'fn log_dispatch_event(uuid,uuid,text,jsonb)',
         case when to_regprocedure('public.log_dispatch_event(uuid,uuid,text,jsonb)') is null then 'MISSING' else 'OK' end
  union all select 3, 'pg_cron >= 1.5 (second intervals)',
         case when string_to_array((select extversion from pg_extension where extname = 'pg_cron'), '.')::int[] >= array[1, 5] then 'OK ' || (select extversion from pg_extension where extname = 'pg_cron') else 'TOO_OLD' end
  union all select 4, 'cron advance-dispatch: one job, reviewed command, postgres/postgres, active, * * * * *',
         case when (select count(*) from cron.job where jobname = 'advance-dispatch') <> 1 then 'JOB_COUNT ' || (select count(*) from cron.job where jobname = 'advance-dispatch')
              when (select md5(command) = '73037ef453edc5996abaf99c5f41751a' and username = 'postgres' and database = 'postgres' and active and schedule = '* * * * *'
                    from cron.job where jobname = 'advance-dispatch') then 'OK jobid=' || (select jobid from cron.job where jobname = 'advance-dispatch')
              else 'DIFFERS' end
  union all select 5, 'migrations 2026121701/02 not yet applied',
         case when exists (select 1 from supabase_migrations.schema_migrations where version in ('2026121701', '2026121702')) then 'ALREADY_APPLIED' else 'OK' end
  union all select 6, 'pending attempts right now (informational)',
         (select count(*)::text from public.dispatch_attempts where status = 'pending')
) s order by o, k;
