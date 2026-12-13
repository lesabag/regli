-- Security Hotfix C1a: anonymous booking access containment
--   1. public.provider_dispatchable_walk_requests (owner postgres, no security_invoker, so
--      it bypasses RLS) granted SELECT/INSERT/UPDATE/DELETE on every open booking to anon
--      and to every authenticated user, including address, notes, coordinates and the
--      Stripe client secret. No current or historical client, Edge Function, SQL function,
--      policy, view or cron job uses it. API roles lose every privilege; the view runs
--      with the caller's rights from now on (security_invoker), so even a future grant
--      cannot bypass walk_requests RLS again. service_role keeps its existing grant.
--   2. Five walk_requests policies were declared for PUBLIC (which includes anon):
--      wr_client_select, wr_client_update, wr_walker_select, wr_walker_update,
--      wr_walker_dispatch_offer_select. wr_walker_select / wr_walker_update admit every
--      open authorized or paid booking without checking the caller, so anon could read
--      and update them. They are restricted to authenticated; their expressions are not
--      changed (authenticated behaviour is identical; tightening them is Hotfix C1b).
--   3. find_client_booking_overlaps (SECURITY DEFINER) does not check the caller and was
--      executable by PUBLIC and anon. anon and PUBLIC lose EXECUTE; authenticated (client
--      app, ClientDashboard scheduled-booking overlap check) and service_role keep it.
--
-- Not in scope (Hotfix C1b): authenticated cross-tenant reads/updates through the
-- walk_requests policies, the overlap function's missing caller check, profile role
-- switching, financial columns and stripe_client_secret visibility to authenticated users.
--
-- Forward-only, no data changes. Every statement runs in the migration runner's single
-- transaction. Preconditions pin the exact reviewed production state (view definition,
-- owner, options and ACL; all 14 walk_requests policies; the function's signature, body,
-- owner, configuration and ACL); any drift aborts the whole file before anything changes.
-- Policy expressions are compared as deparsed by pg_policies, which qualifies names that
-- are not on search_path, so search_path is fixed for this transaction.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = public, extensions;

-- ---------------------------------------------------------------------------
-- 0. Preconditions
-- ---------------------------------------------------------------------------
do $$
declare
  v_view   constant regclass := to_regclass('public.provider_dispatchable_walk_requests');
  v_table  constant regclass := to_regclass('public.walk_requests');
  v_fn     constant regprocedure := to_regprocedure('public.find_client_booking_overlaps(uuid,timestamptz,integer)');
  v_member text;
  v_diff   text;
  r        record;
