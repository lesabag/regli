-- Hotfix C1a security state (read-only; no customer data). Output: k | v rows, sorted.
-- Compared against expected/c1a-predeploy.txt (before) and expected/c1a-postdeploy.txt
-- (after). Covers what the fingerprint does not: view options (security_invoker), exact
-- view definition/ACL, effective privileges of PUBLIC/anon/authenticated/service_role, the
-- policies that still apply to anon, and the overlap function's body and ACL.
select k, v from (
  select 'view def md5' as k, md5(pg_get_viewdef('public.provider_dispatchable_walk_requests'::regclass, true)) as v
  union all
  select 'view owner/kind', pg_get_userbyid(relowner)::text || '/' || relkind::text
    from pg_class where oid = 'public.provider_dispatchable_walk_requests'::regclass
  union all
  select 'view reloptions', coalesce(array_to_string(reloptions, ','), 'none')
    from pg_class where oid = 'public.provider_dispatchable_walk_requests'::regclass
  union all
  select 'view relacl', coalesce(relacl::text, 'NULL')
    from pg_class where oid = 'public.provider_dispatchable_walk_requests'::regclass
  union all
  select 'view column grants', count(*)::text
    from pg_attribute where attrelid = 'public.provider_dispatchable_walk_requests'::regclass and attnum > 0 and attacl is not null
  union all
  select 'view dependents', count(*)::text
    from pg_depend d join pg_rewrite rw on rw.oid = d.objid
    where d.classid = 'pg_rewrite'::regclass and d.refobjid = 'public.provider_dispatchable_walk_requests'::regclass
      and rw.ev_class <> 'public.provider_dispatchable_walk_requests'::regclass
  union all
  select 'view effective ' || r.role, coalesce(string_agg(p.priv, ',' order by p.priv), 'none')
    from unnest(array['public', 'anon', 'authenticated', 'service_role']) as r(role)
    left join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p(priv)
      on has_table_privilege(r.role, 'public.provider_dispatchable_walk_requests'::regclass, p.priv)
    group by r.role
  union all
  select 'walk_requests rls/force', relrowsecurity::text || '/' || relforcerowsecurity::text
    from pg_class where oid = 'public.walk_requests'::regclass
  union all
  select 'walk_requests policy ' || policyname, array_to_string(roles, ',') || ' ' || cmd || ' ' || permissive
           || ' expr_md5=' || md5(coalesce(qual, '') || '|' || coalesce(with_check, ''))
    from pg_policies where schemaname = 'public' and tablename = 'walk_requests'
  union all
  select 'walk_requests policies applying to anon', count(*)::text
    from pg_policy pol
    where pol.polrelid = 'public.walk_requests'::regclass
      and exists (select 1 from unnest(pol.polroles) as pr(oid)
                  where case when pr.oid = 0 then true else pg_has_role('anon', pr.oid, 'MEMBER') end)
  union all
  select 'overlap fn', pg_get_userbyid(p.proowner)::text || ' secdef=' || p.prosecdef::text || ' lang=' || l.lanname::text
           || ' cfg=' || coalesce(array_to_string(p.proconfig, ','), 'NULL') || ' src_md5=' || md5(p.prosrc)
    from pg_proc p join pg_language l on l.oid = p.prolang
    where p.oid = 'public.find_client_booking_overlaps(uuid,timestamptz,integer)'::regprocedure
  union all
  select 'overlap fn acl', coalesce(proacl::text, 'NULL')
    from pg_proc where oid = 'public.find_client_booking_overlaps(uuid,timestamptz,integer)'::regprocedure
  union all
  select 'overlap fn overloads', count(*)::text
    from pg_proc where pronamespace = 'public'::regnamespace and proname = 'find_client_booking_overlaps'
  union all
  select 'overlap fn execute ' || r.role, has_function_privilege(r.role, 'public.find_client_booking_overlaps(uuid,timestamptz,integer)'::regprocedure, 'EXECUTE')::text
    from unnest(array['public', 'anon', 'authenticated', 'service_role']) as r(role)
  union all
  select 'api role privileged membership', coalesce(string_agg(a.r || '->' || m.r, ','), 'none')
    from unnest(array['anon', 'authenticated']) as a(r), unnest(array['service_role', 'postgres', 'supabase_admin']) as m(r)
    where pg_has_role(a.r, m.r, 'MEMBER')
  union all
  select 'api role bypassrls/super', coalesce(string_agg(rolname::text, ','), 'none')
    from pg_roles where rolname in ('anon', 'authenticated') and (rolbypassrls or rolsuper)
) s
order by k;
