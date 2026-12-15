-- Security Hotfix C1b: authenticated booking access hardening
--
-- After C1a, every walk_requests policy applies to authenticated only, but several of them
-- still let any signed-in user reach bookings they have no relationship with:
--   1. "Clients can view their own walk requests" (SELECT) also admits every user whose
--      profile role is 'walker' (a role any user can switch to), so every walker reads
--      every booking: client address, coordinates, notes, price, Stripe client secret.
--      Its client and admin branches duplicate wr_client_select / wr_admin_select.
--   2. "Walkers can update walk requests" (UPDATE) lets every walker update every booking.
--   3. "Walkers can release their own accepted jobs" (UPDATE) lets the assigned walker
--      rewrite walker_id and client_id to any value (WITH CHECK only requires a client).
--      No released app build calls the direct-PATCH release paths (useWalkerFlow
--      unassignFutureJob / handleRelease are exported but never wired to any UI).
--   4. wr_walker_select admits rows where the caller is the (client-chosen, never cleared)
--      selected_walker_id, and every open authorized/paid booking to every user.
--   5. wr_walker_update admits every open authorized/paid booking, so any user can claim a
--      booking outside dispatch by setting walker_id to themselves.
--   6. wr_walker_dispatch_offer_select never matches: it reads dispatch_candidates, which
--      has RLS and no policies, under the caller's rights. Offered walkers only see their
--      offers today through the overly broad policy in 4.
--   7. find_client_booking_overlaps (SECURITY DEFINER) returns any client's scheduled
--      bookings to any authenticated caller (no caller check).
--
-- Access model after this migration (walk_requests, authenticated):
--   client    SELECT/UPDATE own bookings (client_id = auth.uid()), INSERT own bookings
--             (unchanged policies: wr_client_select, wr_client_update, "Clients can cancel
--             their own jobs", "Clients can insert their own walk requests")
--   provider  SELECT/UPDATE the bookings assigned to them (walker_id = auth.uid()),
--             including their own history; SELECT an open, unassigned booking only while
--             they hold a pending, unexpired dispatch attempt for it
--             (dispatch_attempts.walker_id = auth.uid(), readable through the existing
--             dispatch_attempts_walker_select_own policy). No access through
--             selected_walker_id, profile role, expired or historical attempts. Providers
--             can no longer change walker_id away from themselves (no direct release and
--             no claim outside dispatch; assignment stays with accept_dispatch_attempt via
--             the accept-dispatch Edge Function).
--   admin     unchanged (is_admin(): wr_admin_all, wr_admin_select, admin update/delete)
--   service   unchanged (service_role bypasses RLS)
-- find_client_booking_overlaps runs with the caller's rights (SECURITY INVOKER, so
-- walk_requests RLS applies) and rejects (42501) any API caller that is not the client
-- itself or an admin. service_role / postgres callers are unrestricted. Signature, result
-- type, filters and grants are unchanged.
--
-- Ownership guard (trigger zzz_walk_requests_guard_ownership -> guard_walk_request_ownership,
-- SECURITY INVOKER, empty search_path, Hotfix A pattern). RLS cannot compare NEW with OLD, so
-- the booking relationship columns are protected by a BEFORE INSERT OR UPDATE row trigger
-- that fires after every other BEFORE trigger on walk_requests (name order):
--   trusted   current_user service_role (Edge Functions), postgres (migrations, pg_cron, the
--             postgres-owned SECURITY DEFINER dispatch functions accept_dispatch_attempt /
--             advance_dispatch_request, which only service_role may execute, and foreign key
--             actions), supabase_admin: unrestricted (server-side creation, preferred
--             provider, recurring generation, dispatch, unassignment).
--   everyone else (authenticated, anon, any other role): a missing auth.uid() is rejected.
--     INSERT  client_id must be auth.uid(); walker_id and selected_walker_id must be NULL.
--     UPDATE  client_id is immutable (admins included). walker_id / selected_walker_id may
--             change only for is_admin() (profiles.role = 'admin', server-managed since
--             Hotfix A), except that the provider already assigned to an accepted booking
--             may record itself as selected_walker_id (the accept-dispatch follow-up;
--             accept_dispatch_attempt already sets the same value). Unchanged values pass.
--             Authorization checks are NULL-safe (IS DISTINCT FROM / IS NOT TRUE): a NULL
--             operand never authorizes a change.
--   Upserts run both halves (INSERT rules on the proposed row, UPDATE rules on the merge).
--   TRIGGER on walk_requests is revoked from PUBLIC/anon/authenticated so API roles cannot
--   attach a trigger that runs after the guard.
--
-- NOT in scope (documented for C2 / Hotfix B; this is not financial integrity protection):
-- clients and assigned providers can still modify financial and lifecycle columns of the
-- rows they may update (price, amount, payment_status, status, timestamps);
-- active_dispatch_offers still shows client email / payment intent id to the offered
-- provider; profile role switching client <-> walker; TRUNCATE/TRIGGER/REFERENCES default
-- grants on the other booking tables and TRUNCATE/REFERENCES on walk_requests (not reachable
-- via the API).
--
-- Forward-only, no data changes. Every statement runs in the migration runner's single
-- transaction. Preconditions pin the exact reviewed production state (all 14 walk_requests
-- policies, the dispatch_attempts policy the offer policy relies on, dispatch_candidates
-- without policies, RLS flags, is_admin(), the overlap function's signature, body, owner,
-- configuration and ACL, the walk_requests triggers and their functions, the SECURITY DEFINER
-- functions that write walk_requests and their ACLs, the profiles privilege guard that
-- is_admin() relies on); any drift aborts the whole file before anything changes. Policy
-- expressions are compared as deparsed by pg_policies with search_path fixed below.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = public, extensions;