begin
  -- Revoking from API roles is only meaningful if they cannot act as a privileged role.
  select string_agg(a || '->' || m, ', ') into v_member
  from unnest(array['anon', 'authenticated']) as a,
       unnest(array['service_role', 'postgres', 'supabase_admin']) as m
  where pg_catalog.pg_has_role(a, m, 'MEMBER');
  if v_member is not null then
    raise exception 'C1a precondition: API role has privileged membership: %', v_member;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname in ('anon', 'authenticated') and (rolbypassrls or rolsuper)) then
    raise exception 'C1a precondition: an API role bypasses RLS';
  end if;
  if pg_catalog.has_schema_privilege('anon', 'public', 'CREATE')
     or pg_catalog.has_schema_privilege('authenticated', 'public', 'CREATE') then
    raise exception 'C1a precondition: API roles can create objects in schema public';
  end if;

  -- View: exact reviewed definition, owner, options and ACL; nothing depends on it.
  if v_view is null or (select relkind from pg_catalog.pg_class where oid = v_view) <> 'v' then
    raise exception 'C1a precondition: public.provider_dispatchable_walk_requests is not a view';
  end if;
  select pg_catalog.pg_get_userbyid(relowner) as owner, reloptions, relacl::text as acl into r
  from pg_catalog.pg_class where oid = v_view;
  if r.owner <> 'postgres' then
    raise exception 'C1a precondition: provider_dispatchable_walk_requests owned by % (expected postgres)', r.owner;
  end if;
  if r.reloptions is not null then
    raise exception 'C1a precondition: provider_dispatchable_walk_requests has options % (expected none)', r.reloptions;
  end if;
  if r.acl is distinct from '{postgres=arwdDxtm/postgres,anon=arwdDxtm/postgres,authenticated=arwdDxtm/postgres,service_role=arwdDxtm/postgres}' then
    raise exception 'C1a precondition: unexpected provider_dispatchable_walk_requests ACL %', r.acl;
  end if;
  if exists (select 1 from pg_catalog.pg_attribute where attrelid = v_view and attnum > 0 and attacl is not null) then
    raise exception 'C1a precondition: provider_dispatchable_walk_requests has column-level grants';
  end if;
  if md5(pg_catalog.pg_get_viewdef(v_view, true)) <> '06a3e4411fea65691d7a5b0066eeda3c' then
    raise exception 'C1a precondition: unexpected provider_dispatchable_walk_requests definition; review before applying';
  end if;
  if exists (select 1 from pg_catalog.pg_depend d join pg_catalog.pg_rewrite rw on rw.oid = d.objid
             where d.classid = 'pg_catalog.pg_rewrite'::regclass
               and d.refobjid = v_view
               and rw.ev_class <> v_view) then
    raise exception 'C1a precondition: other views depend on provider_dispatchable_walk_requests';
  end if;

  -- walk_requests: RLS enabled and forced, owned by postgres.
  if v_table is null
     or not (select relrowsecurity and relforcerowsecurity and pg_catalog.pg_get_userbyid(relowner) = 'postgres'
             from pg_catalog.pg_class where oid = v_table) then
    raise exception 'C1a precondition: walk_requests RLS is not enabled+forced or owner is not postgres';
  end if;

  -- walk_requests policies: exactly the reviewed 14 (name, command, permissive, roles,
  -- md5 of USING || '|' || WITH CHECK as deparsed by pg_policies).
  with expected(policyname, cmd, permissive, roles, expr_md5) as (values
    ('Admins can manage all walk requests',         'DELETE', 'PERMISSIVE', 'authenticated', '4ca46077787eba5fc57ee1de8f83e663'),
    ('Admins can update all walk requests',         'UPDATE', 'PERMISSIVE', 'authenticated', '7699366615445423e1ae7edd16a4437c'),
    ('Clients can cancel their own jobs',           'UPDATE', 'PERMISSIVE', 'authenticated', '4137ed32b5fb70b40e3910d57424de3c'),
    ('Clients can insert their own walk requests',  'INSERT', 'PERMISSIVE', 'authenticated', '3a1a771b68820d964e82c20563842f49'),
    ('Clients can view their own walk requests',    'SELECT', 'PERMISSIVE', 'authenticated', '06de6438c51fb18518e46b1e26e3b8d4'),
    ('Walkers can release their own accepted jobs', 'UPDATE', 'PERMISSIVE', 'authenticated', '96e13b1a5b82410531612a5fdd6fce3a'),
    ('Walkers can update walk requests',            'UPDATE', 'PERMISSIVE', 'authenticated', 'd96b09ac3c945c55f5b772420f196485'),
    ('wr_admin_all',                                'ALL',    'PERMISSIVE', 'authenticated', '7699366615445423e1ae7edd16a4437c'),
    ('wr_admin_select',                             'SELECT', 'PERMISSIVE', 'authenticated', '4ca46077787eba5fc57ee1de8f83e663'),
    ('wr_client_select',                            'SELECT', 'PERMISSIVE', 'public',        '4d8b1a17f60bb4e47992a12ea4206062'),
    ('wr_client_update',                            'UPDATE', 'PERMISSIVE', 'public',        '464a4f3385a185e6f9afc99fb4e86a02'),
    ('wr_walker_dispatch_offer_select',             'SELECT', 'PERMISSIVE', 'public',        '2865f88b5b0e748b84c8cbbde52b7464'),
    ('wr_walker_select',                            'SELECT', 'PERMISSIVE', 'public',        '2eaad690cfc1ae43a72c976255fc68aa'),
    ('wr_walker_update',                            'UPDATE', 'PERMISSIVE', 'public',        'ea2c63dde593a6ccc48165154b823028')),
  actual as (
    select policyname::text, cmd::text, permissive::text, array_to_string(roles, ',') as roles,
           md5(coalesce(qual, '') || '|' || coalesce(with_check, '')) as expr_md5
    from pg_catalog.pg_policies where schemaname = 'public' and tablename = 'walk_requests'),
  diff as ((select 'missing ' || policyname from (select * from expected except select * from actual) m)
           union all
           (select 'unexpected ' || policyname from (select * from actual except select * from expected) u))
  select string_agg(d, '; ' order by d) into v_diff from diff as x(d);
  if v_diff is not null then
    raise exception 'C1a precondition: walk_requests policies differ from the reviewed state: %', v_diff;
  end if;

  -- find_client_booking_overlaps: one overload, reviewed body, owner, config and ACL.
  if v_fn is null then
    raise exception 'C1a precondition: find_client_booking_overlaps(uuid,timestamptz,integer) not found';
  end if;
  if (select count(*) from pg_catalog.pg_proc
      where pronamespace = 'public'::regnamespace and proname = 'find_client_booking_overlaps') <> 1 then
    raise exception 'C1a precondition: expected exactly 1 find_client_booking_overlaps overload';
  end if;
  select pg_catalog.pg_get_userbyid(p.proowner) as owner, p.prosecdef, l.lanname, p.proconfig,
         md5(p.prosrc) as src_md5, p.proacl::text as acl into r
  from pg_catalog.pg_proc p join pg_catalog.pg_language l on l.oid = p.prolang
  where p.oid = v_fn;
  if r.owner <> 'postgres' or not r.prosecdef or r.lanname <> 'sql'
     or r.proconfig is distinct from array['search_path=public']
     or r.src_md5 <> 'c584b01a526fbe42feac1212193a0ae0' then
    raise exception 'C1a precondition: unexpected find_client_booking_overlaps (owner=% secdef=% lang=% config=% body=%)',
      r.owner, r.prosecdef, r.lanname, r.proconfig, r.src_md5;
  end if;
  if r.acl is distinct from '{=X/postgres,postgres=X/postgres,anon=X/postgres,authenticated=X/postgres,service_role=X/postgres}' then
    raise exception 'C1a precondition: unexpected find_client_booking_overlaps ACL %', r.acl;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 1. provider_dispatchable_walk_requests: no API-role access; caller's rights.
