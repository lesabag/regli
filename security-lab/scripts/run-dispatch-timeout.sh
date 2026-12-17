#!/usr/bin/env bash
# Dispatch timeout reliability on disposable state built exactly like production after C1b:
#   fresh lab (baseline-c0) -> Hotfix A, C0, C1a, C1b through the real runner -> C1b state ==
#   expected/c1b-postdeploy.txt -> dispatch-timeout suite 'before' (defects reproduced)
#   -> fail-closed sabotage of 2026121701 -> real runner applies 2026121701 -> reviewed
#   fingerprint delta -> suite 'locks' -> production cron job 'advance-dispatch' seeded exactly
#   as in production (schedule '* * * * *', reviewed command) -> fail-closed sabotage of
#   2026121702 -> real runner applies 2026121702 -> suite 'cron' (pg_cron really runs the job)
#   -> every existing security suite in the after state (Hotfix A, C0, C1a, C1b).
# With REGLI_SECURITY_LAB_REALTIME=1 the Realtime service runs too (R cases + C1b Realtime suite).
# Containers are created only through the loopback proxy (see README). Torn down on exit unless
# REGLI_SECURITY_LAB_KEEP=1.
export REGLI_SECURITY_LAB_BASELINE=baseline-c0
source "$(dirname "$0")/lib.sh"
cd "$REPO_ROOT"
[[ "${REGLI_SECURITY_LAB_KEEP:-}" == "1" ]] || trap '"$LAB_ROOT/scripts/teardown-lab.sh"' EXIT
M1=2026121701_dispatch_lock_ordering.sql
M2=2026121702_dispatch_expiry_cron_5s.sql

"$LAB_ROOT/scripts/teardown-lab.sh"
"$LAB_ROOT/scripts/setup-lab.sh"
"$LAB_ROOT/scripts/apply-migration.sh" 2026120701_security_hotfix_a_privileges.sql --stage-only
identity_prelude | lab_psql >/dev/null
lab_cli migration repair 2026120701 --status applied --local >&2
"$LAB_ROOT/scripts/apply-migration.sh" 2026120901_security_c0_dispatch_authorization.sql
"$LAB_ROOT/scripts/apply-migration.sh" 2026121301_security_c1a_anonymous_booking_access.sql
"$LAB_ROOT/scripts/apply-migration.sh" 2026121501_security_c1b_authenticated_booking_access.sql

c1a_state() { lab_psql -At -F ' | ' <"$LAB_ROOT/sql/c1a-state.sql"; }
c1b_state() { lab_psql -At -F ' | ' <"$LAB_ROOT/sql/c1b-state.sql"; }
fingerprint() { lab_psql -F ' | ' <"$LAB_ROOT/sql/fingerprint.sql"; }
c1b_state | diff "$LAB_ROOT/expected/c1b-postdeploy.txt" - || die "lab is not in the production C1b state (expected/c1b-postdeploy.txt)"
log "lab matches production after C1b (expected/c1b-postdeploy.txt)"

dtr_suite() { # <mode> [env...]
  local mode="$1"; shift
  env REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=after REGLI_SECURITY_LAB_DTR="$mode" "$@" \
    node --test --test-concurrency=1 --experimental-strip-types \
      "$LAB_ROOT/tests/dispatch-timeout.lab.ts" "$LAB_ROOT/tests/safety-guards.lab.ts" 2>&1 | tee "$WORK/logs/dtr-$mode.log"
  return "${PIPESTATUS[0]}"
}
delta() { # <before> <after> <expected-name>
  diff "$1" "$2" | grep '^[<>]' | sed 's/^</-/; s/^>/+/' >"$WORK/$3" || true
  [[ -f "$LAB_ROOT/expected/$3" ]] || die "no reviewed expected/$3; review $WORK/$3 first"
  diff "$LAB_ROOT/expected/$3" "$WORK/$3" || die "fingerprint delta differs from the reviewed expected/$3"
  log "fingerprint delta matches expected/$3"
}
# Sabotage: the migration must abort (fail closed) with the expected message; nothing persists.
sabotage() { # <id> <migration> <regex> <sabotage sql>
  local out rc
  out="$({ echo 'begin;'; echo "$4"; cat "$REPO_ROOT/supabase/migrations/$2"; echo 'rollback;'; } | lab_write 2>&1)" && rc=0 || rc=$?
  if [[ "$3" == "SUCCESS" ]]; then
    [[ $rc -eq 0 ]] || die "$1: expected success, got: $(echo "$out" | grep -m1 ERROR)"
  else
    [[ $rc -ne 0 ]] && grep -Eq "$3" <<<"$out" || die "$1: expected abort matching /$3/, got rc=$rc: $(echo "$out" | grep -m1 -E 'ERROR|NOTICE')"
  fi
  log "$1 ok"
}

