# Sourceable: reviewed expectations for dispatch timeout reliability deployment states.
# Used by deploy-dtr-db.sh (production, read-only checks) and by the lab regression
# (scripts/test-dtr-verification.sh) so both compare against exactly the same baselines.
#
# States: 0 = before step 1 (post-C1b)   1 = after 2026121701   2 = after 2026121702
#   C0 state: 0 expected/c0-postdeploy.txt (cron 33 every minute, old dispatch bodies)
#             1 expected/c0-postdeploy-after-dtr.txt (new bodies, cron 33 every minute)
#             2 expected/c0-postdeploy-after-dtr-step2.txt (new bodies, cron 33 every 5 seconds;
#               differs from state 1 only in the cron 33 schedule)
#   cron job 33 (production id), "jobid|schedule|command md5|user|database|active":
#             0, 1: 33|* * * * *|73037ef4...|postgres|postgres|true
#             2:    33|5 seconds|73037ef4...|postgres|postgres|true

DTR_CRON_CMD_MD5="73037ef453edc5996abaf99c5f41751a"

# dtr_c0_expected <lab-root> <state>: path of the reviewed C0 state file.
dtr_c0_expected() {
  case "$2" in
    0) echo "$1/expected/c0-postdeploy.txt" ;;
    1) echo "$1/expected/c0-postdeploy-after-dtr.txt" ;;
    2) echo "$1/expected/c0-postdeploy-after-dtr-step2.txt" ;;
    *) echo "dtr_c0_expected: unknown state '$2'" >&2; return 1 ;;
  esac
}

# dtr_expected_job <state>: the reviewed identity line of cron job 33.
dtr_expected_job() {
  case "$1" in
    0|1) echo "33|* * * * *|$DTR_CRON_CMD_MD5|postgres|postgres|true" ;;
    2) echo "33|5 seconds|$DTR_CRON_CMD_MD5|postgres|postgres|true" ;;
    *) echo "dtr_expected_job: unknown state '$1'" >&2; return 1 ;;
  esac
}

# dtr_job_sql: read-only query for the advance-dispatch identity line (never the command text).
dtr_job_sql() {
  cat <<'SQL'
select 'job' as k, string_agg(jobid || '|' || schedule || '|' || md5(command) || '|' || username || '|' || database || '|' || active, ';') as v
from cron.job where jobname = 'advance-dispatch';
SQL
}

# dtr_check_c0 <lab-root> <state> <live-c0-file> [--without-cron29]: 0 if the live C0 state equals
# the reviewed file for that state. --without-cron29 drops the 'cron 29' line on both sides (the
# lab has no production run-scheduled-dispatch job; production checks never pass it).
dtr_check_c0() {
  local exp
  exp="$(dtr_c0_expected "$1" "$2")" || return 1
  [[ -f "$exp" && -f "$3" ]] || return 1
  if [[ "${4:-}" == "--without-cron29" ]]; then
    diff -q <(grep -v '^cron 29 | ' "$exp") <(grep -v '^cron 29 | ' "$3") >/dev/null
  else
    diff -q "$exp" "$3" >/dev/null
  fi
}

# ------------------------------------------------------------------ Edge Function baselines
# Reviewed production Edge Function manifests ("slug vN verify_jwt=x ezbr_sha256", 28 lines):
#   c1b            expected/c1b-functions-predeploy.txt      (historical: run-scheduled-dispatch v58)
#   scheduled-v59  expected/functions-after-scheduled-v59.txt (run-scheduled-dispatch v59, 2026-12-20;
#                  every other line identical to c1b)
# and the reviewed bundle (relative-import closure, scripts/function-sources.sh) of the one function
# that changed between them.

# dtr_functions_expected <lab-root> <baseline>: path of the reviewed manifest.
dtr_functions_expected() {
  case "$2" in
    c1b) echo "$1/expected/c1b-functions-predeploy.txt" ;;
    scheduled-v59) echo "$1/expected/functions-after-scheduled-v59.txt" ;;
    *) echo "dtr_functions_expected: unknown baseline '$2'" >&2; return 1 ;;
  esac
}

# dtr_check_functions <lab-root> <baseline> <live-manifest>: 0 only on an exact match (versions,
# verify_jwt and bundle hashes of all 28 functions; no missing or extra function).
dtr_check_functions() {
  local exp
  exp="$(dtr_functions_expected "$1" "$2")" || return 1
  [[ -f "$exp" && -s "$3" ]] || return 1
  diff -q "$exp" "$3" >/dev/null
}

# dtr_bundle_manifest <lab-root> <baseline>: reviewed run-scheduled-dispatch source manifest.
dtr_bundle_manifest() {
  case "$2" in
    c1b) echo "$1/expected/run-scheduled-dispatch-v58-sources.txt" ;;
    scheduled-v59) echo "$1/expected/run-scheduled-dispatch-release-sources.txt" ;;
    *) echo "dtr_bundle_manifest: unknown baseline '$2'" >&2; return 1 ;;
  esac
}
