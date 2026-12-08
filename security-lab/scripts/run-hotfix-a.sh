#!/usr/bin/env bash
# End-to-end reproduction of the Hotfix A security results on disposable state:
# fresh lab -> before-fix suites (vulnerabilities reproduced, atomicity sabotage)
# -> real migration runner -> after-fix suites. The lab is torn down on exit (also on
# failure) unless REGLI_SECURITY_LAB_KEEP=1, so an exposed stack never lingers.
source "$(dirname "$0")/lib.sh"
cd "$REPO_ROOT"
[[ "${REGLI_SECURITY_LAB_KEEP:-}" == "1" ]] || trap '"$LAB_ROOT/scripts/teardown-lab.sh"' EXIT

"$LAB_ROOT/scripts/teardown-lab.sh"
"$LAB_ROOT/scripts/setup-lab.sh"
"$LAB_ROOT/scripts/apply-migration.sh" 2026120701_security_hotfix_a_privileges.sql --stage-only

if ! REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=before ALLOW_VULN_REPRO=1 ALLOW_LAB_SABOTAGE=1 \
     npm run --silent test:security-lab 2>&1 | tee "$WORK/logs/before.log"; then
  die "before-fix suite failed"
fi

"$LAB_ROOT/scripts/apply-migration.sh" 2026120701_security_hotfix_a_privileges.sql

if ! REGLI_SECURITY_LAB=1 REGLI_SECURITY_LAB_MODE=after \
     npm run --silent test:security-lab 2>&1 | tee "$WORK/logs/after.log"; then
  die "after-fix suite failed"
fi
log "Hotfix A reproduced: before and after suites passed"