dtr_suite before ALLOW_VULN_REPRO=1 || die "dispatch-timeout before suite failed"

# ---------------------------------------------------------------- 2026121701
pre_fns="$(echo "select md5(string_agg(md5(pg_get_functiondef(p.oid)) || p.proacl::text, ',' order by p.proname)) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('accept_dispatch_attempt','advance_dispatch_request','decline_dispatch_attempt','process_expired_dispatch_attempts');" | lab_psql)"
sabotage X01-drift-accept "$M1" 'precondition failed: public.accept_dispatch_attempt.* differs from the reviewed definition' \
  "comment on function public.accept_dispatch_attempt(uuid,uuid,uuid) is null; create or replace function public.accept_dispatch_attempt(p_request_id uuid, p_attempt_id uuid, p_walker_id uuid) returns table(ok boolean, message text) language sql security definer set search_path to 'public', 'pg_temp' as \$\$ select true, 'drift' \$\$;"
sabotage X02-drift-advance "$M1" 'precondition failed: public.advance_dispatch_request.* differs' \
  "create or replace function public.advance_dispatch_request(p_request_id uuid, p_timeout_seconds integer default 20) returns table(ok boolean, message text, attempt_id uuid, attempt_no integer) language sql security definer set search_path to 'public', 'pg_temp' as \$\$ select false, 'drift', null::uuid, null::integer \$\$;"
sabotage X03-acl-drift "$M1" 'precondition failed: public.decline_dispatch_attempt.* owner/ACL/definer' \
  "grant execute on function public.decline_dispatch_attempt(uuid,uuid,uuid,integer) to authenticated;"
sabotage X04-missing-logger "$M1" 'log_dispatch_event missing' \
  "drop function public.log_dispatch_event(uuid,uuid,text,jsonb) cascade;"
post_fns="$(echo "select md5(string_agg(md5(pg_get_functiondef(p.oid)) || p.proacl::text, ',' order by p.proname)) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('accept_dispatch_attempt','advance_dispatch_request','decline_dispatch_attempt','process_expired_dispatch_attempts');" | lab_psql)"
[[ "$pre_fns" == "$post_fns" ]] || die "sabotage left changes behind"

