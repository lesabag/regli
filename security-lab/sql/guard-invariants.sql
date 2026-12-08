-- Profile-guard invariants. Read-only. Output: "k | v" rows (psql -At -F ' | ').
-- Rows with k starting "violation:" must never appear. "info:" rows are compared
-- against reviewed expectations by the lab tests.
--
-- Why these matter: the guard trigger trusts current_user. Anything that writes
-- public.profiles while running as a privileged role (SECURITY DEFINER functions,
-- trigger functions fired from inside them) or that runs after the guard and edits
-- NEW, or that stops triggers from firing, would bypass it.

with
system_schema(n) as (
  values ('pg_catalog'), ('information_schema'), ('auth'), ('storage'), ('realtime'),
         ('_realtime'), ('extensions'), ('graphql'), ('graphql_public'), ('vault'),
         ('net'), ('cron'), ('pgbouncer'), ('supabase_functions'), ('pgsodium'),
         ('pgsodium_masks'), ('supabase_migrations'), ('security_lab')
),
user_fn as (
  select p.oid, p.oid::regprocedure::text as sig, p.prosecdef, p.prosrc,
         pg_catalog.pg_get_userbyid(p.proowner) as owner
  from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace ns on ns.oid = p.pronamespace
  where ns.nspname not in (select n from system_schema)
    and ns.nspname not like 'pg\_%'
    and not exists (select 1 from pg_catalog.pg_depend d
                    where d.classid = 'pg_catalog.pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
),
writes_profiles as (
  select * from user_fn
  where prosrc ~* '(\mupdate\s+(only\s+)?("?public"?\s*\.\s*)?"?profiles"?\M|\minsert\s+into\s+("?public"?\s*\.\s*)?"?profiles"?\M|\mmerge\s+into\s+("?public"?\s*\.\s*)?"?profiles"?\M|\mcopy\s+("?public"?\s*\.\s*)?"?profiles"?\M)'
)
select k, v from (
  -- 1. No SECURITY DEFINER function may write public.profiles (it would pass the guard).
  select 'violation:definer_writes_profiles' as k, sig || ' owner=' || owner as v
  from writes_profiles where prosecdef

  -- 2. No trigger on another table may write profiles: when fired from a definer
  --    function or a service path it runs as a privileged role.
  union all
  select 'violation:foreign_trigger_writes_profiles',
         t.tgrelid::regclass::text || '.' || t.tgname || ' fn=' || w.sig
  from pg_catalog.pg_trigger t
  join writes_profiles w on w.oid = t.tgfoid
  where not t.tgisinternal and t.tgrelid <> 'public.profiles'::regclass

  -- 3. No definer function may switch roles, disable triggers or change replication role.
  union all
  select 'violation:definer_trigger_or_role_control', sig
  from user_fn
  where prosecdef
    and prosrc ~* '(disable\s+trigger|session_replication_role|\mset\s+(local\s+|session\s+)?role\M|set_config\s*\(\s*''role''|\mset\s+session\s+authorization\M)'

  -- 4. Guard must be the last enabled BEFORE ROW INSERT/UPDATE trigger on profiles
  --    (Postgres fires same-timing triggers in byte order of their names).
  union all
  select 'violation:before_trigger_after_guard', t.tgname
  from pg_catalog.pg_trigger t
  where t.tgrelid = 'public.profiles'::regclass and not t.tgisinternal
    and (t.tgtype::int & 3) = 3          -- ROW + BEFORE
    and (t.tgtype::int & 20) <> 0        -- INSERT or UPDATE
    and t.tgenabled <> 'D'
    and t.tgname collate "C" > 'zzz_profiles_guard_privileged_columns' collate "C"

  -- 5. Informational rows compared against reviewed expectations.
  union all
  select 'info:exposed_definer_dynamic_sql', sig || ' md5=' || md5(prosrc)
  from user_fn f
  where prosecdef and prosrc ~* '\mexecute\M'
    and (pg_catalog.has_function_privilege('anon', f.oid, 'EXECUTE')
         or pg_catalog.has_function_privilege('authenticated', f.oid, 'EXECUTE'))

  union all
  select 'info:profiles_before_row_triggers',
         string_agg(t.tgname || ':' || t.tgenabled::text, ',' order by t.tgname collate "C")
  from pg_catalog.pg_trigger t
  where t.tgrelid = 'public.profiles'::regclass and not t.tgisinternal and (t.tgtype::int & 3) = 3

  union all
  select 'info:guard_trigger',
         pg_catalog.pg_get_triggerdef(t.oid) || ' enabled=' || t.tgenabled::text
         || ' when=' || (t.tgqual is not null)::text || ' columns=' || t.tgattr::text
  from pg_catalog.pg_trigger t
  where t.tgrelid = 'public.profiles'::regclass and t.tgname = 'zzz_profiles_guard_privileged_columns'

  union all
  select 'info:guard_function',
         'secdef=' || p.prosecdef::text || ' owner=' || pg_catalog.pg_get_userbyid(p.proowner)
         || ' cfg=' || coalesce(array_to_string(p.proconfig, ','), '-') || ' md5=' || md5(p.prosrc)
         || ' anon=' || pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')::text
         || ' auth=' || pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')::text
  from pg_catalog.pg_proc p
  where p.oid = to_regprocedure('public.guard_profile_privileged_columns()')

  union all
  select 'info:wallet_rpc ' || p.oid::regprocedure::text,
         'secdef=' || p.prosecdef::text || ' owner=' || pg_catalog.pg_get_userbyid(p.proowner)
         || ' cfg=' || coalesce(array_to_string(p.proconfig, ','), '-')
         || ' anon=' || pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')::text
         || ' auth=' || pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')::text
         || ' svc=' || pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE')::text
         || ' public=' || coalesce((select bool_or(a.grantee = 0) from aclexplode(p.proacl) a
                                    where a.privilege_type = 'EXECUTE'), true)::text
  from pg_catalog.pg_proc p
  where p.proname = 'credit_walker_wallet' and p.pronamespace = 'public'::regnamespace

  union all
  select 'info:api_role_privileged_membership',
         coalesce(string_agg(r || '->' || m, ','), 'none')
  from unnest(array['anon', 'authenticated']) as r,
       unnest(array['service_role', 'postgres', 'supabase_admin']) as m
  where pg_catalog.pg_has_role(r, m, 'MEMBER')
) s
order by k, v;
