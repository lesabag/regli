#!/usr/bin/env bash
# End-to-end Hotfix C0 (database half) on disposable state built from the post-Hotfix-A
# production baseline (baseline-c0):
#   fresh lab -> Hotfix A suites (after) + C0 suites in the before state (bypasses
#   reproduced, migration sabotage) -> real migration runner -> exact fingerprint delta
#   -> Hotfix A suites + C0 suites in the after state.
# Containers are created only through the loopback proxy (see README). The lab is torn
# down on exit (also on failure) unless REGLI_SECURITY_LAB_KEEP=1.
export REGLI_SECURITY_LAB_BASELINE=baseline-c0
source "$(dirname "$0")/lib.sh"
cd "$REPO_ROOT"
MIGRATION=2026120901_security_c0_dispatch_authorization.sql
[[ "${REGLI_SECURITY_LAB_KEEP:-}" == "1" ]] || trap '"$LAB_ROOT/scripts/teardown-lab.sh"' EXIT

"$LAB_ROOT/scripts/teardown-lab.sh"
"$LAB_ROOT/scripts/setup-lab.sh"
# baseline-c0 already contains Hotfix A (production schema). Mirror production's migration
# history: stage the approved Hotfix A file and record it as applied without re-running it.
"$LAB_ROOT/scripts/apply-migration.sh" 2026120701_security_hotfix_a_privileges.sql --stage-only
identity_prelude | lab_psql >/dev/null
lab_cli migration repair 2026120701 --status applied --local >&2
# The C0 file is staged only when it is applied: the Hotfix A runner tests (L3) execute
# `migration up`, which would otherwise apply it during the before phase.

lab_psql -F ' | ' <"$LAB_ROOT/sql/fingerprint.sql" >"$WORK/c0-fingerprint-before.txt"

if ! REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=after REGLI_SECURITY_LAB_C0=before ALLOW_VULN_REPRO=1 ALLOW_LAB_SABOTAGE=1 \
     npm run --silent test:security-lab 2>&1 | tee "$WORK/logs/c0-before.log"; then
  die "C0 before-state suite failed"
fi

"$LAB_ROOT/scripts/apply-migration.sh" "$MIGRATION"

lab_psql -F ' | ' <"$LAB_ROOT/sql/fingerprint.sql" >"$WORK/c0-fingerprint-after.txt"
diff "$WORK/c0-fingerprint-before.txt" "$WORK/c0-fingerprint-after.txt" | grep '^[<>]' | sed 's/^</-/; s/^>/+/' >"$WORK/c0-fingerprint-delta.txt" || true
if [[ -f "$LAB_ROOT/expected/c0-fingerprint-delta.txt" ]]; then
  diff "$LAB_ROOT/expected/c0-fingerprint-delta.txt" "$WORK/c0-fingerprint-delta.txt" \
    || die "C0 fingerprint delta differs from the reviewed expected/c0-fingerprint-delta.txt"
  log "C0 fingerprint delta matches the reviewed delta"
else
  die "no reviewed expected/c0-fingerprint-delta.txt; review $WORK/c0-fingerprint-delta.txt first"
fi

if ! REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=after REGLI_SECURITY_LAB_C0=after \
     npm run --silent test:security-lab 2>&1 | tee "$WORK/logs/c0-after.log"; then
  die "C0 after-state suite failed"
fi
log "Hotfix C0 reproduced: before and after suites passed"
