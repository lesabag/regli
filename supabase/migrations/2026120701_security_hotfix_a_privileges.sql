-- Security Hotfix A
--   S0: block unauthorized assignment/removal of admin (profiles.role, profiles.is_admin)
--   S2: restrict credit_walker_wallet (both overloads) to service_role
--   S3 (database half): server-owned Stripe identity and payout-readiness profile fields
--
-- Forward-only. No data changes. The live RLS policies on public.profiles differ from
-- the repository migrations; they are intentionally left untouched. The guard trigger
-- enforces these rules for every row that RLS admits, regardless of policy definitions.
--
-- Atomicity: every statement below runs in the single transaction the migration runner
-- opens for this file. Any failed precondition or postcondition raises, and the whole
-- file (revokes, function, trigger) is rolled back. No control is ever skipped silently.

-- Bounded locking: CREATE TRIGGER needs a SHARE ROW EXCLUSIVE lock on public.profiles.
-- If a writer holds a conflicting lock, give up after 5s (whole file rolls back) instead
-- of queueing every subsequent profiles write behind this migration. SET LOCAL ends with
-- this file's transaction, so nothing leaks into later transactions or sessions.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ---------------------------------------------------------------------------
-- 0. Preconditions: abort if live objects differ from what was reviewed.
-- ---------------------------------------------------------------------------
do $$
declare
  v_missing text;
  v_extra   int;
  v_member  text;
begin
  select string_agg(c, ', ') into v_missing
  from unnest(array['role', 'is_admin', 'stripe_customer_id', 'stripe_connect_account_id',
                    'stripe_connect_onboarding_complete', 'stripe_details_submitted',
                    'payouts_enabled', 'charges_enabled']) as c
  where not exists (select 1 from information_schema.columns
                    where table_schema = 'public' and table_name = 'profiles' and column_name = c);
  if v_missing is not null then
    raise exception 'Hotfix A precondition: public.profiles missing column(s): %', v_missing;
  end if;

  if to_regprocedure('public.credit_walker_wallet(uuid, uuid, numeric, text)') is null
     or to_regprocedure('public.credit_walker_wallet(uuid, uuid, numeric, text, text)') is null then
    raise exception 'Hotfix A precondition: expected credit_walker_wallet signatures not found';
  end if;

  select count(*) into v_extra
  from pg_catalog.pg_proc
  where proname = 'credit_walker_wallet'
    and pronamespace = 'public'::regnamespace
    and oid not in ('public.credit_walker_wallet(uuid, uuid, numeric, text)'::regprocedure,
                    'public.credit_walker_wallet(uuid, uuid, numeric, text, text)'::regprocedure);
  if v_extra > 0 then
    raise exception 'Hotfix A precondition: % unexpected credit_walker_wallet overload(s)', v_extra;
  end if;

  -- The guard trusts current_user. That is only sound if API roles cannot act as a
  -- privileged role through membership.
  select string_agg(r || '->' || m, ', ') into v_member
  from unnest(array['anon', 'authenticated']) as r,
       unnest(array['service_role', 'postgres', 'supabase_admin']) as m
  where pg_catalog.pg_has_role(r, m, 'MEMBER');
  if v_member is not null then
    raise exception 'Hotfix A precondition: API role has privileged membership: %', v_member;
  end if;

  if to_regprocedure('public.guard_profile_privileged_columns()') is not null then
    raise exception 'Hotfix A precondition: public.guard_profile_privileged_columns() already exists';
  end if;

  if exists (select 1 from pg_catalog.pg_trigger
             where tgrelid = 'public.profiles'::regclass
               and tgname = 'zzz_profiles_guard_privileged_columns') then
    raise exception 'Hotfix A precondition: trigger zzz_profiles_guard_privileged_columns already exists';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 1. S2: wallet credit RPC. service_role only, pinned search_path.
--    Both bodies schema-qualify every relation (public.wallet_transactions,
--    public.walker_wallets) and use only pg_catalog built-ins, so search_path = ''
--    is safe. Verified callers (capture-payment, stripe-webhook; deployed code is
--    identical to the repository) all use the service-role client and the
--    5-argument overload. The 4-argument overload has no callers; it keeps
--    service_role only to avoid any behavior change in this hotfix.
-- ---------------------------------------------------------------------------
revoke execute on function public.credit_walker_wallet(uuid, uuid, numeric, text)       from public, anon, authenticated;
revoke execute on function public.credit_walker_wallet(uuid, uuid, numeric, text, text) from public, anon, authenticated;
grant  execute on function public.credit_walker_wallet(uuid, uuid, numeric, text)       to service_role;
grant  execute on function public.credit_walker_wallet(uuid, uuid, numeric, text, text) to service_role;
alter  function public.credit_walker_wallet(uuid, uuid, numeric, text)       set search_path = '';
alter  function public.credit_walker_wallet(uuid, uuid, numeric, text, text) set search_path = '';

