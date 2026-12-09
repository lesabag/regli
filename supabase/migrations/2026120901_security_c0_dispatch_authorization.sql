-- Security Hotfix C0 (database half): dispatch authorization
--   1. Dispatch RPCs (SECURITY DEFINER, owner postgres) were executable by PUBLIC, anon
--      and authenticated and do not check the caller. Restrict them to service_role
--      (Edge Functions) and the owner (cron job 33 and the internal calls between
--      these functions run as postgres).
--   2. public.active_dispatch_offers runs with its owner's rights and exposed every
--      active offer (with client name, email, address and PaymentIntent id) to anon and
--      to every authenticated user. anon loses all access; authenticated keeps SELECT
--      (the walker app reads it) but API roles only see their own offers.
--
-- Callers verified before this change (repository and live catalog):
--   accept_dispatch_attempt            accept-dispatch Edge Function (service_role)
--   decline_dispatch_attempt           decline-dispatch Edge Function (service_role)
--   advance_dispatch_request           advance-dispatch, start-dispatch (service_role);
--                                      decline_dispatch_attempt, process_expired_dispatch_attempts (definer, postgres)
--   process_expired_dispatch_attempts  cron job 33 (runs as postgres)
--   log_dispatch_event                 start-dispatch, run-scheduled-dispatch (service_role);
--                                      decline_dispatch_attempt, process_expired_dispatch_attempts (definer, postgres)
--   active_dispatch_offers             walker app (authenticated, always filtered by its own walker_id);
--                                      deployed advance-dispatch batch scan (service_role)
-- No web or iOS client, current or historical, calls these RPCs directly. No trigger, policy
-- or view depends on them.
--
-- Forward-only, no data changes. The view's column list differs between environments
-- (live lacks dog_count / client_avatar_url from 2026051602 / 2026052002), so the view
-- is not re-declared: the row filter is appended to whatever definition is present,
-- after structural preconditions. Every statement runs in the migration runner's
-- single transaction; any failed check rolls back the whole file.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ---------------------------------------------------------------------------
-- 0. Preconditions
-- ---------------------------------------------------------------------------
do $$
declare
  v_expected constant text[] := array[
    'public.accept_dispatch_attempt(uuid,uuid,uuid)',
    'public.decline_dispatch_attempt(uuid,uuid,uuid,integer)',
    'public.advance_dispatch_request(uuid,integer)',
    'public.process_expired_dispatch_attempts(integer,integer)',
    'public.log_dispatch_event(uuid,uuid,text,jsonb)'];
  v_sig     text;
  v_count   int;
  v_member  text;
  v_def     text;
  v_owner   text;