-- ---------------------------------------------------------------------------
-- 0. Preconditions
-- ---------------------------------------------------------------------------
do $$
declare
  v_table  constant regclass := to_regclass('public.walk_requests');
  v_att    constant regclass := to_regclass('public.dispatch_attempts');
  v_cand   constant regclass := to_regclass('public.dispatch_candidates');
  v_fn     constant regprocedure := to_regprocedure('public.find_client_booking_overlaps(uuid,timestamptz,integer)');
  v_admin  constant regprocedure := to_regprocedure('public.is_admin()');
  v_member text;
  v_diff   text;
  r        record;
begin
  select string_agg(a || '->' || m, ', ') into v_member
  from unnest(array['anon', 'authenticated']) as a,
       unnest(array['service_role', 'postgres', 'supabase_admin']) as m
  where pg_catalog.pg_has_role(a, m, 'MEMBER');
  if v_member is not null then
    raise exception 'C1b precondition: API role has privileged membership: %', v_member;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname in ('anon', 'authenticated') and (rolbypassrls or rolsuper)) then
    raise exception 'C1b precondition: an API role bypasses RLS';
  end if;

  -- RLS: walk_requests enabled+forced; dispatch tables enabled; all owned by postgres.
  if v_table is null or v_att is null or v_cand is null then
    raise exception 'C1b precondition: walk_requests / dispatch_attempts / dispatch_candidates missing';
  end if;
  if (select relrowsecurity and relforcerowsecurity and pg_catalog.pg_get_userbyid(relowner) = 'postgres'
      from pg_catalog.pg_class where oid = v_table) is not true then
    raise exception 'C1b precondition: walk_requests RLS is not enabled+forced or owner is not postgres';
  end if;
  if exists (select 1 from pg_catalog.pg_class where oid in (v_att, v_cand)
             and (relrowsecurity and pg_catalog.pg_get_userbyid(relowner) = 'postgres') is not true) then
    raise exception 'C1b precondition: dispatch_attempts / dispatch_candidates RLS disabled or unexpected owner';
  end if;
  if exists (select 1 from pg_catalog.pg_attribute where attrelid in (v_table, v_att, v_cand) and attnum > 0 and attacl is not null) then
    raise exception 'C1b precondition: column-level grants exist on the booking tables';
  end if;

  -- Policies: exactly the reviewed post-C1a set on the three tables.
  with expected(tablename, policyname, cmd, permissive, roles, expr_md5) as (values
    ('walk_requests', 'Admins can manage all walk requests',         'DELETE', 'PERMISSIVE', 'authenticated', '4ca46077787eba5fc57ee1de8f83e663'),
    ('walk_requests', 'Admins can update all walk requests',         'UPDATE', 'PERMISSIVE', 'authenticated', '7699366615445423e1ae7edd16a4437c'),
    ('walk_requests', 'Clients can cancel their own jobs',           'UPDATE', 'PERMISSIVE', 'authenticated', '4137ed32b5fb70b40e3910d57424de3c'),
    ('walk_requests', 'Clients can insert their own walk requests',  'INSERT', 'PERMISSIVE', 'authenticated', '3a1a771b68820d964e82c20563842f49'),
    ('walk_requests', 'Clients can view their own walk requests',    'SELECT', 'PERMISSIVE', 'authenticated', '06de6438c51fb18518e46b1e26e3b8d4'),
    ('walk_requests', 'Walkers can release their own accepted jobs', 'UPDATE', 'PERMISSIVE', 'authenticated', '96e13b1a5b82410531612a5fdd6fce3a'),
    ('walk_requests', 'Walkers can update walk requests',            'UPDATE', 'PERMISSIVE', 'authenticated', 'd96b09ac3c945c55f5b772420f196485'),
    ('walk_requests', 'wr_admin_all',                                'ALL',    'PERMISSIVE', 'authenticated', '7699366615445423e1ae7edd16a4437c'),
    ('walk_requests', 'wr_admin_select',                             'SELECT', 'PERMISSIVE', 'authenticated', '4ca46077787eba5fc57ee1de8f83e663'),
    ('walk_requests', 'wr_client_select',                            'SELECT', 'PERMISSIVE', 'authenticated', '4d8b1a17f60bb4e47992a12ea4206062'),
    ('walk_requests', 'wr_client_update',                            'UPDATE', 'PERMISSIVE', 'authenticated', '464a4f3385a185e6f9afc99fb4e86a02'),
    ('walk_requests', 'wr_walker_dispatch_offer_select',             'SELECT', 'PERMISSIVE', 'authenticated', '2865f88b5b0e748b84c8cbbde52b7464'),
    ('walk_requests', 'wr_walker_select',                            'SELECT', 'PERMISSIVE', 'authenticated', '2eaad690cfc1ae43a72c976255fc68aa'),
    ('walk_requests', 'wr_walker_update',                            'UPDATE', 'PERMISSIVE', 'authenticated', 'ea2c63dde593a6ccc48165154b823028'),
    ('dispatch_attempts', 'dispatch_attempts_walker_select_own',     'SELECT', 'PERMISSIVE', 'authenticated', '5e1d497dbd19c0ad4f565feb1c7745f9')),
  actual as (
    select tablename::text, policyname::text, cmd::text, permissive::text, array_to_string(roles, ',') as roles,
           md5(coalesce(qual, '') || '|' || coalesce(with_check, '')) as expr_md5
    from pg_catalog.pg_policies
    where schemaname = 'public' and tablename in ('walk_requests', 'dispatch_attempts', 'dispatch_candidates')),
  diff as ((select 'missing ' || tablename || '.' || policyname from (select * from expected except select * from actual) m)
           union all
           (select 'unexpected ' || tablename || '.' || policyname from (select * from actual except select * from expected) u))
  select string_agg(d, '; ' order by d) into v_diff from diff as x(d);
  if v_diff is not null then
    raise exception 'C1b precondition: booking policies differ from the reviewed state: %', v_diff;
  end if;

  -- is_admin(): the reviewed SECURITY DEFINER helper used by the admin policies and below.
  if v_admin is null or not exists (
       select 1 from pg_catalog.pg_proc
       where oid = v_admin and prosecdef and pg_catalog.pg_get_userbyid(proowner) = 'postgres'
         and md5(prosrc) = 'a2af9fab677e5c49ab62fbf3afdda035') then
    raise exception 'C1b precondition: unexpected public.is_admin()';
  end if;

  -- find_client_booking_overlaps: one overload, reviewed post-C1a body, owner, config, ACL.
  if v_fn is null then
    raise exception 'C1b precondition: find_client_booking_overlaps(uuid,timestamptz,integer) not found';
  end if;
  if (select count(*) from pg_catalog.pg_proc
      where pronamespace = 'public'::regnamespace and proname = 'find_client_booking_overlaps') <> 1 then
    raise exception 'C1b precondition: expected exactly 1 find_client_booking_overlaps overload';
  end if;
  select pg_catalog.pg_get_userbyid(p.proowner) as owner, p.prosecdef, l.lanname, p.proconfig,
         md5(p.prosrc) as src_md5, p.proacl::text as acl into r
  from pg_catalog.pg_proc p join pg_catalog.pg_language l on l.oid = p.prolang
  where p.oid = v_fn;
  if (r.owner <> 'postgres' or not r.prosecdef or r.lanname <> 'sql'
      or r.proconfig is distinct from array['search_path=public']
      or r.src_md5 <> 'c584b01a526fbe42feac1212193a0ae0') is not false then
    raise exception 'C1b precondition: unexpected find_client_booking_overlaps (owner=% secdef=% lang=% config=% body=%)',
      r.owner, r.prosecdef, r.lanname, r.proconfig, r.src_md5;
  end if;
  if r.acl is distinct from '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}' then
    raise exception 'C1b precondition: unexpected find_client_booking_overlaps ACL %', r.acl;
  end if;

  -- Ownership guard: not present yet.
  if to_regprocedure('public.guard_walk_request_ownership()') is not null
     or exists (select 1 from pg_catalog.pg_proc where proname = 'guard_walk_request_ownership')
     or exists (select 1 from pg_catalog.pg_trigger where tgname = 'zzz_walk_requests_guard_ownership') then
    raise exception 'C1b precondition: ownership guard function or trigger already exists';
  end if;

  -- walk_requests triggers: exactly the reviewed two (neither writes client_id, walker_id or
  -- selected_walker_id), enabled, with the reviewed function bodies.
  with expected(tgname, def, enabled) as (values
    ('trg_walk_request_scheduler_defaults',
     'CREATE TRIGGER trg_walk_request_scheduler_defaults BEFORE INSERT OR UPDATE ON public.walk_requests FOR EACH ROW EXECUTE FUNCTION set_walk_request_scheduler_defaults()', 'O'),
    ('zzz_enforce_walk_request_pre_dispatch_state',
     'CREATE TRIGGER zzz_enforce_walk_request_pre_dispatch_state BEFORE INSERT OR UPDATE OF dispatch_state, smart_dispatch_state, walker_id ON public.walk_requests FOR EACH ROW EXECUTE FUNCTION enforce_walk_request_pre_dispatch_state()', 'O')),
  actual as (
    select t.tgname::text, pg_catalog.pg_get_triggerdef(t.oid) as def, t.tgenabled::text as enabled
    from pg_catalog.pg_trigger t where t.tgrelid = v_table and not t.tgisinternal),
  diff as ((select 'missing ' || tgname from (select * from expected except select * from actual) m)
           union all
           (select 'unexpected ' || tgname from (select * from actual except select * from expected) u))
  select string_agg(d, '; ' order by d) into v_diff from diff as x(d);
  if v_diff is not null then
    raise exception 'C1b precondition: walk_requests triggers differ from the reviewed state: %', v_diff;
  end if;
  with expected(fn, src_md5) as (values
    ('set_walk_request_scheduler_defaults', '5536489e9792465b343265b7e3508ed6'),
    ('enforce_walk_request_pre_dispatch_state', '320d768dc52b83028bdb16f03ec4bb8a'),
    ('guard_profile_privileged_columns', '9f66dd133c3d74d5795e2cff09cbd50c')),
  actual as (
    select p.proname::text as fn, md5(p.prosrc) as src_md5 from pg_catalog.pg_proc p
    where p.pronamespace = 'public'::regnamespace and not p.prosecdef
      and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
      and p.proname in ('set_walk_request_scheduler_defaults', 'enforce_walk_request_pre_dispatch_state', 'guard_profile_privileged_columns')),
  diff as ((select 'missing/changed ' || fn from (select * from expected except select * from actual) m)
           union all
           (select 'unexpected ' || fn from (select * from actual except select * from expected) u))
  select string_agg(d, '; ' order by d) into v_diff from diff as x(d);
  if v_diff is not null then
    raise exception 'C1b precondition: trigger functions differ from the reviewed state: %', v_diff;
  end if;

  -- is_admin() relies on profiles.role being server-managed: the Hotfix A profiles guard must
  -- be installed and enabled, and no auth.users trigger may derive profiles from signup data.
  if (select count(*) from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.profiles'::regclass and t.tgname = 'zzz_profiles_guard_privileged_columns'
        and t.tgenabled = 'O'
        and t.tgfoid = 'public.guard_profile_privileged_columns()'::regprocedure
        and pg_catalog.pg_get_triggerdef(t.oid) = 'CREATE TRIGGER zzz_profiles_guard_privileged_columns BEFORE INSERT OR UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION guard_profile_privileged_columns()') <> 1 then
    raise exception 'C1b precondition: profiles privilege guard missing, disabled or changed';
  end if;
  if exists (select 1 from pg_catalog.pg_trigger where tgrelid = 'auth.users'::regclass and not tgisinternal) then
    raise exception 'C1b precondition: unexpected trigger on auth.users';
  end if;

  -- Trusted execution paths: the only SECURITY DEFINER functions that write walk_requests are
  -- the reviewed dispatch functions, owned by postgres and executable only by service_role;
  -- no definer function with dynamic SQL is executable by anon/authenticated; every
  -- function that writes walk_requests is owned by postgres.
  with expected(fn, owner, acl, src_md5) as (values
    ('accept_dispatch_attempt(uuid,uuid,uuid)', 'postgres', '{postgres=X/postgres,service_role=X/postgres}', '0081e87f4eccdd99cbc858ba506387d3'),
    ('advance_dispatch_request(uuid,integer)',  'postgres', '{postgres=X/postgres,service_role=X/postgres}', '01ff1dfda6bbc7d7caf6efabda4b96c3')),
  actual as (
    select p.oid::regprocedure::text as fn, pg_catalog.pg_get_userbyid(p.proowner)::text as owner, p.proacl::text as acl, md5(p.prosrc) as src_md5
    from pg_catalog.pg_proc p
    where p.prosecdef and p.prosrc ~* '(update|insert[[:space:]]+into|delete[[:space:]]+from)[[:space:]]+(public\.)?"?walk_requests'),
  diff as ((select 'missing/changed ' || fn from (select * from expected except select * from actual) m)
           union all
           (select 'unexpected ' || fn from (select * from actual except select * from expected) u))
  select string_agg(d, '; ' order by d) into v_diff from diff as x(d);
  if v_diff is not null then
    raise exception 'C1b precondition: SECURITY DEFINER walk_requests writers differ from the reviewed state: %', v_diff;
  end if;
  select string_agg(p.oid::regprocedure::text, ', ') into v_diff
  from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where p.prosecdef and p.prorettype <> 'event_trigger'::regtype and p.prosrc ~* 'execute[[:space:]]'
    and n.nspname not in ('pg_catalog', 'information_schema', 'auth', 'storage', 'realtime', 'vault', 'extensions',
                          'graphql', 'graphql_public', 'pgbouncer', 'supabase_functions', 'net', 'cron', 'pgsodium')
    and (pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE') or pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE'));
  if v_diff is not null then
    raise exception 'C1b precondition: API-executable SECURITY DEFINER functions with dynamic SQL: %', v_diff;
  end if;
  if exists (select 1 from pg_catalog.pg_proc p
             where p.prosrc ~* '(update|insert[[:space:]]+into|delete[[:space:]]+from)[[:space:]]+(public\.)?"?walk_requests'
               and pg_catalog.pg_get_userbyid(p.proowner) <> 'postgres') then
    raise exception 'C1b precondition: a walk_requests writer function is not owned by postgres';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 1. Remove the role-based and over-broad walk_requests policies.
