-- Hotfix C0 pre-deployment state (read-only; run through remote-readonly-query.sh or psql).
-- Every row must equal security-lab/expected/c0-predeploy.txt before the C0 migration may be
-- applied. Covers what the security fingerprint does not: the view definition and options,
-- the migration's own preconditions, SQL / cron / policy dependencies and Hotfix A state.
-- No credential is selected or hashed: cron 33 has none; cron 29's JWT is masked before hashing.
select k, v from (
  -- view: exact reviewed definition and options
  select 'view relkind/owner' as k, c.relkind::text || ' ' || pg_get_userbyid(c.relowner) as v
    from pg_class c where c.oid = 'public.active_dispatch_offers'::regclass
  union all select 'view def md5', md5(pg_get_viewdef('public.active_dispatch_offers'::regclass, true))
  union all select 'view reloptions', coalesce((select array_to_string(reloptions, ',') from pg_class where oid = 'public.active_dispatch_offers'::regclass), '-')
  union all select 'view acl', (select relacl::text from pg_class where oid = 'public.active_dispatch_offers'::regclass)
  union all select 'view dependent views', count(*)::text from pg_depend d join pg_rewrite r on r.oid = d.objid
    where d.classid = 'pg_rewrite'::regclass and d.refobjid = 'public.active_dispatch_offers'::regclass
      and r.ev_class <> 'public.active_dispatch_offers'::regclass
  -- the migration's view precondition, evaluated exactly as the migration does
  union all select 'view migration precondition',
    (select (d ~ '\mwr\.walker_id IS NULL$'
             and d !~* '\m(ORDER BY|LIMIT|OFFSET|GROUP BY|HAVING|UNION|INTERSECT|EXCEPT|WINDOW|FETCH)\M'
             and d ~ '\mJOIN dispatch_candidates dc ON\M')::text
       from (select btrim(pg_get_viewdef('public.active_dispatch_offers'::regclass, true), E' \n\t;') as d) s)
  -- functions: exact signatures, no extra overloads
  union all select 'fn overloads', count(*)::text from pg_proc
    where pronamespace = 'public'::regnamespace
      and proname in ('accept_dispatch_attempt', 'decline_dispatch_attempt', 'advance_dispatch_request', 'process_expired_dispatch_attempts', 'log_dispatch_event')
  union all select 'fn ' || p.oid::regprocedure::text,
    'owner=' || pg_get_userbyid(p.proowner) || ' secdef=' || p.prosecdef::text || ' cfg=' || coalesce(array_to_string(p.proconfig, ','), '-')
    || ' md5=' || md5(p.prosrc) || ' acl=' || coalesce(p.proacl::text, '-')
    from pg_proc p where p.pronamespace = 'public'::regnamespace
      and p.proname in ('accept_dispatch_attempt', 'decline_dispatch_attempt', 'advance_dispatch_request', 'process_expired_dispatch_attempts', 'log_dispatch_event')
  -- privilege preconditions of the migration
  union all select 'api role privileged membership', coalesce((select string_agg(r || '->' || m, ',' order by r, m)
      from unnest(array['anon', 'authenticated']) r, unnest(array['service_role', 'postgres', 'supabase_admin']) m
      where pg_has_role(r, m, 'MEMBER')), 'none')
  union all select 'api role create on public', (has_schema_privilege('anon', 'public', 'CREATE') or has_schema_privilege('authenticated', 'public', 'CREATE'))::text
  -- SQL callers (other functions whose body names a C0 object)
  union all select 'sql callers', coalesce((select string_agg(distinct p.proname || ' secdef=' || p.prosecdef::text || ' owner=' || pg_get_userbyid(p.proowner), '; ')
      from pg_proc p where p.pronamespace = 'public'::regnamespace
        and p.prosrc ~ '\m(accept_dispatch_attempt|decline_dispatch_attempt|advance_dispatch_request|process_expired_dispatch_attempts|log_dispatch_event|active_dispatch_offers)\M'), 'none')
  union all select 'trigger callers', count(*)::text from pg_trigger t join pg_proc p on p.oid = t.tgfoid
    where p.proname in ('accept_dispatch_attempt', 'decline_dispatch_attempt', 'advance_dispatch_request', 'process_expired_dispatch_attempts', 'log_dispatch_event')
  union all select 'policies naming view', count(*)::text from pg_policies where qual ~ 'active_dispatch_offers' or with_check ~ 'active_dispatch_offers'
  -- cron: job 33 is the only SQL caller; job 29 is the Edge (HTTP) caller
  union all select 'cron jobs naming C0 objects', coalesce((select string_agg(jobid::text, ',' order by jobid) from cron.job
      where command ~ '\m(accept_dispatch_attempt|decline_dispatch_attempt|advance_dispatch_request|process_expired_dispatch_attempts|log_dispatch_event|active_dispatch_offers)\M'), 'none')
  union all select 'cron 33', (select username || ' active=' || active::text || ' schedule=' || schedule || ' cmd_md5=' || md5(command) from cron.job where jobid = 33)
  union all select 'cron 29', (select jobname || ' ' || username || ' active=' || active::text || ' schedule=' || schedule || ' bearer_jwts='
      || (select count(*) from regexp_matches(command, 'Bearer eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', 'g'))::text
      || ' masked_cmd_md5=' || md5(regexp_replace(command, 'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', '<JWT>', 'g')) from cron.job where jobid = 29)
  -- Hotfix A still intact; C0 not yet recorded
  union all select 'hotfix a state', 'guard_fn_exists=' || (to_regprocedure('public.guard_profile_privileged_columns()') is not null)::text
    || ' trigger_exists=' || exists(select 1 from pg_trigger where tgname = 'zzz_profiles_guard_privileged_columns')::text
    || ' anon_exec_5arg=' || has_function_privilege('anon', 'public.credit_walker_wallet(uuid,uuid,numeric,text,text)', 'EXECUTE')::text
    || ' recorded=' || (select (count(*) > 0)::text from supabase_migrations.schema_migrations where version = '2026120701')
  union all select 'c0 recorded', (select (count(*) > 0)::text from supabase_migrations.schema_migrations where version = '2026120901')
) s order by k;
