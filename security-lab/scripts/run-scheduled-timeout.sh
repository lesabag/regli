#!/usr/bin/env bash
# Scheduled dispatch response window 60 s -> 20 s (run-scheduled-dispatch only), isolated lab.
#   1. lab in the production database state: Hotfix A, C0, C1a, C1b, 2026121701, cron job 33
#      'advance-dispatch' seeded with the production id and command, 2026121702 (every 5 seconds)
#   2. sources: the patched function equals expected/run-scheduled-dispatch-release-sources.txt;
#      a copy of the Edge Function tree that differs ONLY in run-scheduled-dispatch/index.ts carries
#      the deployed v58 file (expected/run-scheduled-dispatch-v58-sources.txt)
#   3. scheduled suite against v58 (expects 60 s first offers) and against the patch (20 s): the
#      same suite tells the two apart, and nothing else differs
#   4. dispatch-timeout cron suite (ASAP and database behaviour) and every existing security suite
# Synthetic data only; no production access; no Stripe / PayMe / push calls leave the lab.
export REGLI_SECURITY_LAB_BASELINE=baseline-c0
source "$(dirname "$0")/lib.sh"
cd "$REPO_ROOT"
[[ "${REGLI_SECURITY_LAB_KEEP:-}" == "1" ]] || trap '"$LAB_ROOT/scripts/teardown-lab.sh"' EXIT
V58_COMMIT=fcc782117703337f0f4b1b6b4c286da071209fdd   # main when v58 was verified identical to production
FN=run-scheduled-dispatch
SRC="$LAB_ROOT/scripts/function-sources.sh"

# ---------------------------------------------------------------- 2. sources (before touching the lab)
[[ -z "$(git status --porcelain -- supabase/functions)" ]] || die "uncommitted Edge Function changes"
"$SRC" "$FN" --ref HEAD --check "$LAB_ROOT/expected/$FN-release-sources.txt" || die "release sources differ"
"$SRC" "$FN" --ref "$V58_COMMIT" --check "$LAB_ROOT/expected/$FN-v58-sources.txt" || die "v58 sources differ"
log "sources: release = v58 + one line in $FN/index.ts (DISPATCH_TIMEOUT_SECONDS 60 -> 20)"

# ---------------------------------------------------------------- 1. production database state
"$LAB_ROOT/scripts/teardown-lab.sh"
"$LAB_ROOT/scripts/setup-lab.sh"
V58="$(mktemp -d "$WORK/v58-functions.XXXXXX")"
cp -R "$REPO_ROOT/supabase/functions/." "$V58/"
git show "$V58_COMMIT:supabase/functions/$FN/index.ts" >"$V58/$FN/index.ts"
[[ "$(diff -rq "$REPO_ROOT/supabase/functions" "$V58")" == "Files $REPO_ROOT/supabase/functions/$FN/index.ts and $V58/$FN/index.ts differ" ]] \
  || die "v58 tree differs in more than $FN/index.ts"
[[ "$(git diff "$V58_COMMIT" HEAD --stat -- supabase/functions | tail -1)" == *"1 file changed, 1 insertion(+), 1 deletion(-)"* ]] \
  || die "the release changes more than one line of supabase/functions"
"$LAB_ROOT/scripts/apply-migration.sh" 2026120701_security_hotfix_a_privileges.sql --stage-only
identity_prelude | lab_psql >/dev/null
lab_cli migration repair 2026120701 --status applied --local >&2
for m in 2026120901_security_c0_dispatch_authorization.sql 2026121301_security_c1a_anonymous_booking_access.sql \
         2026121501_security_c1b_authenticated_booking_access.sql 2026121701_dispatch_lock_ordering.sql; do
  "$LAB_ROOT/scripts/apply-migration.sh" "$m"
done
echo "select setval('cron.jobid_seq', 32, true);" | LAB_PSQL_USER=supabase_admin lab_write >/dev/null
echo "select cron.schedule('advance-dispatch', '* * * * *', \$cmd\$
  select * from public.process_expired_dispatch_attempts(100, 20);
  \$cmd\$);" | lab_write >/dev/null
"$LAB_ROOT/scripts/apply-migration.sh" 2026121702_dispatch_expiry_cron_5s.sql
job="$(echo "select jobid || '|' || schedule || '|' || md5(command) || '|' || username || '|' || active from cron.job where jobname = 'advance-dispatch';" | lab_psql)"
[[ "$job" == "33|5 seconds|73037ef453edc5996abaf99c5f41751a|postgres|true" ]] || die "lab cron job is not production's job 33: $job"
echo "notify pgrst, 'reload schema';" | lab_psql >/dev/null
sleep 12   # let pg_cron run the job a few times
log "lab in the production database state (105 migrations' security state; cron 33 every 5 seconds)"
deadlocks0="$(echo "select deadlocks from pg_stat_database where datname = 'postgres';" | lab_psql)"

# ---------------------------------------------------------------- 3. scheduled suite: v58, then the patch
sched_suite() { # <20|60> [env...]
  local w="$1"; shift
  env REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=after REGLI_SECURITY_LAB_SCHED="$w" "$@" \
    node --test --test-concurrency=1 --experimental-strip-types "$LAB_ROOT/tests/scheduled-dispatch-timeout.lab.ts" 2>&1 | tee "$WORK/logs/sched-$w.log"
  return "${PIPESTATUS[0]}"
}
sched_suite 60 EDGE_HARNESS_FUNCTIONS_DIR="$V58" || die "scheduled suite against v58 failed"
sched_suite 20 || die "scheduled suite against the patch failed"

# ---------------------------------------------------------------- 4. ASAP / database and existing suites
env REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=after REGLI_SECURITY_LAB_DTR=cron \
  node --test --test-concurrency=1 --experimental-strip-types \
    "$LAB_ROOT/tests/dispatch-timeout.lab.ts" "$LAB_ROOT/tests/safety-guards.lab.ts" 2>&1 | tee "$WORK/logs/sched-dtr-cron.log"
[[ "${PIPESTATUS[0]}" == 0 ]] || die "dispatch-timeout cron suite failed"
lab_psql -F ' | ' <"$LAB_ROOT/sql/dispatch-timeout-monitor.sql" | tee "$WORK/sched-monitor.txt"
grep -q '^STUCK: .* | 0$' "$WORK/sched-monitor.txt" || die "monitor reports stuck expired offers"
[[ "$(echo "select count(*) from public.dispatch_events where event_type = 'dispatch_timeout_advance_failed';" | lab_psql)" == "0" ]] || die "advance failures"
[[ "$(echo "select deadlocks from pg_stat_database where datname = 'postgres';" | lab_psql)" == "$deadlocks0" ]] || die "deadlocks"
if ! REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=after REGLI_SECURITY_LAB_C0=after REGLI_SECURITY_LAB_C1=after REGLI_SECURITY_LAB_C1B=after \
     ALLOW_LAB_SABOTAGE=1 npm run --silent test:security-lab 2>&1 | tee "$WORK/logs/sched-regression.log"; then
  die "existing security suites failed"
fi
log "scheduled dispatch timeout: v58 60 s and patched 20 s reproduced; ASAP, database and security suites passed"