begin
  foreach v_sig in array v_expected loop
    if to_regprocedure(v_sig) is null then
      raise exception 'C0 precondition: % not found', v_sig;
    end if;
    select pg_catalog.pg_get_userbyid(proowner) into v_owner from pg_catalog.pg_proc where oid = to_regprocedure(v_sig);
    if v_owner <> 'postgres' then
      raise exception 'C0 precondition: % owned by % (expected postgres)', v_sig, v_owner;
    end if;
    if not (select prosecdef from pg_catalog.pg_proc where oid = to_regprocedure(v_sig)) then
      raise exception 'C0 precondition: % is not SECURITY DEFINER', v_sig;
    end if;
  end loop;

  select count(*) into v_count
  from pg_catalog.pg_proc
  where pronamespace = 'public'::regnamespace
    and proname in ('accept_dispatch_attempt', 'decline_dispatch_attempt', 'advance_dispatch_request',
                    'process_expired_dispatch_attempts', 'log_dispatch_event');
  if v_count <> 5 then
    raise exception 'C0 precondition: expected exactly 5 dispatch RPC overloads, found %', v_count;
  end if;

  -- Revoking is only meaningful if API roles cannot act as a privileged role.
  select string_agg(r || '->' || m, ', ') into v_member
  from unnest(array['anon', 'authenticated']) as r,
       unnest(array['service_role', 'postgres', 'supabase_admin']) as m
  where pg_catalog.pg_has_role(r, m, 'MEMBER');
  if v_member is not null then
    raise exception 'C0 precondition: API role has privileged membership: %', v_member;
  end if;

  -- search_path = public, pg_temp must not be hijackable by API roles.
  if pg_catalog.has_schema_privilege('anon', 'public', 'CREATE')
     or pg_catalog.has_schema_privilege('authenticated', 'public', 'CREATE') then
    raise exception 'C0 precondition: API roles can create objects in schema public';
  end if;

  -- View: plain view, owned by postgres, nothing depends on it, and its definition is a
  -- single SELECT whose top-level WHERE ends with the reviewed final predicate, so an
  -- appended AND predicate applies to every row.
  if to_regclass('public.active_dispatch_offers') is null
     or (select relkind from pg_catalog.pg_class where oid = 'public.active_dispatch_offers'::regclass) <> 'v' then
    raise exception 'C0 precondition: public.active_dispatch_offers is not a view';
  end if;
  if (select pg_catalog.pg_get_userbyid(relowner) from pg_catalog.pg_class
      where oid = 'public.active_dispatch_offers'::regclass) <> 'postgres' then
    raise exception 'C0 precondition: public.active_dispatch_offers not owned by postgres';
  end if;
  if exists (select 1 from pg_catalog.pg_depend d join pg_catalog.pg_rewrite r on r.oid = d.objid
             where d.classid = 'pg_catalog.pg_rewrite'::regclass
               and d.refobjid = 'public.active_dispatch_offers'::regclass
               and r.ev_class <> 'public.active_dispatch_offers'::regclass) then
    raise exception 'C0 precondition: other views depend on public.active_dispatch_offers';
  end if;
  v_def := btrim(pg_catalog.pg_get_viewdef('public.active_dispatch_offers'::regclass, true), E' \n\t;');
  if v_def !~ '\mwr\.walker_id IS NULL$'
     or v_def ~* '\m(ORDER BY|LIMIT|OFFSET|GROUP BY|HAVING|UNION|INTERSECT|EXCEPT|WINDOW|FETCH)\M'
     or v_def !~ '\mJOIN dispatch_candidates dc ON\M' then
    raise exception 'C0 precondition: unexpected active_dispatch_offers definition; review before applying';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 1. Dispatch RPCs: service_role only (owner keeps EXECUTE implicitly), pinned search_path.
--    Bodies reference public relations, some unqualified (accept_dispatch_attempt,
--    log_dispatch_event), so search_path is pinned to public, pg_temp rather than ''.
-- ---------------------------------------------------------------------------
revoke execute on function public.accept_dispatch_attempt(uuid, uuid, uuid)                from public, anon, authenticated;
revoke execute on function public.decline_dispatch_attempt(uuid, uuid, uuid, integer)      from public, anon, authenticated;
revoke execute on function public.advance_dispatch_request(uuid, integer)                  from public, anon, authenticated;
revoke execute on function public.process_expired_dispatch_attempts(integer, integer)      from public, anon, authenticated;
revoke execute on function public.log_dispatch_event(uuid, uuid, text, jsonb)              from public, anon, authenticated;

grant execute on function public.accept_dispatch_attempt(uuid, uuid, uuid)                 to service_role;
grant execute on function public.decline_dispatch_attempt(uuid, uuid, uuid, integer)       to service_role;
grant execute on function public.advance_dispatch_request(uuid, integer)                   to service_role;
grant execute on function public.process_expired_dispatch_attempts(integer, integer)       to service_role;
grant execute on function public.log_dispatch_event(uuid, uuid, text, jsonb)               to service_role;

alter function public.accept_dispatch_attempt(uuid, uuid, uuid)                set search_path = public, pg_temp;
alter function public.decline_dispatch_attempt(uuid, uuid, uuid, integer)      set search_path = public, pg_temp;
alter function public.advance_dispatch_request(uuid, integer)                  set search_path = public, pg_temp;
alter function public.process_expired_dispatch_attempts(integer, integer)      set search_path = public, pg_temp;
alter function public.log_dispatch_event(uuid, uuid, text, jsonb)              set search_path = public, pg_temp;