-- ---------------------------------------------------------------------------
drop policy "Clients can view their own walk requests"    on public.walk_requests;
drop policy "Walkers can update walk requests"            on public.walk_requests;
drop policy "Walkers can release their own accepted jobs" on public.walk_requests;

-- ---------------------------------------------------------------------------
-- 2. Provider access: assignment, plus a pending unexpired dispatch offer.
-- ---------------------------------------------------------------------------
alter policy wr_walker_select on public.walk_requests
  using (walker_id = (select auth.uid()));

alter policy wr_walker_update on public.walk_requests
  using (walker_id = (select auth.uid()))
  with check (walker_id = (select auth.uid()));

alter policy wr_walker_dispatch_offer_select on public.walk_requests
  using (
    status = 'open'
    and walker_id is null
    and exists (
      select 1
      from public.dispatch_attempts da
      where da.request_id = walk_requests.id
        and da.walker_id = (select auth.uid())
        and da.status = 'pending'
        and da.expires_at > now()
    )
  );

-- ---------------------------------------------------------------------------
-- 3. find_client_booking_overlaps: caller's rights + explicit caller check.
--    CREATE OR REPLACE keeps the owner, the ACL and the signature/result type.
-- ---------------------------------------------------------------------------
create or replace function public.find_client_booking_overlaps(
  p_client_id uuid,
  p_scheduled_for timestamp with time zone,
  p_window_minutes integer default 60
)
returns table(request_id uuid, scheduled_for timestamp with time zone, service_type text, booking_timing text, recurring_booking_id uuid)
language plpgsql
stable
security invoker
set search_path = public, pg_temp
as $function$
#variable_conflict use_column
begin
  -- API callers (any role other than the server roles) may only check their own bookings;
  -- admins may check any client. walk_requests RLS applies in addition (SECURITY INVOKER).
  if current_user not in ('service_role', 'postgres', 'supabase_admin')
     and ((select auth.uid()) is null
          or (p_client_id is distinct from (select auth.uid()) and not public.is_admin())) then
    raise exception 'not allowed to check bookings of another client'
      using errcode = '42501';
  end if;

  return query
  select
    wr.id as request_id,
    wr.scheduled_for,
    wr.service_type,
    wr.booking_timing,
    wr.recurring_booking_id
  from public.walk_requests wr
  where wr.client_id = p_client_id
    and wr.booking_timing = 'scheduled'
    and wr.scheduled_for is not null
    and wr.status <> 'cancelled'
    and coalesce(wr.payment_status, '') not in ('failed', 'refunded')
    and (
      wr.smart_dispatch_state is null
      or wr.smart_dispatch_state not in ('cancelled', 'exhausted')
    )
    and wr.scheduled_for between
      p_scheduled_for - make_interval(mins => greatest(coalesce(p_window_minutes, 60), 0))
      and
      p_scheduled_for + make_interval(mins => greatest(coalesce(p_window_minutes, 60), 0));
