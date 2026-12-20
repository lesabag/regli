#!/usr/bin/env bash
# Fail-closed, staged deployment gate for dispatch timeout reliability (database only).
#
#   deploy-dtr-db.sh --project-ref <ref> --commit <full-sha> --step 1             gates only (dry run)
#   deploy-dtr-db.sh --project-ref <ref> --commit <full-sha> --step 1 --execute   gates, push 2026121701 ONLY, post checks
#   deploy-dtr-db.sh --project-ref <ref> --commit <full-sha> --step 2 [--execute] same for 2026121702 (cron every 5 s)
#   deploy-dtr-db.sh --project-ref <ref> --commit <full-sha> --step N --verify    read-only post checks only
#     (--verify may run from a reviewed commit that is not on main yet, e.g. a verification fix,
#      provided its supabase/migrations is byte-identical to origin/main; --execute and the dry run
#      always require HEAD = local main = origin/main = the approved commit)
#   ... --verify --functions-baseline scheduled-v59
#     compare the Edge Functions with expected/functions-after-scheduled-v59.txt (run-scheduled-dispatch
#     v59, deployed 2026-12-20) instead of the historical expected/c1b-functions-predeploy.txt (default
#     'c1b'), and require the downloaded run-scheduled-dispatch bundle to equal the reviewed release
#     manifest. Only with --verify; every database check is unchanged.
#
# Step 1 and step 2 are separate deployments with separate explicit approvals. Both migrations are
# on main, and a standard `supabase db push` would apply BOTH: step 1 therefore pushes from a
# private staged workdir that contains every repository migration except 2026121702, and the
# gates prove (dry runs) that the standard push would list both while the staged push lists
# exactly 2026121701. Step 2 refuses to run unless step 1 is applied and verified.
#
# No automatic retry: before the push a marker is written (~/.regli-deploy, 0700). If a marker for
# the step exists, --execute refuses: an earlier attempt may have an ambiguous result. Resolve it
# with --verify (read-only) and manual review; never re-run the push blindly.
# No Edge Function is deployed, no Stripe / PayMe / credential / data change is made. Evidence (no
# secrets, no customer data, no cron command text) goes to a private temp dir. Requires the local,
# never-committed post-Hotfix-A baseline (security-lab/baseline-c0/).
# Recovery is forward-fix only: never restore the old dispatch function bodies (they deadlock and
# accept expired / other providers' attempts); the cron schedule alone may be set back to
# '* * * * *' with cron.alter_job if pg_cron load requires it.
set -euo pipefail
umask 077

EXPECTED_REF="proexrcjtijepaiupvqp"
M1="2026121701_dispatch_lock_ordering.sql"
M2="2026121702_dispatch_expiry_cron_5s.sql"
SHA1="c488ac536320b4845a7cf3d7ae79f9d3503bd5857efac55c15ff38b7e59a62ea"
SHA2="2c63ca313e47ee7176629588fecab6a9813026d682718f9cebb3c7918507b959"
# Remote migration history after C1b (102 before C1b + 2026121501). A mismatch stops the gate.
MATCHED_BEFORE_STEP1=103
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
LAB="$REPO/security-lab"
BASE="$LAB/baseline-c0"
MARKERS="$HOME/.regli-deploy"
source "$LAB/scripts/stage-migrations.sh"
source "$LAB/scripts/dtr-verify-lib.sh"