-- ---------------------------------------------------------------------------
-- 2. active_dispatch_offers: own offers only for API roles.
--    current_user inside a view is the querying role (anon / authenticated via
--    PostgREST); service_role and postgres keep every row. security_barrier keeps
--    caller-supplied filters from being evaluated before the row filter.
-- ---------------------------------------------------------------------------
do $$
declare
  v_def text := btrim(pg_catalog.pg_get_viewdef('public.active_dispatch_offers'::regclass, true), E' \n\t;');
begin
  execute 'create or replace view public.active_dispatch_offers as '
       || v_def
       || E'\n  AND (dc.walker_id = auth.uid() OR CURRENT_USER NOT IN (''anon'', ''authenticated''))';
end $$;

alter view public.active_dispatch_offers set (security_barrier = true);

revoke all on public.active_dispatch_offers from public, anon, authenticated, service_role;
grant select on public.active_dispatch_offers to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. Postconditions (effective privileges, including PUBLIC and inherited roles)
-- ---------------------------------------------------------------------------
do $$
declare
  r      record;
  v_priv text;
  v_def  text;
begin
  for r in select p.oid::regprocedure as sig, p.proconfig, p.prosecdef
           from pg_catalog.pg_proc p
           where p.pronamespace = 'public'::regnamespace
             and p.proname in ('accept_dispatch_attempt', 'decline_dispatch_attempt', 'advance_dispatch_request',
                               'process_expired_dispatch_attempts', 'log_dispatch_event') loop
    if pg_catalog.has_function_privilege('anon', r.sig, 'EXECUTE')
       or pg_catalog.has_function_privilege('authenticated', r.sig, 'EXECUTE') then
      raise exception 'C0 postcondition: % still executable by anon/authenticated', r.sig;
    end if;
    if not pg_catalog.has_function_privilege('service_role', r.sig, 'EXECUTE')
       or not pg_catalog.has_function_privilege('postgres', r.sig, 'EXECUTE') then
      raise exception 'C0 postcondition: % not executable by service_role/postgres', r.sig;
    end if;
    if not r.prosecdef then
      raise exception 'C0 postcondition: % is no longer SECURITY DEFINER', r.sig;
    end if;
    if r.proconfig is null or not ('search_path=public, pg_temp' = any (r.proconfig)) then
      raise exception 'C0 postcondition: % search_path not pinned (config=%)', r.sig, r.proconfig;
    end if;
  end loop;

  foreach v_priv in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
    if pg_catalog.has_table_privilege('anon', 'public.active_dispatch_offers', v_priv) then
      raise exception 'C0 postcondition: anon still has % on active_dispatch_offers', v_priv;
    end if;
    if v_priv <> 'SELECT' and (pg_catalog.has_table_privilege('authenticated', 'public.active_dispatch_offers', v_priv)
                              or pg_catalog.has_table_privilege('service_role', 'public.active_dispatch_offers', v_priv)) then
      raise exception 'C0 postcondition: API role still has % on active_dispatch_offers', v_priv;
    end if;
  end loop;
  if not pg_catalog.has_table_privilege('authenticated', 'public.active_dispatch_offers', 'SELECT')
     or not pg_catalog.has_table_privilege('service_role', 'public.active_dispatch_offers', 'SELECT') then
    raise exception 'C0 postcondition: authenticated/service_role lost SELECT on active_dispatch_offers';
  end if;

  v_def := pg_catalog.pg_get_viewdef('public.active_dispatch_offers'::regclass, true);
  if strpos(v_def, '(dc.walker_id = auth.uid() OR (CURRENT_USER <> ALL (ARRAY[''anon''::name, ''authenticated''::name])))') = 0 then
    raise exception 'C0 postcondition: active_dispatch_offers row filter missing';
  end if;
  if not exists (select 1 from pg_catalog.pg_class
                 where oid = 'public.active_dispatch_offers'::regclass
                   and 'security_barrier=true' = any (coalesce(reloptions, '{}'))) then
    raise exception 'C0 postcondition: active_dispatch_offers is not a security barrier view';
  end if;
end $$;