fingerprint >"$WORK/dtr-fp-0.txt"
m1_at="$(echo "select now();" | lab_psql)"
deadlocks_m1="$(echo "select deadlocks from pg_stat_database where datname = 'postgres';" | lab_psql)"
# Staged push, the production deployment mechanism (deploy-dtr-db.sh): with both migrations
# present a standard `db push` would apply both; the staged workdir (everything except M2)
# applies exactly M1.
source "$LAB_ROOT/scripts/stage-migrations.sh"
stage_src="$(mktemp -d "$WORK/stage-src.XXXXXX")"
cp -p "$WORK"/supabase/migrations/*.sql "$REPO_ROOT/supabase/migrations/$M1" "$REPO_ROOT/supabase/migrations/$M2" "$stage_src/"
for f in "$M1" "$M2"; do
  [[ "$(shasum -a 256 "$stage_src/$f" | cut -d' ' -f1)" == "$(awk -v n="$f" '$2 == n { print $1 }' "$LAB_ROOT/expected/approved-migrations.sha256")" ]] || die "$f not approved"
done
stage_all="$(mktemp -d "$WORK/stage-all.XXXXXX")" stage_m1="$(mktemp -d "$WORK/stage-m1.XXXXXX")"
for st in "$stage_all" "$stage_m1"; do mkdir -p "$st/supabase"; cp "$WORK/supabase/config.toml" "$st/supabase/config.toml"; done
stage_migrations "$stage_src" "$stage_all/supabase/migrations" || die "staging (all) failed"
stage_migrations "$stage_src" "$stage_m1/supabase/migrations" "$M2" || die "staging (M1 only) failed"
scrubbed supabase --workdir "$stage_all" db push --local --dry-run >"$WORK/logs/dtr-dry-all.txt" 2>&1 || die "dry-run (all) failed"
[[ "$(dry_run_migrations "$WORK/logs/dtr-dry-all.txt")" == "$M1 $M2" ]] || die "standard push would not list exactly $M1 $M2: $(cat "$WORK/logs/dtr-dry-all.txt")"
log "standard push would apply both: $M1 $M2"
scrubbed supabase --workdir "$stage_m1" db push --local --dry-run >"$WORK/logs/dtr-dry-m1.txt" 2>&1 || die "dry-run (M1) failed"
[[ "$(dry_run_migrations "$WORK/logs/dtr-dry-m1.txt")" == "$M1" ]] || die "staged push does not list exactly $M1: $(cat "$WORK/logs/dtr-dry-m1.txt")"
identity_prelude | lab_psql >/dev/null   # connection identity, immediately before the write
log "applying $M1 with: supabase db push --local (staged workdir without $M2)"
scrubbed supabase --workdir "$stage_m1" db push --local --yes >"$WORK/logs/dtr-push-m1.txt" 2>&1 || die "staged push failed: $(cat "$WORK/logs/dtr-push-m1.txt")"
echo "notify pgrst, 'reload schema';" | lab_psql >/dev/null
"$LAB_ROOT/scripts/apply-migration.sh" "$M1" --stage-only   # keep the lab workdir history in step
hist="$(echo "select string_agg(version, ' ' order by version) from supabase_migrations.schema_migrations where version in ('2026121701', '2026121702');" | lab_psql)"
[[ "$hist" == "2026121701" ]] || die "after the staged push the history is '$hist', expected only 2026121701"
log "staged push applied exactly $M1; $M2 still pending"
fingerprint >"$WORK/dtr-fp-1.txt"
delta "$WORK/dtr-fp-0.txt" "$WORK/dtr-fp-1.txt" dispatch-timeout-fingerprint-delta-1.txt
c1a_state | diff "$LAB_ROOT/expected/c1a-postdeploy-after-c1b.txt" - || die "C1a containment changed"
c1b_state >"$WORK/dtr-c1b-state-1.txt"
diff "$LAB_ROOT/expected/c1b-postdeploy.txt" "$WORK/dtr-c1b-state-1.txt" >"$WORK/dtr-c1b-state-1.diff" || true
diff "$LAB_ROOT/expected/dispatch-timeout-c1b-state-delta.txt" "$WORK/dtr-c1b-state-1.diff" || die "C1b state delta differs from expected/dispatch-timeout-c1b-state-delta.txt"
log "C1a state unchanged; C1b state delta matches the reviewed delta"
dtr_suite locks || die "dispatch-timeout locks suite failed"

# ---------------------------------------------------------------- 2026121702
# Production job 'advance-dispatch' (job 33), command byte-identical (md5 73037ef4...).
seed_job="select cron.schedule('advance-dispatch', '* * * * *', \$cmd\$
  select * from public.process_expired_dispatch_attempts(100, 20);
  \$cmd\$);"
sabotage X05-no-job "$M2" 'expected exactly one advance-dispatch job, found 0' "select 1;"
# Production job id 33 (the C0 state probe and deploy-dtr-db.sh address job 33): lab-only sequence
# position so the seeded job gets that id.
echo "select setval('cron.jobid_seq', 32, true);" | LAB_PSQL_USER=supabase_admin lab_write >/dev/null
echo "$seed_job" | lab_write >/dev/null
[[ "$(echo "select jobid from cron.job where jobname = 'advance-dispatch';" | lab_psql)" == "33" ]] || die "seeded job is not job 33"
[[ "$(echo "select md5(command) || ' ' || schedule from cron.job where jobname = 'advance-dispatch';" | lab_psql)" == "73037ef453edc5996abaf99c5f41751a * * * * *" ]] \
  || die "seeded job differs from production"
sabotage X06-command-drift "$M2" 'differs from the reviewed job' \
  "select cron.alter_job((select jobid from cron.job where jobname = 'advance-dispatch'), command := 'select 1;');"
sabotage X07-schedule-drift "$M2" "unexpected advance-dispatch schedule \*/2" \
  "select cron.alter_job((select jobid from cron.job where jobname = 'advance-dispatch'), schedule := '*/2 * * * *');"