REF="" COMMIT="" STEP="" EXECUTE=0 VERIFY=0 FN_BASELINE=c1b FN_BASELINE_SET=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --project-ref) REF="${2:-}"; shift 2 ;;
    --commit) COMMIT="${2:-}"; shift 2 ;;
    --step) STEP="${2:-}"; shift 2 ;;
    --execute) EXECUTE=1; shift ;;
    --verify) VERIFY=1; shift ;;
    --functions-baseline) [[ $# -ge 2 ]] || { echo "--functions-baseline needs a value" >&2; exit 64; }; FN_BASELINE="$2"; FN_BASELINE_SET=1; shift 2 ;;
    *) echo "usage: deploy-dtr-db.sh --project-ref <ref> --commit <full-sha> --step 1|2 [--execute|--verify [--functions-baseline c1b|scheduled-v59]]" >&2; exit 64 ;;
  esac
done
[[ "$STEP" == 1 || "$STEP" == 2 ]] || { echo "--step must be 1 or 2" >&2; exit 64; }
[[ $EXECUTE == 1 && $VERIFY == 1 ]] && { echo "--execute and --verify are exclusive" >&2; exit 64; }
[[ $FN_BASELINE_SET == 1 && $VERIFY != 1 ]] && { echo "--functions-baseline only with --verify" >&2; exit 64; }
[[ "$FN_BASELINE" == c1b || "$FN_BASELINE" == scheduled-v59 ]] || { echo "--functions-baseline must be c1b or scheduled-v59" >&2; exit 64; }
OUT="$(mktemp -d /tmp/regli-dtr-deploy.XXXXXX)"
MODE=$([[ $EXECUTE == 1 ]] && echo EXECUTE || { [[ $VERIFY == 1 ]] && echo VERIFY || echo DRY-RUN; })
if [[ $STEP == 1 ]]; then TARGET="$M1"; VERSION=2026121701; else TARGET="$M2"; VERSION=2026121702; fi
MARKER="$MARKERS/dtr-step$STEP.attempted"

fail() { echo "DTR STEP $STEP GATE FAILED: $*" >&2; echo "nothing was pushed (evidence: $OUT)" >&2; exit 1; }
ok()   { echo "  ok  $*"; }
q()    { REGLI_EXPECTED_PROJECT_REF="$EXPECTED_REF" "$LAB/scripts/remote-readonly-query.sh" "$1" 2>/dev/null; }
apply_delta() { # <base> <delta> -> sorted expected
  { comm -23 <(sort "$1") <(grep '^- ' "$2" | cut -c3- | sort); grep '^+ ' "$2" | cut -c3-; } | sort
}
health() {
  q "$LAB/sql/c1a-health.sql" >"$OUT/$1" || return 1
  diff <(grep '^gate:' "$OUT/$1") "$LAB/expected/c1a-health-ok.txt" >"$OUT/$1.diff"
}
fn_manifest() {
  supabase functions list -o json 2>/dev/null | python3 -I -c '
import json, sys
for f in sorted(json.load(sys.stdin), key=lambda f: f["slug"]):
    print("%s v%s verify_jwt=%s %s" % (f["slug"], f["version"], str(f.get("verify_jwt")).lower(), f.get("ezbr_sha256", "-")))'
}
history() { # <json> <expected matched> <expected local-only, space separated, sorted>
  python3 -I - "$1" "$2" "$3" <<'PY'
import json, sys
pairs = [(x["local"], x["remote"]) for x in json.load(open(sys.argv[1]))["migrations"]]
L = {a for a, _ in pairs if a}; R = {b for _, b in pairs if b}
want_local_only = set(sys.argv[3].split())
print(f"  local={len(L)} remote={len(R)} matched={len(L & R)} local_only={sorted(L - R)} remote_only={sorted(R - L)}")
sys.exit(0 if (L - R) == want_local_only and not (R - L) and len(L & R) == int(sys.argv[2]) else 1)
PY
}
expected_fingerprint() { # <step-state 0|1> -> expected live fingerprint (sorted) on stdout
  apply_delta "$BASE/remote-fingerprint.txt" "$LAB/expected/c0-fingerprint-delta.txt" >"$OUT/fp-c0.txt"
  apply_delta "$OUT/fp-c0.txt" "$LAB/expected/c1a-fingerprint-delta.txt" >"$OUT/fp-c1a.txt"
  apply_delta "$OUT/fp-c1a.txt" "$LAB/expected/c1b-fingerprint-delta.txt" >"$OUT/fp-c1b.txt"
  # state 2 = state 1: 2026121702 changes no fingerprint line (expected/dispatch-timeout-fingerprint-delta-2.txt is empty)
  [[ ! -s "$LAB/expected/dispatch-timeout-fingerprint-delta-2.txt" ]] || return 1
  if [[ "$1" == 0 ]]; then cat "$OUT/fp-c1b.txt"; else apply_delta "$OUT/fp-c1b.txt" "$LAB/expected/dispatch-timeout-fingerprint-delta-1.txt"; fi
}
security_state() { # <state 0|1|2> (dtr-verify-lib.sh): C1b / C1a / C0 / Hotfix A against the reviewed files
  local s="$1"
  q "$LAB/sql/fingerprint.sql" >"$OUT/fp-live-$s.txt" || return 1
  [[ -s "$OUT/fp-live-$s.txt" ]] || return 1
  expected_fingerprint "$s" >"$OUT/fp-expected-$s.txt"
  diff <(sort "$OUT/fp-live-$s.txt") "$OUT/fp-expected-$s.txt" >"$OUT/fp-$s.diff" || { echo "fingerprint (see $OUT/fp-$s.diff)"; return 1; }
  q "$LAB/sql/c1b-state.sql" >"$OUT/c1b-$s.txt" || return 1
  diff "$LAB/expected/c1b-postdeploy.txt" "$OUT/c1b-$s.txt" >"$OUT/c1b-$s.diff" || true
  if [[ "$s" == 0 ]]; then
    [[ ! -s "$OUT/c1b-$s.diff" ]] || { echo "C1b state differs from expected/c1b-postdeploy.txt"; return 1; }
  else
    diff -q "$LAB/expected/dispatch-timeout-c1b-state-delta.txt" "$OUT/c1b-$s.diff" >/dev/null || { echo "C1b state delta differs from the reviewed delta"; return 1; }
  fi
  q "$LAB/sql/c1a-state.sql" >"$OUT/c1a-$s.txt" || return 1
  diff -q "$LAB/expected/c1a-postdeploy-after-c1b.txt" "$OUT/c1a-$s.txt" >/dev/null || { echo "C1a state differs"; return 1; }
  q "$LAB/sql/c0-predeploy.sql" >"$OUT/c0-$s.txt" || return 1
  dtr_check_c0 "$LAB" "$s" "$OUT/c0-$s.txt" || { echo "C0 state differs from $(basename "$(dtr_c0_expected "$LAB" "$s")")"; return 1; }
  q "$LAB/sql/guard-invariants.sql" >"$OUT/inv-$s.txt" || return 1
  ! grep -q '^violation:' "$OUT/inv-$s.txt" || { echo "Hotfix A invariant violations"; return 1; }
  grep -qx 'info:api_role_privileged_membership | none' "$OUT/inv-$s.txt" || { echo "API role has privileged membership"; return 1; }
}
cron_job() { # one line: jobid|schedule|command md5|user|db|active  (never the command text)
  dtr_job_sql >"$OUT/cron.sql"
  q "$OUT/cron.sql" | sed -n 's/^job | //p'
}

echo "Dispatch timeout reliability, database step $STEP ($TARGET), $MODE. Evidence: $OUT"
cd "$REPO"

echo "== 1. explicit target and approved commit"
[[ "$REF" == "$EXPECTED_REF" ]] || fail "--project-ref must be exactly $EXPECTED_REF"
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || fail "--commit must be a full 40-character commit SHA"
[[ "$(git rev-parse HEAD)" == "$COMMIT" ]] || fail "HEAD $(git rev-parse HEAD) is not the approved $COMMIT"
[[ "$(cat supabase/.temp/project-ref 2>/dev/null)" == "$EXPECTED_REF" ]] || fail "linked project is not $EXPECTED_REF"
ok "project $EXPECTED_REF, HEAD = approved $COMMIT"

echo "== 2. clean release worktree; HEAD = local main = origin/main = approved commit"
[[ -z "$(git status --porcelain --untracked-files=all)" ]] || fail "worktree not completely clean"
git fetch --quiet origin +refs/heads/main:refs/remotes/origin/main || fail "git fetch origin main failed"
if [[ $VERIFY == 1 && "$(git rev-parse --verify --quiet refs/remotes/origin/main)" != "$COMMIT" ]]; then
  # Read-only verification from a reviewed commit not (yet) on main: the deployed artifacts
  # (supabase/migrations) must be byte-identical to origin/main, which must contain both steps.
  origin_main="$(git rev-parse --verify --quiet refs/remotes/origin/main)" || fail "no origin/main"
  [[ "$(git ls-remote origin refs/heads/main | cut -f1)" == "$origin_main" ]] || fail "origin main (ls-remote) differs from fetched origin/main"
  [[ -z "$(git diff --name-only "$origin_main" "$COMMIT" -- supabase/migrations)" ]] || fail "supabase/migrations differs from origin/main"
  git cat-file -e "$origin_main:supabase/migrations/$M1" && git cat-file -e "$origin_main:supabase/migrations/$M2" || fail "origin/main lacks $M1/$M2"
  ok "VERIFY ONLY: clean; HEAD = $COMMIT (not on main); supabase/migrations identical to origin/main $origin_main"
else
  [[ "$(git rev-parse --verify --quiet refs/heads/main)" == "$COMMIT" ]] || fail "local main is not the approved commit"
  [[ "$(git rev-parse --verify --quiet refs/remotes/origin/main)" == "$COMMIT" ]] || fail "fetched origin/main is not the approved commit"
  [[ "$(git ls-remote origin refs/heads/main | cut -f1)" == "$COMMIT" ]] || fail "origin main (ls-remote) is not the approved commit"
  ok "clean; HEAD, local main, origin/main = $COMMIT"
fi

echo "== 3. migration files, checksums, order, baseline"
[[ "$(shasum -a 256 "supabase/migrations/$M1" | cut -d' ' -f1)" == "$SHA1" ]] || fail "$M1 checksum mismatch"
[[ "$(shasum -a 256 "supabase/migrations/$M2" | cut -d' ' -f1)" == "$SHA2" ]] || fail "$M2 checksum mismatch"
grep -qx "$SHA1  $M1" "$LAB/expected/approved-migrations.sha256" || fail "$M1 not in the approved list"
grep -qx "$SHA2  $M2" "$LAB/expected/approved-migrations.sha256" || fail "$M2 not in the approved list"
[[ "$(ls supabase/migrations | sort | tail -2 | tr '\n' ' ')" == "$M1 $M2 " ]] || fail "$M1, $M2 are not the two newest local migrations"
[[ -f "$BASE/remote-fingerprint.txt" && -f "$BASE/SHA256SUMS" ]] || fail "baseline-c0 missing"
( cd "$BASE" && shasum -a 256 -c SHA256SUMS >/dev/null 2>&1 ) || fail "baseline-c0 checksums do not verify"
ok "$M1 $SHA1, $M2 $SHA2 (approved, newest two); baseline-c0 verified"

# Private staged workdir for step 1: the repository's supabase/ config, link state and every
# migration except M2. Step 2 uses the repository workdir (M2 is then the only pending one).
WORKDIR="$REPO"
if [[ $STEP == 1 ]]; then
  STAGE="$OUT/stage"
  mkdir -p "$STAGE/supabase/.temp"
  cp -p supabase/config.toml "$STAGE/supabase/config.toml"
  cp -pR supabase/.temp/. "$STAGE/supabase/.temp/"
  stage_migrations "$REPO/supabase/migrations" "$STAGE/supabase/migrations" "$M2" || fail "staging failed"
  [[ "$(ls "$STAGE/supabase/migrations" | sort | tail -1)" == "$M1" ]] || fail "staged newest migration is not $M1"
  [[ "$(cat "$STAGE/supabase/.temp/project-ref")" == "$EXPECTED_REF" ]] || fail "staged link is not $EXPECTED_REF"
  WORKDIR="$STAGE"
  ok "staged workdir $STAGE: all migrations except $M2"
fi

if [[ $VERIFY != 1 ]]; then
  echo "== 4. live security state equals the reviewed pre-state of step $STEP"
  pre_state=$((STEP - 1))
  r="$(security_state "$pre_state")" || fail "pre-state: $r"
  ok "fingerprint, C1b, C1a, C0, Hotfix A invariants as reviewed"

  echo "== 5. dispatch preconditions (functions, owner/ACL, pg_cron, cron job 33)"
  sql="$LAB/sql/dispatch-timeout-predeploy.sql"; [[ $STEP == 2 ]] && sql="$LAB/sql/dispatch-timeout-predeploy-step2.sql"
  q "$sql" >"$OUT/predeploy.txt" || fail "predeploy query failed"
  if grep -v -e '^pending attempts right now' "$OUT/predeploy.txt" | grep -v ' | OK' | grep -q .; then
    fail "precondition rows not OK: $(grep -v -e '^pending attempts' "$OUT/predeploy.txt" | grep -v ' | OK' | tr '\n' ';')"
  fi
  grep -q 'jobid=33$' "$OUT/predeploy.txt" || fail "advance-dispatch is not job 33"
  ok "all precondition rows OK (job 33)"

  echo "== 6. migration history"
  supabase migration list --linked 2>/dev/null >"$OUT/list.json" || fail "migration list failed"
  if [[ $STEP == 1 ]]; then
    history "$OUT/list.json" "$MATCHED_BEFORE_STEP1" "2026121701 2026121702" || fail "history is not $MATCHED_BEFORE_STEP1 matched + 2026121701, 2026121702 pending"
  else
    history "$OUT/list.json" "$((MATCHED_BEFORE_STEP1 + 1))" "2026121702" || fail "history is not $((MATCHED_BEFORE_STEP1 + 1)) matched + 2026121702 pending"
  fi
  ok "history as expected for step $STEP"

  echo "== 7. push dry runs"
  supabase db push --linked --dry-run >"$OUT/dry-standard.txt" 2>&1 || fail "standard dry-run failed"
  standard="$(dry_run_migrations "$OUT/dry-standard.txt")" || fail "cannot parse standard dry-run"
  if [[ $STEP == 1 ]]; then
    [[ "$standard" == "$M1 $M2" ]] || fail "standard push would apply '$standard' (expected both: proves staging is required)"
    supabase --workdir "$STAGE" db push --linked --dry-run >"$OUT/dry-staged.txt" 2>&1 || fail "staged dry-run failed"
    staged="$(dry_run_migrations "$OUT/dry-staged.txt")" || fail "cannot parse staged dry-run"
    [[ "$staged" == "$M1" ]] || fail "staged push would apply '$staged', expected exactly $M1"
    ok "standard push would apply both; staged push applies exactly $M1"
  else
    [[ "$standard" == "$M2" ]] || fail "push would apply '$standard', expected exactly $M2"
    ok "push applies exactly $M2"
  fi

  echo "== 8. Edge Functions unchanged (none is deployed here)"
  fn_manifest >"$OUT/functions-pre.txt" || fail "functions list failed"
  diff -q "$LAB/expected/c1b-functions-predeploy.txt" "$OUT/functions-pre.txt" >/dev/null || fail "Edge Functions differ from expected/c1b-functions-predeploy.txt"
  ok "functions equal the pinned manifest"

  echo "== 9. fresh backup"
  supabase backups list 2>/dev/null >"$OUT/backups.json" || fail "backups list failed"
  python3 -I - "$OUT/backups.json" <<'PY' || fail "no COMPLETED backup in the last 26h"
import json, sys, datetime as dt
d = json.load(open(sys.argv[1])); b = [x for x in d["backups"] if x["status"] == "COMPLETED"]
latest = max(dt.datetime.fromisoformat(x["inserted_at"].replace("Z", "+00:00")) for x in b)
age = dt.datetime.now(dt.timezone.utc) - latest
print(f"  latest completed backup {latest.isoformat()} ({age.total_seconds()/3600:.1f}h ago)")
sys.exit(0 if age < dt.timedelta(hours=26) else 1)
PY
  ok "recent backup available"

  echo "== 10. dispatch health, quiet window, lock contention"
  health health-pre.txt || fail "health gate failed: $(cat "$OUT/health-pre.txt.diff")"
  cat >"$OUT/quiet.sql" <<'SQL'
select k, v from (
  select 'pending_attempts' as k, count(*)::text as v from public.dispatch_attempts where status = 'pending'
  union all select 'locks_strong_on_dispatch_attempts', count(*)::text from pg_locks where relation = 'public.dispatch_attempts'::regclass and mode not in ('AccessShareLock', 'RowShareLock', 'RowExclusiveLock') and pid <> pg_backend_pid()
  union all select 'locks_strong_on_walk_requests', count(*)::text from pg_locks where relation = 'public.walk_requests'::regclass and mode not in ('AccessShareLock', 'RowShareLock', 'RowExclusiveLock') and pid <> pg_backend_pid()
  union all select 'xacts_open_gt_10s', count(*)::text from pg_stat_activity where xact_start < now() - interval '10 seconds' and backend_type = 'client backend' and pid <> pg_backend_pid()
  union all select 'idle_in_xact', count(*)::text from pg_stat_activity where state like 'idle in transaction%'
) s order by k;
SQL
  q "$OUT/quiet.sql" >"$OUT/quiet.txt" || fail "quiet-window query failed"
  for k in idle_in_xact locks_strong_on_dispatch_attempts locks_strong_on_walk_requests pending_attempts xacts_open_gt_10s; do
    grep -qx "$k | 0" "$OUT/quiet.txt" || fail "not a quiet window: $(grep "^$k" "$OUT/quiet.txt")"
  done
  ok "quiet window: no pending offers, no strong locks, no long or idle-in-transaction sessions"

  if [[ $EXECUTE != 1 ]]; then
    echo "ALL GATES PASSED (DRY-RUN; nothing pushed). Evidence: $OUT"
    exit 0
  fi

  echo "== 11. DEPLOY step $STEP: $TARGET only (single attempt, no retry)"
  mkdir -p "$MARKERS"; chmod 700 "$MARKERS"
  [[ ! -e "$MARKER" ]] || fail "a previous --execute attempt for step $STEP exists ($MARKER): result may be ambiguous; run --verify and resolve manually"
  { date -u +%Y-%m-%dT%H:%M:%SZ; echo "commit $COMMIT"; echo "evidence $OUT"; } >"$MARKER"
  chmod 600 "$MARKER"
  set +e
  supabase --workdir "$WORKDIR" db push --linked --yes >"$OUT/push.log" 2>&1
  push_rc=$?
  set -e
  if [[ $push_rc -ne 0 ]]; then
    echo "PUSH RETURNED $push_rc. RESULT AMBIGUOUS. Do NOT re-run. Evidence: $OUT (push.log)." >&2
    echo "Next: deploy-dtr-db.sh ... --step $STEP --verify (read-only), then decide with the reviewer." >&2
    exit 3
  fi
fi

echo "== 12. post-deployment verification (read-only)"
post_fail() { echo "POST-CHECK FAILED (step $STEP): $* (evidence: $OUT). No retry; forward-fix only." >&2; exit 2; }
r="$(security_state "$STEP")" || post_fail "$r"
ok "fingerprint = pre-state + reviewed delta 1 (2026121702 adds no fingerprint change); C1b delta, C1a, C0 ($(basename "$(dtr_c0_expected "$LAB" "$STEP")")), Hotfix A as reviewed"
cat >"$OUT/fns.sql" <<'SQL'
select k, v from (
  select p.proname::text as k, md5(pg_get_functiondef(p.oid)) || ' ' || p.proowner::regrole::text || ' ' || p.proacl::text || ' ' || p.prosecdef || ' ' || coalesce(array_to_string(p.proconfig, ','), '') as v
  from pg_proc p where p.pronamespace = 'public'::regnamespace
   and p.proname in ('accept_dispatch_attempt', 'advance_dispatch_request', 'decline_dispatch_attempt', 'process_expired_dispatch_attempts')
) s order by k;
SQL
q "$OUT/fns.sql" >"$OUT/fns.txt" || post_fail "function query failed"
cat >"$OUT/fns-expected.txt" <<'TXT'
accept_dispatch_attempt | f3654f3d799581bcc56edd17b79e3fe7 postgres {postgres=X/postgres,service_role=X/postgres} true search_path=public, pg_temp
advance_dispatch_request | 72a2875dd674bbcf183a7a640590b7ff postgres {postgres=X/postgres,service_role=X/postgres} true search_path=public, pg_temp
decline_dispatch_attempt | 986be83d0dbd227f101725e40ce6581d postgres {postgres=X/postgres,service_role=X/postgres} true search_path=public, pg_temp
process_expired_dispatch_attempts | 9f8c6e152a872ae681c80e349b89b670 postgres {postgres=X/postgres,service_role=X/postgres} true search_path=public, pg_temp
TXT
diff "$OUT/fns-expected.txt" "$OUT/fns.txt" >"$OUT/fns.diff" || post_fail "dispatch functions differ from the reviewed post-state (see $OUT/fns.diff)"
ok "four dispatch functions: reviewed bodies, owner, ACL (no new grants), SECURITY DEFINER, search_path"
supabase migration list --linked 2>/dev/null >"$OUT/list-post.json" || post_fail "migration list failed"
job="$(cron_job)"
if [[ $STEP == 1 ]]; then
  history "$OUT/list-post.json" "$((MATCHED_BEFORE_STEP1 + 1))" "2026121702" || post_fail "history is not +2026121701 with 2026121702 still pending"
  [[ "$job" == "$(dtr_expected_job 1)" ]] || post_fail "cron job 33 changed in step 1: $job"
  ok "history: 2026121701 applied, 2026121702 pending; cron job 33 unchanged (every minute)"
else
  history "$OUT/list-post.json" "$((MATCHED_BEFORE_STEP1 + 2))" "" || post_fail "history not fully synchronized"
  [[ "$job" == "$(dtr_expected_job 2)" ]] || post_fail "cron job 33 is not the reviewed 5-second job: $job"
  ok "history synchronized; job 33 every 5 seconds, command/user/database/active unchanged"
fi
fn_manifest >"$OUT/functions-post.txt" || post_fail "functions list failed"
dtr_check_functions "$LAB" "$FN_BASELINE" "$OUT/functions-post.txt" \
  || post_fail "Edge Functions differ from $(basename "$(dtr_functions_expected "$LAB" "$FN_BASELINE")"): $(diff "$(dtr_functions_expected "$LAB" "$FN_BASELINE")" "$OUT/functions-post.txt" | grep '^[<>]' | tr '\n' ';')"
if [[ "$FN_BASELINE" == scheduled-v59 ]]; then
  mkdir -p "$OUT/rsd/supabase/functions"
  ( cd "$OUT/rsd" && supabase functions download run-scheduled-dispatch --project-ref "$EXPECTED_REF" --use-api >"$OUT/rsd.log" 2>&1 ) \
    || post_fail "download of production run-scheduled-dispatch failed"
  rm -rf "$OUT/rsd/supabase/.temp"
  "$LAB/scripts/function-sources.sh" run-scheduled-dispatch --dir "$OUT/rsd" --check "$(dtr_bundle_manifest "$LAB" "$FN_BASELINE")" >"$OUT/rsd-check.txt" 2>&1 \
    || post_fail "production run-scheduled-dispatch bundle differs from $(basename "$(dtr_bundle_manifest "$LAB" "$FN_BASELINE")"): $(tr '\n' ';' <"$OUT/rsd-check.txt")"
  ok "Edge Functions = $(basename "$(dtr_functions_expected "$LAB" "$FN_BASELINE")"); run-scheduled-dispatch v59 bundle = $(basename "$(dtr_bundle_manifest "$LAB" "$FN_BASELINE")")"
fi
health health-post.txt || post_fail "health gate: $(cat "$OUT/health-post.txt.diff")"
q "$LAB/sql/dispatch-timeout-monitor.sql" >"$OUT/monitor.txt" || post_fail "monitor query failed"
grep -q '^STUCK: .* | 0$' "$OUT/monitor.txt" || post_fail "stuck expired offers: $(grep '^STUCK' "$OUT/monitor.txt")"
grep -q '^events 24 h: dispatch_timeout_advance_failed (must be 0) | 0$' "$OUT/monitor.txt" || post_fail "advance failures"
ok "functions unchanged, dispatch health OK, 0 stuck offers, 0 advance failures"
echo "STEP $STEP DEPLOYED AND VERIFIED ($MODE). Evidence: $OUT"
if [[ $STEP == 1 ]]; then
  echo "Next: monitor (security-lab/sql/dispatch-timeout-monitor.sql) and manual QA; step 2 only with separate approval."
else
  echo "Next: after ~2 minutes re-run the monitor: ~24 runs per 2 min, 0 failed, max gap <= ~6 s; then manual QA."
fi
