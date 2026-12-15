-- Hotfix C1b security state (read-only; no customer data). Output: k | v rows, sorted.
-- Compared against expected/c1b-predeploy.txt (before) and expected/c1b-postdeploy.txt
-- (after). Covers the booking access surface of authenticated users: every policy on
-- walk_requests / dispatch_attempts / dispatch_candidates (with exact expressions), RLS
-- flags, effective table privileges of the API roles, the overlap function (security mode,
-- language, configuration, body, ACL), the helpers the policies rely on, the
-- active_dispatch_offers view, the participant-dependent policies on other tables, and the
-- ownership guard surface: walk_requests triggers (definition, enabled state, firing order),
-- the guard and trigger function bodies/ACLs, the profiles privilege guard that is_admin()
-- relies on, auth.users triggers, and the SECURITY DEFINER functions that write walk_requests
-- or run dynamic SQL for the API roles.
select k, v from (
  select 'policy ' || tablename || ' ' || policyname as k,
         array_to_string(roles, ',') || ' ' || cmd || ' ' || permissive
           || ' expr_md5=' || md5(coalesce(qual, '') || '|' || coalesce(with_check, '')) as v
    from pg_policies where schemaname = 'public' and tablename in ('walk_requests', 'dispatch_attempts', 'dispatch_candidates')
  union all
  select 'policy count ' || t, (select count(*)::text from pg_policies where schemaname = 'public' and tablename = t)
    from unnest(array['walk_requests', 'dispatch_attempts', 'dispatch_candidates']) as t
  union all
  select 'rls/force ' || c.relname, c.relrowsecurity::text || '/' || c.relforcerowsecurity::text || ' owner=' || pg_get_userbyid(c.relowner)
    from pg_class c where c.oid in ('public.walk_requests'::regclass, 'public.dispatch_attempts'::regclass, 'public.dispatch_candidates'::regclass)
  union all
  select 'tblpriv ' || c.relname || ' ' || r.role, coalesce(string_agg(p.priv, ',' order by p.priv), 'none')
    from (values ('public.walk_requests'::regclass), ('public.dispatch_attempts'::regclass), ('public.dispatch_candidates'::regclass),
                 ('public.active_dispatch_offers'::regclass)) as t(oid)
    join pg_class c on c.oid = t.oid
    cross join unnest(array['public', 'anon', 'authenticated', 'service_role']) as r(role)
    left join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p(priv)
      on has_table_privilege(r.role, c.oid, p.priv)
    group by c.relname, r.role
  union all
  select 'column grants ' || c.relname, count(a.attnum)::text
    from pg_class c left join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and a.attacl is not null
    where c.oid in ('public.walk_requests'::regclass, 'public.dispatch_attempts'::regclass, 'public.dispatch_candidates'::regclass)
    group by c.relname
  union all
  select 'overlap fn', pg_get_userbyid(p.proowner)::text || ' secdef=' || p.prosecdef::text || ' lang=' || l.lanname::text
           || ' vol=' || p.provolatile::text || ' cfg=' || coalesce(array_to_string(p.proconfig, ','), 'NULL') || ' src_md5=' || md5(p.prosrc)
    from pg_proc p join pg_language l on l.oid = p.prolang
    where p.oid = 'public.find_client_booking_overlaps(uuid,timestamptz,integer)'::regprocedure
  union all
  select 'overlap fn result', pg_get_function_result('public.find_client_booking_overlaps(uuid,timestamptz,integer)'::regprocedure)
  union all
  select 'overlap fn acl', coalesce(proacl::text, 'NULL')
    from pg_proc where oid = 'public.find_client_booking_overlaps(uuid,timestamptz,integer)'::regprocedure
  union all
  select 'overlap fn overloads', count(*)::text
    from pg_proc where pronamespace = 'public'::regnamespace and proname = 'find_client_booking_overlaps'
  union all
  select 'helper ' || p.proname, pg_get_userbyid(p.proowner)::text || ' secdef=' || p.prosecdef::text
           || ' cfg=' || coalesce(array_to_string(p.proconfig, ','), 'NULL') || ' src_md5=' || md5(p.prosrc)
           || ' auth_exec=' || has_function_privilege('authenticated', p.oid, 'EXECUTE')::text
    from pg_proc p where p.oid in ('public.is_admin()'::regprocedure, 'auth.uid()'::regprocedure)
  union all
  select 'view active_dispatch_offers', pg_get_userbyid(c.relowner)::text || ' opts=' || coalesce(array_to_string(c.reloptions, ','), 'none')
           || ' def_md5=' || md5(pg_get_viewdef(c.oid, true))
    from pg_class c where c.oid = 'public.active_dispatch_offers'::regclass
  union all
  -- Policies on other tables whose expressions read walk_requests (participant checks).
  select 'dependent policy ' || tablename || ' ' || policyname,
         array_to_string(roles, ',') || ' ' || cmd || ' expr_md5=' || md5(coalesce(qual, '') || '|' || coalesce(with_check, ''))
    from pg_policies
    where schemaname = 'public' and tablename not in ('walk_requests', 'dispatch_attempts', 'dispatch_candidates')
      and (coalesce(qual, '') || coalesce(with_check, '')) ~ 'walk_requests'
  union all
  select 'api role privileged membership', coalesce(string_agg(a.r || '->' || m.r, ','), 'none')
    from unnest(array['anon', 'authenticated']) as a(r), unnest(array['service_role', 'postgres', 'supabase_admin']) as m(r)
    where pg_has_role(a.r, m.r, 'MEMBER')
  union all
  select 'api role bypassrls/super', coalesce(string_agg(rolname::text, ','), 'none')
    from pg_roles where rolname in ('anon', 'authenticated') and (rolbypassrls or rolsuper)
  union all
  select 'trigger walk_requests ' || t.tgname, 'enabled=' || t.tgenabled::text || ' def_md5=' || md5(pg_get_triggerdef(t.oid))
    from pg_trigger t where t.tgrelid = 'public.walk_requests'::regclass and not t.tgisinternal
  union all
  select 'trigger order walk_requests before-row', coalesce(string_agg(t.tgname, ',' order by t.tgname collate "C"), 'none')
    from pg_trigger t where t.tgrelid = 'public.walk_requests'::regclass and not t.tgisinternal and (t.tgtype & 3) = 3
  union all
  select 'trigger fn ' || f.name, coalesce((select pg_get_userbyid(p.proowner)::text || ' secdef=' || p.prosecdef::text || ' lang=' || l.lanname::text
           || ' cfg=' || coalesce(array_to_string(p.proconfig, ','), 'NULL') || ' src_md5=' || md5(p.prosrc) || ' acl=' || coalesce(p.proacl::text, 'NULL')
         from pg_proc p join pg_language l on l.oid = p.prolang
         where p.pronamespace = 'public'::regnamespace and p.proname = f.name), 'absent')
    from unnest(array['guard_walk_request_ownership', 'set_walk_request_scheduler_defaults', 'enforce_walk_request_pre_dispatch_state',
                      'guard_profile_privileged_columns']) as f(name)
  union all
  select 'trigger profiles ' || t.tgname, 'enabled=' || t.tgenabled::text || ' def_md5=' || md5(pg_get_triggerdef(t.oid))
    from pg_trigger t where t.tgrelid = 'public.profiles'::regclass and not t.tgisinternal and t.tgname = 'zzz_profiles_guard_privileged_columns'
  union all
  select 'trigger count auth.users', count(*)::text from pg_trigger where tgrelid = 'auth.users'::regclass and not tgisinternal
  union all
  select 'definer walk_requests writers', coalesce(string_agg(p.oid::regprocedure::text || ' owner=' || pg_get_userbyid(p.proowner)::text
           || ' acl=' || coalesce(p.proacl::text, 'NULL') || ' src_md5=' || md5(p.prosrc), '; ' order by p.oid::regprocedure::text), 'none')
    from pg_proc p
    where p.prosecdef and p.prosrc ~* '(update|insert[[:space:]]+into|delete[[:space:]]+from)[[:space:]]+(public\.)?"?walk_requests'
  union all
  select 'definer dynamic sql api-executable', coalesce(string_agg(p.oid::regprocedure::text, '; ' order by p.oid::regprocedure::text), 'none')
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.prosecdef and p.prorettype <> 'event_trigger'::regtype and p.prosrc ~* 'execute[[:space:]]'
      and n.nspname not in ('pg_catalog', 'information_schema', 'auth', 'storage', 'realtime', 'vault', 'extensions',
                            'graphql', 'graphql_public', 'pgbouncer', 'supabase_functions', 'net', 'cron', 'pgsodium')
      and (has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE'))
) s
order by k;