-- ---------------------------------------------------------------------------
-- 2. S0 + S3: guard privileged profile columns.
--
--    Trust comes only from current_user: PostgREST switches to anon / authenticated /
--    service_role based on the verified JWT role, and direct database sessions
--    (migrations, SQL editor, platform) run as postgres / supabase_admin. Nothing is
--    derived from profile data, is_admin(), or user-influenced claims.
--
--    SECURITY INVOKER is required so current_user is the caller.
--    Invariant: no SECURITY DEFINER function may write public.profiles (verified:
--    none exists today), otherwise it would run as its owner and pass this guard.
--
--    The trigger fires on every INSERT and UPDATE (no column filter) and is named
--    zzz_* so it fires after the other BEFORE triggers on profiles and therefore sees
--    the final NEW row.
-- ---------------------------------------------------------------------------
create function public.guard_profile_privileged_columns()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if current_user in ('service_role', 'postgres', 'supabase_admin') then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.role is null or new.role not in ('client', 'walker') then
      raise exception using errcode = '42501',
        message = 'profiles: role must be client or walker';
    end if;
    if coalesce(new.is_admin, false) then
      raise exception using errcode = '42501',
        message = 'profiles: is_admin is server-managed';
    end if;
    if new.stripe_customer_id is not null
       or new.stripe_connect_account_id is not null
       or coalesce(new.stripe_connect_onboarding_complete, false)
       or coalesce(new.stripe_details_submitted, false)
       or coalesce(new.payouts_enabled, false)
       or coalesce(new.charges_enabled, false) then
      raise exception using errcode = '42501',
        message = 'profiles: payment fields are server-managed';
    end if;
    return new;
  end if;

  -- UPDATE (including the DO UPDATE half of PostgREST upserts)
  if new.role is distinct from old.role then
    -- Client <-> walker transitions remain allowed (provider onboarding).
    if old.role = 'admin' or new.role is null or new.role not in ('client', 'walker') then
      raise exception using errcode = '42501',
        message = 'profiles: role change not permitted';
    end if;
  end if;
  if new.is_admin is distinct from old.is_admin then
    raise exception using errcode = '42501',
      message = 'profiles: is_admin is server-managed';
  end if;
  if (new.stripe_customer_id, new.stripe_connect_account_id,
      new.stripe_connect_onboarding_complete, new.stripe_details_submitted,
      new.payouts_enabled, new.charges_enabled)
     is distinct from
     (old.stripe_customer_id, old.stripe_connect_account_id,
      old.stripe_connect_onboarding_complete, old.stripe_details_submitted,
      old.payouts_enabled, old.charges_enabled) then
    raise exception using errcode = '42501',
      message = 'profiles: payment fields are server-managed';
  end if;
  return new;
end;
$$;

-- Trigger functions cannot be called through PostgREST, but default privileges in
-- the public schema auto-grant EXECUTE to anon/authenticated. Revoke explicitly.
revoke all on function public.guard_profile_privileged_columns() from public, anon, authenticated;

create trigger zzz_profiles_guard_privileged_columns
  before insert or update on public.profiles
  for each row execute function public.guard_profile_privileged_columns();

-- ---------------------------------------------------------------------------
-- 3. Postconditions: abort (roll back the whole file) if any control is not in effect.
--    has_function_privilege() reports effective privileges, including PUBLIC and
--    inherited role memberships.
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
begin
  for r in select p.oid::regprocedure as sig, p.proconfig, pg_catalog.pg_get_userbyid(p.proowner) as owner
           from pg_catalog.pg_proc p
           where p.proname = 'credit_walker_wallet' and p.pronamespace = 'public'::regnamespace loop
    if pg_catalog.has_function_privilege('anon', r.sig, 'EXECUTE')
       or pg_catalog.has_function_privilege('authenticated', r.sig, 'EXECUTE') then
      raise exception 'Hotfix A postcondition: % still executable by anon/authenticated', r.sig;
    end if;
    if not pg_catalog.has_function_privilege('service_role', r.sig, 'EXECUTE') then
      raise exception 'Hotfix A postcondition: % not executable by service_role', r.sig;
    end if;
    if r.proconfig is null or not ('search_path=""' = any (r.proconfig)) then
      raise exception 'Hotfix A postcondition: % search_path not pinned (config=%)', r.sig, r.proconfig;
    end if;
    if r.owner <> 'postgres' then
      raise exception 'Hotfix A postcondition: % unexpected owner %', r.sig, r.owner;
    end if;
  end loop;

  if exists (select 1 from pg_catalog.pg_proc
             where oid = 'public.guard_profile_privileged_columns()'::regprocedure and prosecdef) then
    raise exception 'Hotfix A postcondition: guard function must be SECURITY INVOKER';
  end if;
  if pg_catalog.has_function_privilege('anon', 'public.guard_profile_privileged_columns()', 'EXECUTE')
     or pg_catalog.has_function_privilege('authenticated', 'public.guard_profile_privileged_columns()', 'EXECUTE') then
    raise exception 'Hotfix A postcondition: guard function executable by anon/authenticated';
  end if;

  if not exists (select 1 from pg_catalog.pg_trigger
                 where tgrelid = 'public.profiles'::regclass
                   and tgname = 'zzz_profiles_guard_privileged_columns'
                   and tgenabled = 'O') then
    raise exception 'Hotfix A postcondition: guard trigger missing or disabled';
  end if;
end $$;