-- ---------------------------------------------------------------------------
revoke all on table public.provider_dispatchable_walk_requests from public, anon, authenticated;
alter view public.provider_dispatchable_walk_requests set (security_invoker = true);

-- ---------------------------------------------------------------------------
-- 2. walk_requests: the five PUBLIC policies apply to authenticated only.
--    Expressions are unchanged.
-- ---------------------------------------------------------------------------
alter policy wr_client_select                on public.walk_requests to authenticated;
alter policy wr_client_update                on public.walk_requests to authenticated;
alter policy wr_walker_select                on public.walk_requests to authenticated;
alter policy wr_walker_update                on public.walk_requests to authenticated;
alter policy wr_walker_dispatch_offer_select on public.walk_requests to authenticated;

-- ---------------------------------------------------------------------------
-- 3. find_client_booking_overlaps: no anonymous execution.
-- ---------------------------------------------------------------------------
revoke execute on function public.find_client_booking_overlaps(uuid, timestamptz, integer) from public, anon;

-- ---------------------------------------------------------------------------
-- 4. Postconditions (effective privileges, including PUBLIC and inherited roles)
-- ---------------------------------------------------------------------------
do $$
declare
  v_view  constant regclass := 'public.provider_dispatchable_walk_requests'::regclass;
  v_table constant regclass := 'public.walk_requests'::regclass;
  v_fn    constant regprocedure := 'public.find_client_booking_overlaps(uuid,timestamptz,integer)'::regprocedure;
  v_role  text;
  v_priv  text;
  v_bad   text;
