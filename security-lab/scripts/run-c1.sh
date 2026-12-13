#!/usr/bin/env bash
# End-to-end Hotfix C1a on disposable state built from the post-Hotfix-A production baseline
# (baseline-c0) with Hotfix A and C0 applied exactly as in production:
#   fresh lab -> C0 applied through the real runner -> C1a state == expected/c1a-predeploy.txt
#   -> all suites in the C1 before state (anonymous bypasses reproduced, C1a migration
#   sabotage + drift gates) -> real migration runner applies C1a -> exact fingerprint delta
#   (expected/c1a-fingerprint-delta.txt) + C1a state == expected/c1a-postdeploy.txt
#   (security_invoker is checked there; the fingerprint does not cover view options)
#   -> all suites in the C1 after state (including the Hotfix A and C0 suites).
# Containers are created only through the loopback proxy (see README). The lab is torn
# down on exit (also on failure) unless REGLI_SECURITY_LAB_KEEP=1.
export REGLI_SECURITY_LAB_BASELINE=baseline-c0
source "$(dirname "$0")/lib.sh"
cd "$REPO_ROOT"
C0_MIGRATION=2026120901_security_c0_dispatch_authorization.sql
MIGRATION=2026121301_security_c1a_anonymous_booking_access.sql
[[ "${REGLI_SECURITY_LAB_KEEP:-}" == "1" ]] || trap '"$LAB_ROOT/scripts/teardown-lab.sh"' EXIT

"$LAB_ROOT/scripts/teardown-lab.sh"
"$LAB_ROOT/scripts/setup-lab.sh"
# Mirror production's migration history: Hotfix A is in the baseline (recorded only),
# C0 is applied with the real runner. The C1a file is staged only when it is applied.
"$LAB_ROOT/scripts/apply-migration.sh" 2026120701_security_hotfix_a_privileges.sql --stage-only
identity_prelude | lab_psql >/dev/null
lab_cli migration repair 2026120701 --status applied --local >&2
"$LAB_ROOT/scripts/apply-migration.sh" "$C0_MIGRATION"

c1a_state() { lab_psql -At -F ' | ' <"$LAB_ROOT/sql/c1a-state.sql"; }

lab_psql -F ' | ' <"$LAB_ROOT/sql/fingerprint.sql" >"$WORK/c1a-fingerprint-before.txt"
c1a_state >"$WORK/c1a-state-before.txt"
diff "$LAB_ROOT/expected/c1a-predeploy.txt" "$WORK/c1a-state-before.txt" \
  || die "lab C1a state differs from expected/c1a-predeploy.txt (the reviewed production state)"
log "C1a before-state matches expected/c1a-predeploy.txt"

if ! REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=after REGLI_SECURITY_LAB_C0=after REGLI_SECURITY_LAB_C1=before \
     ALLOW_VULN_REPRO=1 ALLOW_LAB_SABOTAGE=1 \
     npm run --silent test:security-lab 2>&1 | tee "$WORK/logs/c1-before.log"; then
  die "C1 before-state suite failed"
fi

"$LAB_ROOT/scripts/apply-migration.sh" "$MIGRATION"

lab_psql -F ' | ' <"$LAB_ROOT/sql/fingerprint.sql" >"$WORK/c1a-fingerprint-after.txt"
diff "$WORK/c1a-fingerprint-before.txt" "$WORK/c1a-fingerprint-after.txt" | grep '^[<>]' | sed 's/^</-/; s/^>/+/' >"$WORK/c1a-fingerprint-delta.txt" || true
[[ -f "$LAB_ROOT/expected/c1a-fingerprint-delta.txt" ]] \
  || die "no reviewed expected/c1a-fingerprint-delta.txt; review $WORK/c1a-fingerprint-delta.txt first"
diff "$LAB_ROOT/expected/c1a-fingerprint-delta.txt" "$WORK/c1a-fingerprint-delta.txt" \
  || die "C1a fingerprint delta differs from the reviewed expected/c1a-fingerprint-delta.txt"
log "C1a fingerprint delta matches the reviewed delta"
c1a_state >"$WORK/c1a-state-after.txt"
[[ -f "$LAB_ROOT/expected/c1a-postdeploy.txt" ]] \
  || die "no reviewed expected/c1a-postdeploy.txt; review $WORK/c1a-state-after.txt first"
diff "$LAB_ROOT/expected/c1a-postdeploy.txt" "$WORK/c1a-state-after.txt" \
  || die "C1a after-state differs from expected/c1a-postdeploy.txt"
log "C1a after-state (incl. security_invoker) matches expected/c1a-postdeploy.txt"

if ! REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=after REGLI_SECURITY_LAB_C0=after REGLI_SECURITY_LAB_C1=after \
     ALLOW_LAB_SABOTAGE=1 \
     npm run --silent test:security-lab 2>&1 | tee "$WORK/logs/c1-after.log"; then
  die "C1 after-state suite failed"
fi
log "Hotfix C1a reproduced: before and after suites passed"