sabotage X08-inactive "$M2" 'differs from the reviewed job' \
  "select cron.alter_job((select jobid from cron.job where jobname = 'advance-dispatch'), active := false);"
sabotage X09-already-5s-is-noop "$M2" SUCCESS \
  "select cron.alter_job((select jobid from cron.job where jobname = 'advance-dispatch'), schedule := '5 seconds');"
[[ "$(echo "select schedule || ' ' || active from cron.job where jobname = 'advance-dispatch';" | lab_psql)" == "* * * * * true" ]] || die "sabotage left cron changes behind"

# Deployment verification baselines, state 1 (2026121701 applied, cron 33 every minute).
"$LAB_ROOT/scripts/test-dtr-verification.sh" 1 || die "deployment verification regression (state 1) failed"

job_before="$(echo "select jobid || '|' || md5(command) || '|' || username || '|' || database || '|' || nodename || '|' || nodeport || '|' || active from cron.job where jobname = 'advance-dispatch';" | lab_psql)"
fingerprint >"$WORK/dtr-fp-2.txt"
"$LAB_ROOT/scripts/apply-migration.sh" "$M2"
fingerprint >"$WORK/dtr-fp-3.txt"
delta "$WORK/dtr-fp-2.txt" "$WORK/dtr-fp-3.txt" dispatch-timeout-fingerprint-delta-2.txt
job_after="$(echo "select jobid || '|' || md5(command) || '|' || username || '|' || database || '|' || nodename || '|' || nodeport || '|' || active from cron.job where jobname = 'advance-dispatch';" | lab_psql)"
[[ "$job_before" == "$job_after" ]] || die "cron job identity/command/authorization changed: $job_before -> $job_after"
[[ "$(echo "select schedule from cron.job where jobname = 'advance-dispatch';" | lab_psql)" == "5 seconds" ]] || die "cron schedule not 5 seconds"
log "cron job advance-dispatch now every 5 seconds; id, command, user, database, node, active unchanged"
# Deployment verification baselines, state 2, and fail-closed sabotage (rolled back).
"$LAB_ROOT/scripts/test-dtr-verification.sh" 2 || die "deployment verification regression (state 2) failed"
# Re-running the migration body is a no-op (idempotent guard).
{ cat "$REPO_ROOT/supabase/migrations/$M2"; } | lab_write >/dev/null 2>&1 || die "re-running $M2 is not a no-op"
sleep 12   # let pg_cron run the job a few times before the suite

dtr_suite cron || die "dispatch-timeout cron suite failed"
lab_psql -F ' | ' <"$LAB_ROOT/sql/dispatch-timeout-monitor.sql" | tee "$WORK/dtr-monitor.txt"
grep -q '^STUCK: .* | 0$' "$WORK/dtr-monitor.txt" || die "monitor reports stuck expired offers"
# Since 2026121701 (the before-phase reproduces deadlocks on purpose): no advance failures, no deadlocks.
[[ "$(echo "select count(*) from public.dispatch_events where event_type = 'dispatch_timeout_advance_failed' and created_at >= '$m1_at';" | lab_psql)" == "0" ]] \
  || die "advance failures since 2026121701"
[[ "$(echo "select deadlocks from pg_stat_database where datname = 'postgres';" | lab_psql)" == "$deadlocks_m1" ]] || die "deadlocks since 2026121701"
log "monitor: no stuck offers; no advance failures and no deadlocks since 2026121701"

# ---------------------------------------------------------------- existing suites, after state
if ! REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=after REGLI_SECURITY_LAB_C0=after REGLI_SECURITY_LAB_C1=after REGLI_SECURITY_LAB_C1B=after \
     ALLOW_LAB_SABOTAGE=1 npm run --silent test:security-lab 2>&1 | tee "$WORK/logs/dtr-regression.log"; then
  die "existing security suites failed in the dispatch-timeout after state"
fi
log "dispatch timeout reliability reproduced and fixed: before, locks, cron and regression suites passed"
