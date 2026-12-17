#!/usr/bin/env bash
# Lab regression for the deploy-dtr-db.sh verification baselines (scripts/dtr-verify-lib.sh).
#   test-dtr-verification.sh <state 1|2>
# Runs in the lab (called by run-dispatch-timeout.sh) where the production cron job
# 'advance-dispatch' is seeded with the production job id 33 and the reviewed command.
# Uses the real C0 state probe (sql/c0-predeploy.sql) and the deploy script's own job query and
# comparison functions:
#   - the live state equals the reviewed baseline of <state> and NOT the other state's baseline;
#   - (state 2) every unexpected change of cron 33 (schedule, command, owner/user, active, job id)
#     or of the sweep function's permissions/owner fails closed, in both the C0 comparison and the
#     job identity check. Each sabotage runs inside one transaction that is rolled back.
# Only the 'cron 29' line is excluded (the lab has no production run-scheduled-dispatch job).
export REGLI_SECURITY_LAB_BASELINE=baseline-c0
source "$(dirname "$0")/lib.sh"
source "$LAB_ROOT/scripts/dtr-verify-lib.sh"

state="${1:?usage: test-dtr-verification.sh <state 1|2>}"
[[ "$state" == 1 || "$state" == 2 ]] || die "state must be 1 or 2"
other=$((3 - state))
T="$(mktemp -d "$WORK/dtr-verify.XXXXXX")"

[[ "$(echo "select jobid from cron.job where jobname = 'advance-dispatch';" | lab_psql)" == "33" ]] \
  || die "lab advance-dispatch is not job 33 (production id)"

# The probe must see exactly what production's read-only checks see: role postgres with its own
# search_path (pg_get_viewdef qualifies names by search_path). Sabotage needs supabase_admin.
PG_SEARCH_PATH="$(echo "show search_path;" | lab_psql)"
[[ -n "$PG_SEARCH_PATH" ]] || die "cannot read the postgres search_path"

# probe <name> [sabotage sql]: C0 state + job identity, as seen inside the (rolled back) sabotage.
probe() {
  {
    echo "begin;"
    [[ -n "${2:-}" ]] && echo "$2"
    echo "set local role postgres;"
    echo "set local search_path to $PG_SEARCH_PATH;"
    cat "$LAB_ROOT/sql/c0-predeploy.sql"
    dtr_job_sql
    echo "rollback;"
  } | LAB_PSQL_USER=supabase_admin lab_write -q -F ' | ' >"$T/$1.out" 2>"$T/$1.err" || die "$1: probe failed: $(head -1 "$T/$1.err")"
  grep -v '^job | ' "$T/$1.out" >"$T/$1.c0"
  sed -n 's/^job | //p' "$T/$1.out" >"$T/$1.job"
}
pass() { log "$1 ok ($2)"; }

# ---------------------------------------------------------------- the reviewed state
probe V00
dtr_check_c0 "$LAB_ROOT" "$state" "$T/V00.c0" --without-cron29 \
  || die "V01: live C0 state differs from $(basename "$(dtr_c0_expected "$LAB_ROOT" "$state")"): $(diff <(grep -v '^cron 29 | ' "$(dtr_c0_expected "$LAB_ROOT" "$state")") <(grep -v '^cron 29 | ' "$T/V00.c0"))"
pass V01 "C0 state = $(basename "$(dtr_c0_expected "$LAB_ROOT" "$state")")"
! dtr_check_c0 "$LAB_ROOT" "$other" "$T/V00.c0" --without-cron29 || die "V02: state $state also matches the state $other baseline"
[[ "$(diff <(grep -v '^cron 29 | ' "$(dtr_c0_expected "$LAB_ROOT" "$other")") <(grep -v '^cron 29 | ' "$T/V00.c0") | grep -c '^[<>]')" == 2 ]] \
  || die "V02: state $state vs state $other baseline differs in more than the cron 33 line"
pass V02 "differs from the state $other baseline in exactly the cron 33 line"
[[ "$(cat "$T/V00.job")" == "$(dtr_expected_job "$state")" ]] || die "V03: job identity '$(cat "$T/V00.job")' != '$(dtr_expected_job "$state")'"
pass V03 "job identity $(dtr_expected_job "$state" | cut -d'|' -f1,2,4-)"
[[ "$state" == 1 ]] && { log "dtr verification baselines: state 1 passed"; exit 0; }

# ---------------------------------------------------------------- fail closed (state 2)
sabotage() { # <id> <what> <sql> <c0|job|both>
  probe "$1" "$3"
  local c0=0 job=0
  dtr_check_c0 "$LAB_ROOT" 2 "$T/$1.c0" --without-cron29 || c0=1
  [[ "$(cat "$T/$1.job")" == "$(dtr_expected_job 2)" ]] || job=1
  case "$4" in
    both) [[ $c0 == 1 && $job == 1 ]] || die "$1 ($2): not detected (c0=$c0 job=$job)" ;;
    c0)   [[ $c0 == 1 ]] || die "$1 ($2): C0 check did not fail" ;;
  esac
  pass "$1" "$2 rejected (C0 check $([[ $c0 == 1 ]] && echo fails || echo passes), job check $([[ $job == 1 ]] && echo fails || echo passes))"
}
job="(select jobid from cron.job where jobname = 'advance-dispatch')"
sabotage X10 "schedule */2" "do \$\$ begin perform cron.alter_job($job, schedule := '*/2 * * * *'); end \$\$;" both
sabotage X11 "schedule back to every minute" "do \$\$ begin perform cron.alter_job($job, schedule := '* * * * *'); end \$\$;" both
sabotage X12 "command changed" "do \$\$ begin perform cron.alter_job($job, command := 'select * from public.process_expired_dispatch_attempts(500, 20);'); end \$\$;" both
sabotage X13 "run as another user" "do \$\$ begin perform cron.alter_job($job, username := 'supabase_admin'); end \$\$;" both
sabotage X14 "job inactive" "do \$\$ begin perform cron.alter_job($job, active := false); end \$\$;" both
sabotage X15 "job id changed (rescheduled)" "do \$\$ begin perform cron.unschedule(33::bigint); perform cron.schedule('advance-dispatch', '5 seconds', 'select * from public.process_expired_dispatch_attempts(100, 20);'); end \$\$;" both
sabotage X16 "sweep granted to authenticated" "grant execute on function public.process_expired_dispatch_attempts(integer, integer) to authenticated;" c0
sabotage X17 "sweep owner changed" "alter function public.process_expired_dispatch_attempts(integer, integer) owner to supabase_admin;" c0
sabotage X18 "accept granted to anon" "grant execute on function public.accept_dispatch_attempt(uuid, uuid, uuid) to anon;" c0

probe V99
diff -q "$T/V00.out" "$T/V99.out" >/dev/null || die "sabotage left changes behind"
log "dtr verification baselines: state 2 passed, every sabotage fails closed and rolled back"