end;
$function$;

-- ---------------------------------------------------------------------------
-- 4. Ownership guard: client_id / walker_id / selected_walker_id are server-managed.
-- ---------------------------------------------------------------------------
create function public.guard_walk_request_ownership()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_uid uuid;
begin
  -- Trusted server roles. Decided by current_user (the executing database role), never by
  -- JWT claims. SECURITY DEFINER functions run as their owner: only the reviewed
  -- postgres-owned dispatch functions write walk_requests, and only service_role may execute
  -- them (pinned by the preconditions).
  if current_user in ('service_role', 'postgres', 'supabase_admin') then
    return new;
  end if;

  v_uid := (select auth.uid());
  if v_uid is null then
    raise exception using errcode = '42501', message = 'walk_requests: caller identity required';
  end if;

  if tg_op = 'INSERT' then
    if new.client_id is distinct from v_uid then
      raise exception using errcode = '42501', message = 'walk_requests: client_id must be the caller';
    end if;
    if new.walker_id is not null or new.selected_walker_id is not null then
      raise exception using errcode = '42501', message = 'walk_requests: provider assignment is server-managed';
    end if;
    return new;
  end if;

  -- UPDATE (also the DO UPDATE half of upserts). Same-value writes pass.
  if new.client_id is distinct from old.client_id then
    raise exception using errcode = '42501', message = 'walk_requests: client_id is immutable';
  end if;

  if new.walker_id is not distinct from old.walker_id
     and new.selected_walker_id is not distinct from old.selected_walker_id then
    return new;
  end if;

  -- Admins (profiles.role = 'admin'; role is server-managed by the Hotfix A profiles guard).
  if public.is_admin() then
    return new;
  end if;

  if new.walker_id is distinct from old.walker_id then
    raise exception using errcode = '42501', message = 'walk_requests: provider assignment is server-managed';
  end if;

  -- selected_walker_id: only the provider already assigned to an accepted booking may record
  -- itself (accept-dispatch follow-up). The assignment comes from OLD (set by dispatch), not
  -- from the caller's values; walker_id cannot change here, so the payout recipient
  -- (walker_id, else selected_walker_id) is unaffected.
  -- Positive authorization, NULL-safe: any NULL operand (unassigned booking, NULL status,
  -- clearing to NULL) makes the conjunction NULL, and IS NOT TRUE rejects it.
  if (old.walker_id = v_uid
      and old.status = 'accepted'
      and new.walker_id = v_uid
      and new.selected_walker_id = v_uid) is not true then
    raise exception using errcode = '42501', message = 'walk_requests: selected_walker_id is server-managed';
  end if;
  return new;
