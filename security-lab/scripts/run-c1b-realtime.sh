#!/usr/bin/env bash
# Hotfix C1b Realtime compatibility on disposable state (post-Hotfix-A baseline, C0 + C1a
# applied as in production), with the Realtime service enabled through the reviewed
# lab/config.realtime.toml (REGLI_SECURITY_LAB_REALTIME=1):
#   fresh lab -> C0 + C1a -> C1b state == expected/c1b-predeploy.txt -> Realtime suite (before)
#   -> real migration runner applies C1b -> C1b state == expected/c1b-postdeploy.txt
#   -> Realtime suite (after) + safety guards.
# Containers are created only through the loopback proxy. Torn down on exit unless
# REGLI_SECURITY_LAB_KEEP=1.
export REGLI_SECURITY_LAB_BASELINE=baseline-c0
export REGLI_SECURITY_LAB_REALTIME=1
source "$(dirname "$0")/lib.sh"
cd "$REPO_ROOT"
[[ "${REGLI_SECURITY_LAB_KEEP:-}" == "1" ]] || trap '"$LAB_ROOT/scripts/teardown-lab.sh"' EXIT

"$LAB_ROOT/scripts/teardown-lab.sh"
"$LAB_ROOT/scripts/setup-lab.sh"
"$LAB_ROOT/scripts/apply-migration.sh" 2026120701_security_hotfix_a_privileges.sql --stage-only
identity_prelude | lab_psql >/dev/null
lab_cli migration repair 2026120701 --status applied --local >&2
"$LAB_ROOT/scripts/apply-migration.sh" 2026120901_security_c0_dispatch_authorization.sql
"$LAB_ROOT/scripts/apply-migration.sh" 2026121301_security_c1a_anonymous_booking_access.sql

c1b_state() { lab_psql -At -F ' | ' <"$LAB_ROOT/sql/c1b-state.sql"; }
c1b_state >"$WORK/c1b-state-before.txt"
diff "$LAB_ROOT/expected/c1b-predeploy.txt" "$WORK/c1b-state-before.txt" || die "C1b before-state differs from expected/c1b-predeploy.txt"

suite() {
  REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=after REGLI_SECURITY_LAB_C0=after REGLI_SECURITY_LAB_C1=after REGLI_SECURITY_LAB_C1B="$1" "${@:2}" \
    node --test --test-concurrency=1 --experimental-strip-types \
      "$LAB_ROOT/tests/c1b-realtime.lab.ts" "$LAB_ROOT/tests/safety-guards.lab.ts" 2>&1 | tee "$WORK/logs/c1b-realtime-$1.log"
  return "${PIPESTATUS[0]}"
}
suite before env ALLOW_VULN_REPRO=1 || die "C1b Realtime before-state suite failed"

"$LAB_ROOT/scripts/apply-migration.sh" 2026121501_security_c1b_authenticated_booking_access.sql
c1b_state >"$WORK/c1b-state-after.txt"
diff "$LAB_ROOT/expected/c1b-postdeploy.txt" "$WORK/c1b-state-after.txt" || die "C1b after-state differs from expected/c1b-postdeploy.txt"

suite after env || die "C1b Realtime after-state suite failed"
log "Hotfix C1b Realtime: before and after suites passed"
