select 'guard_fn_exists='||(to_regprocedure('public.guard_profile_privileged_columns()') is not null)::text
 ||' trigger_exists='||exists(select 1 from pg_trigger where tgname='zzz_profiles_guard_privileged_columns')::text
 ||' anon_exec_5arg='||has_function_privilege('anon','public.credit_walker_wallet(uuid,uuid,numeric,text,text)','EXECUTE')::text
 ||' anon_direct_acl='||(select (proacl::text like '%anon=X%')::text from pg_proc where oid='public.credit_walker_wallet(uuid,uuid,numeric,text,text)'::regprocedure)
 ||' search_path_5arg='||coalesce((select array_to_string(proconfig,',') from pg_proc where oid='public.credit_walker_wallet(uuid,uuid,numeric,text,text)'::regprocedure),'unset')
 ||' recorded='||coalesce((select (count(*)>0)::text from supabase_migrations.schema_migrations where version='2026120701'),'no-table');