end;
$function$;

revoke all on function public.guard_walk_request_ownership() from public, anon, authenticated;

-- Fires after trg_walk_request_scheduler_defaults and zzz_enforce_walk_request_pre_dispatch_state
-- (BEFORE row triggers fire in name order), so it checks the final NEW row.
create trigger zzz_walk_requests_guard_ownership
  before insert or update on public.walk_requests
  for each row execute function public.guard_walk_request_ownership();

-- API roles must not attach their own triggers to walk_requests (a trigger named after the
-- guard could rewrite NEW once the guard has run). No application path uses this privilege.
revoke trigger on public.walk_requests from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. Postconditions
-- ---------------------------------------------------------------------------
do $$
declare
  v_table constant regclass := 'public.walk_requests'::regclass;
  v_fn    constant regprocedure := 'public.find_client_booking_overlaps(uuid,timestamptz,integer)'::regprocedure;
  v_diff  text;
  r       record;
begin
  if (select relrowsecurity and relforcerowsecurity from pg_catalog.pg_class where oid = v_table) is not true then
    raise exception 'C1b postcondition: walk_requests RLS is not enabled+forced';
  end if;

  -- Exactly the reviewed 11 walk_requests policies + the unchanged dispatch_attempts policy.
  with expected(tablename, policyname, cmd, roles, expr_md5) as (values
    ('walk_requests', 'Admins can manage all walk requests',        'DELETE', 'authenticated', '4ca46077787eba5fc57ee1de8f83e663'),
    ('walk_requests', 'Admins can update all walk requests',        'UPDATE', 'authenticated', '7699366615445423e1ae7edd16a4437c'),
    ('walk_requests', 'Clients can cancel their own jobs',          'UPDATE', 'authenticated', '4137ed32b5fb70b40e3910d57424de3c'),
    ('walk_requests', 'Clients can insert their own walk requests', 'INSERT', 'authenticated', '3a1a771b68820d964e82c20563842f49'),
    ('walk_requests', 'wr_admin_all',                               'ALL',    'authenticated', '7699366615445423e1ae7edd16a4437c'),
    ('walk_requests', 'wr_admin_select',                            'SELECT', 'authenticated', '4ca46077787eba5fc57ee1de8f83e663'),
    ('walk_requests', 'wr_client_select',                           'SELECT', 'authenticated', '4d8b1a17f60bb4e47992a12ea4206062'),
    ('walk_requests', 'wr_client_update',                           'UPDATE', 'authenticated', '464a4f3385a185e6f9afc99fb4e86a02'),
    ('walk_requests', 'wr_walker_dispatch_offer_select',            'SELECT', 'authenticated', '7ca817b7b28b43dd7e778761c73cf5c2'),
    ('walk_requests', 'wr_walker_select',                           'SELECT', 'authenticated', '3ba9832e2024ddae5235feec2f4ed5c4'),
    ('walk_requests', 'wr_walker_update',                           'UPDATE', 'authenticated', '155c243eb0f8588b82326962d2336244'),
    ('dispatch_attempts', 'dispatch_attempts_walker_select_own',    'SELECT', 'authenticated', '5e1d497dbd19c0ad4f565feb1c7745f9')),
  actual as (
    select tablename::text, policyname::text, cmd::text, array_to_string(roles, ',') as roles,
           md5(coalesce(qual, '') || '|' || coalesce(with_check, '')) as expr_md5
    from pg_catalog.pg_policies
    where schemaname = 'public' and tablename in ('walk_requests', 'dispatch_attempts', 'dispatch_candidates')
      and permissive = 'PERMISSIVE'),
  diff as ((select 'missing ' || tablename || '.' || policyname from (select * from expected except select * from actual) m)
           union all
           (select 'unexpected ' || tablename || '.' || policyname from (select * from actual except select * from expected) u))
  select string_agg(d, '; ' order by d) into v_diff from diff as x(d);
  if v_diff is not null
     or (select count(*) from pg_catalog.pg_policies where schemaname = 'public'
         and tablename in ('walk_requests', 'dispatch_attempts', 'dispatch_candidates')) <> 12 then
    raise exception 'C1b postcondition: booking policies differ from the reviewed result: %', coalesce(v_diff, 'count');
  end if;

  -- No walk_requests policy may depend on profiles (role-based access) or selected_walker_id.
  select string_agg(policyname, ', ') into v_diff
  from pg_catalog.pg_policies
  where schemaname = 'public' and tablename = 'walk_requests'
    and (coalesce(qual, '') || coalesce(with_check, '')) ~ '(profiles|selected_walker_id|payment_status)';
  if v_diff is not null then
    raise exception 'C1b postcondition: walk_requests policies still reference profiles/selected_walker_id/payment_status: %', v_diff;
  end if;

  select pg_catalog.pg_get_userbyid(p.proowner) as owner, p.prosecdef, l.lanname, p.provolatile, p.proconfig,
         md5(p.prosrc) as src_md5, p.proacl::text as acl,
         pg_catalog.pg_get_function_result(p.oid) as result into r
  from pg_catalog.pg_proc p join pg_catalog.pg_language l on l.oid = p.prolang
  where p.oid = v_fn;
  if (r.owner <> 'postgres' or r.prosecdef or r.lanname <> 'plpgsql' or r.provolatile <> 's'
      or r.proconfig is distinct from array['search_path=public, pg_temp']
      or r.src_md5 <> 'e762f6d264bd01aea9e24776676672c9'
      or r.result <> 'TABLE(request_id uuid, scheduled_for timestamp with time zone, service_type text, booking_timing text, recurring_booking_id uuid)') is not false then
    raise exception 'C1b postcondition: unexpected find_client_booking_overlaps (owner=% secdef=% lang=% vol=% config=% body=%)',
      r.owner, r.prosecdef, r.lanname, r.provolatile, r.proconfig, r.src_md5;
  end if;
  if r.acl is distinct from '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}' then
    raise exception 'C1b postcondition: find_client_booking_overlaps ACL changed: %', r.acl;
  end if;
  if (select count(*) from pg_catalog.pg_proc
      where pronamespace = 'public'::regnamespace and proname = 'find_client_booking_overlaps') <> 1 then
    raise exception 'C1b postcondition: expected exactly 1 find_client_booking_overlaps overload';
  end if;

  -- Ownership guard function: reviewed body, invoker, empty search_path, no API EXECUTE.
  select pg_catalog.pg_get_userbyid(p.proowner) as owner, p.prosecdef, l.lanname, p.proconfig,
         md5(p.prosrc) as src_md5, p.proacl::text as acl,
         (select count(*) from pg_catalog.pg_proc where proname = 'guard_walk_request_ownership') as overloads into r
  from pg_catalog.pg_proc p join pg_catalog.pg_language l on l.oid = p.prolang
  where p.oid = 'public.guard_walk_request_ownership()'::regprocedure;
  if (r.owner <> 'postgres' or r.prosecdef or r.lanname <> 'plpgsql' or r.overloads <> 1
      or r.proconfig is distinct from array['search_path=""']
      or r.src_md5 <> '0ff6f25d4737244c1c4a8d723cc9bb3e') is not false then
    raise exception 'C1b postcondition: unexpected guard_walk_request_ownership (owner=% secdef=% lang=% config=% body=%)',
      r.owner, r.prosecdef, r.lanname, r.proconfig, r.src_md5;
  end if;
  if r.acl is distinct from '{postgres=X/postgres,service_role=X/postgres}' then
    raise exception 'C1b postcondition: guard_walk_request_ownership ACL %', r.acl;
  end if;

  -- walk_requests triggers: the reviewed two plus the guard, all enabled; the guard is the last
  -- BEFORE row trigger for INSERT and for UPDATE.
  with expected(tgname, def, enabled) as (values
    ('trg_walk_request_scheduler_defaults',
     'CREATE TRIGGER trg_walk_request_scheduler_defaults BEFORE INSERT OR UPDATE ON public.walk_requests FOR EACH ROW EXECUTE FUNCTION set_walk_request_scheduler_defaults()', 'O'),
    ('zzz_enforce_walk_request_pre_dispatch_state',
     'CREATE TRIGGER zzz_enforce_walk_request_pre_dispatch_state BEFORE INSERT OR UPDATE OF dispatch_state, smart_dispatch_state, walker_id ON public.walk_requests FOR EACH ROW EXECUTE FUNCTION enforce_walk_request_pre_dispatch_state()', 'O'),
    ('zzz_walk_requests_guard_ownership',
     'CREATE TRIGGER zzz_walk_requests_guard_ownership BEFORE INSERT OR UPDATE ON public.walk_requests FOR EACH ROW EXECUTE FUNCTION guard_walk_request_ownership()', 'O')),
  actual as (
    select t.tgname::text, pg_catalog.pg_get_triggerdef(t.oid) as def, t.tgenabled::text as enabled
    from pg_catalog.pg_trigger t where t.tgrelid = v_table and not t.tgisinternal),
  diff as ((select 'missing ' || tgname from (select * from expected except select * from actual) m)
           union all
           (select 'unexpected ' || tgname from (select * from actual except select * from expected) u))
  select string_agg(d, '; ' order by d) into v_diff from diff as x(d);
  if v_diff is not null then
    raise exception 'C1b postcondition: walk_requests triggers differ from the reviewed result: %', v_diff;
  end if;
  if (select max(t.tgname collate "C") from pg_catalog.pg_trigger t
      where t.tgrelid = v_table and not t.tgisinternal
        and (t.tgtype & 1) = 1 and (t.tgtype & 2) = 2 and (t.tgtype & (4 | 16)) <> 0) is distinct from 'zzz_walk_requests_guard_ownership' then
    raise exception 'C1b postcondition: ownership guard is not the last BEFORE row trigger';
  end if;
  if pg_catalog.has_table_privilege('anon', v_table, 'TRIGGER') or pg_catalog.has_table_privilege('authenticated', v_table, 'TRIGGER')
     or not pg_catalog.has_table_privilege('authenticated', v_table, 'SELECT, INSERT, UPDATE, DELETE') then
    raise exception 'C1b postcondition: unexpected walk_requests privileges for the API roles';
  end if;
end $$;