begin
  foreach v_role in array array['public', 'anon', 'authenticated'] loop
    foreach v_priv in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
      if pg_catalog.has_table_privilege(v_role, v_view, v_priv) then
        raise exception 'C1a postcondition: % still has % on provider_dispatchable_walk_requests', v_role, v_priv;
      end if;
    end loop;
    foreach v_priv in array array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] loop
      if pg_catalog.has_any_column_privilege(v_role, v_view, v_priv) then
        raise exception 'C1a postcondition: % still has column % on provider_dispatchable_walk_requests', v_role, v_priv;
      end if;
    end loop;
  end loop;
  if not pg_catalog.has_table_privilege('service_role', v_view, 'SELECT') then
    raise exception 'C1a postcondition: service_role lost SELECT on provider_dispatchable_walk_requests';
  end if;
  if (select reloptions from pg_catalog.pg_class where oid = v_view) is distinct from array['security_invoker=true'] then
    raise exception 'C1a postcondition: provider_dispatchable_walk_requests is not security_invoker';
  end if;
  if md5(pg_catalog.pg_get_viewdef(v_view, true)) <> '06a3e4411fea65691d7a5b0066eeda3c' then
    raise exception 'C1a postcondition: provider_dispatchable_walk_requests definition changed';
  end if;

  if not (select relrowsecurity and relforcerowsecurity from pg_catalog.pg_class where oid = v_table) then
    raise exception 'C1a postcondition: walk_requests RLS is not enabled+forced';
  end if;
  -- No walk_requests policy may apply to anon, directly, through PUBLIC or through a
  -- role anon inherits.
  select string_agg(pol.polname, ', ') into v_bad
  from pg_catalog.pg_policy pol
  where pol.polrelid = v_table
    and exists (select 1 from unnest(pol.polroles) as pr(oid)
                where case when pr.oid = 0 then true  -- PUBLIC
                           else pg_catalog.pg_has_role('anon', pr.oid, 'MEMBER') end);
  if v_bad is not null then
    raise exception 'C1a postcondition: walk_requests policies still apply to anon: %', v_bad;
  end if;
  select string_agg(policyname, ', ') into v_bad
  from pg_catalog.pg_policies
  where schemaname = 'public' and tablename = 'walk_requests' and roles <> array['authenticated']::name[];
  if v_bad is not null or (select count(*) from pg_catalog.pg_policies where schemaname = 'public' and tablename = 'walk_requests') <> 14 then
    raise exception 'C1a postcondition: walk_requests policies are not exactly 14 authenticated policies (%)', v_bad;
  end if;

  if pg_catalog.has_function_privilege('anon', v_fn, 'EXECUTE')
     or pg_catalog.has_function_privilege('public', v_fn, 'EXECUTE') then
    raise exception 'C1a postcondition: find_client_booking_overlaps still executable by anon/PUBLIC';
  end if;
  if not pg_catalog.has_function_privilege('authenticated', v_fn, 'EXECUTE')
     or not pg_catalog.has_function_privilege('service_role', v_fn, 'EXECUTE') then
    raise exception 'C1a postcondition: authenticated/service_role lost EXECUTE on find_client_booking_overlaps';
  end if;
  if (select md5(prosrc) from pg_catalog.pg_proc where oid = v_fn) <> 'c584b01a526fbe42feac1212193a0ae0' then
    raise exception 'C1a postcondition: find_client_booking_overlaps body changed';
  end if;
end $$;
