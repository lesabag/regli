#!/usr/bin/env bash
# End-to-end Hotfix C1b on disposable state built from the post-Hotfix-A production baseline
# (baseline-c0) with Hotfix A, C0 and C1a applied exactly as in production:
#   fresh lab -> C0 + C1a applied through the real runner -> C1b state ==
#   expected/c1b-predeploy.txt (captured read-only from production) -> all suites in the C1b
#   before state (authenticated cross-tenant access reproduced, C1b migration sabotage + drift
#   gates) -> real migration runner applies C1b -> exact fingerprint delta
#   (expected/c1b-fingerprint-delta.txt) + C1b state == expected/c1b-postdeploy.txt
#   -> all suites in the C1b after state (including the Hotfix A, C0 and C1a suites).
# The ownership suite (c1b-ownership.lab.ts) runs in both phases; guard sabotage X14-X23 in the before phase.
# Containers are created only through the loopback proxy (see README). The lab is torn
# down on exit (also on failure) unless REGLI_SECURITY_LAB_KEEP=1.
export REGLI_SECURITY_LAB_BASELINE=baseline-c0
source "$(dirname "$0")/lib.sh"
cd "$REPO_ROOT"
C0_MIGRATION=2026120901_security_c0_dispatch_authorization.sql
C1A_MIGRATION=2026121301_security_c1a_anonymous_booking_access.sql
MIGRATION=2026121501_security_c1b_authenticated_booking_access.sql
[[ "${REGLI_SECURITY_LAB_KEEP:-}" == "1" ]] || trap '"$LAB_ROOT/scripts/teardown-lab.sh"' EXIT

"$LAB_ROOT/scripts/teardown-lab.sh"
"$LAB_ROOT/scripts/setup-lab.sh"
"$LAB_ROOT/scripts/apply-migration.sh" 2026120701_security_hotfix_a_privileges.sql --stage-only
identity_prelude | lab_psql >/dev/null
lab_cli migration repair 2026120701 --status applied --local >&2
"$LAB_ROOT/scripts/apply-migration.sh" "$C0_MIGRATION"
"$LAB_ROOT/scripts/apply-migration.sh" "$C1A_MIGRATION"

c1a_state() { lab_psql -At -F ' | ' <"$LAB_ROOT/sql/c1a-state.sql"; }
c1b_state() { lab_psql -At -F ' | ' <"$LAB_ROOT/sql/c1b-state.sql"; }

c1a_state >"$WORK/c1a-state.txt"
diff "$LAB_ROOT/expected/c1a-postdeploy.txt" "$WORK/c1a-state.txt" \
  || die "lab C1a state differs from expected/c1a-postdeploy.txt (production after C1a)"
lab_psql -F ' | ' <"$LAB_ROOT/sql/fingerprint.sql" >"$WORK/c1b-fingerprint-before.txt"
c1b_state >"$WORK/c1b-state-before.txt"
diff "$LAB_ROOT/expected/c1b-predeploy.txt" "$WORK/c1b-state-before.txt" \
  || die "lab C1b state differs from expected/c1b-predeploy.txt (the reviewed production state)"
log "C1b before-state matches expected/c1b-predeploy.txt"

if ! REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=after REGLI_SECURITY_LAB_C0=after REGLI_SECURITY_LAB_C1=after REGLI_SECURITY_LAB_C1B=before \
     ALLOW_VULN_REPRO=1 ALLOW_LAB_SABOTAGE=1 \
     npm run --silent test:security-lab 2>&1 | tee "$WORK/logs/c1b-before.log"; then
  die "C1b before-state suite failed"
fi

"$LAB_ROOT/scripts/apply-migration.sh" "$MIGRATION"

lab_psql -F ' | ' <"$LAB_ROOT/sql/fingerprint.sql" >"$WORK/c1b-fingerprint-after.txt"
diff "$WORK/c1b-fingerprint-before.txt" "$WORK/c1b-fingerprint-after.txt" | grep '^[<>]' | sed 's/^</-/; s/^>/+/' >"$WORK/c1b-fingerprint-delta.txt" || true
diff "$LAB_ROOT/expected/c1b-fingerprint-delta.txt" "$WORK/c1b-fingerprint-delta.txt" \
  || die "C1b fingerprint delta differs from the reviewed expected/c1b-fingerprint-delta.txt"
log "C1b fingerprint delta matches the reviewed delta"
c1b_state >"$WORK/c1b-state-after.txt"
diff "$LAB_ROOT/expected/c1b-postdeploy.txt" "$WORK/c1b-state-after.txt" \
  || die "C1b after-state differs from expected/c1b-postdeploy.txt"
log "C1b after-state matches expected/c1b-postdeploy.txt"
c1a_state >"$WORK/c1a-state-after-c1b.txt"
diff "$LAB_ROOT/expected/c1a-postdeploy-after-c1b.txt" "$WORK/c1a-state-after-c1b.txt" \
  || die "C1a state after C1b differs from expected/c1a-postdeploy-after-c1b.txt"
log "C1a state after C1b matches expected/c1a-postdeploy-after-c1b.txt (anonymous containment intact)"

if ! REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=after REGLI_SECURITY_LAB_C0=after REGLI_SECURITY_LAB_C1=after REGLI_SECURITY_LAB_C1B=after \
     ALLOW_LAB_SABOTAGE=1 \
     npm run --silent test:security-lab 2>&1 | tee "$WORK/logs/c1b-after.log"; then
  die "C1b after-state suite failed"
fi
log "Hotfix C1b reproduced: before and after suites passed"
