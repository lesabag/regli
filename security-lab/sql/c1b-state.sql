-- Hotfix C1b security state (read-only; no customer data). Output: k | v rows, sorted.
-- Compared against expected/c1b-predeploy.txt (before) and expected/c1b-postdeploy.txt
-- (after). Covers the booking access surface of authenticated users: every policy on
-- walk_requests / dispatch_attempts / dispatch_candidates (with exact expressions), RLS
-- flags, effective table privileges of the API roles, the overlap function (security mode,
-- language, configuration, body, ACL), the helpers the policies rely on, the
-- active_dispatch_offers view, and the participant-dependent policies on other tables.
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
) s
order by k;
