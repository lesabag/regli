#!/usr/bin/env bash
# Fail-closed deployment gate for the scheduled dispatch response window (run-scheduled-dispatch ONLY,
# DISPATCH_TIMEOUT_SECONDS 60 -> 20). No database migration, cron, secret or other Edge Function change.
#
#   deploy-scheduled-timeout.sh --project-ref <ref> --commit <full-sha>              gates only (dry run)
#   deploy-scheduled-timeout.sh --project-ref <ref> --commit <full-sha> --execute    gates, deploy, post checks
#   deploy-scheduled-timeout.sh --project-ref <ref> --commit <full-sha> --verify     read-only post checks
#   deploy-scheduled-timeout.sh --project-ref <ref> --commit <full-sha> --preflight  dry-run gates from a reviewed
#       commit that is not on main yet (read-only; can never deploy)
#   deploy-scheduled-timeout.sh --project-ref <ref> --commit <v58-sha> --rollback [--execute]
#       redeploy the v58 sources (60 s) from a worktree at V58_COMMIT; production must be the release
#
# Release / dry run / execute: HEAD = local main = origin/main = the approved commit, worktree clean,
# function closure = expected/run-scheduled-dispatch-release-sources.txt, and the change against
# V58_COMMIT is exactly the one reviewed line. Production must be run-scheduled-dispatch v58 whose
# downloaded bundle is byte-identical to expected/run-scheduled-dispatch-v58-sources.txt, all 28
# functions as in expected/c1b-functions-predeploy.txt, the database in the reviewed post-Step-2
# state (deploy-dtr-db.sh --step 2 --verify), cron definitions unchanged, dispatch healthy and quiet.
#
# No automatic retry: a marker in ~/.regli-deploy is written before the deploy call; if it exists,
# --execute refuses (resolve with --verify and manual review). No credentials, tokens or customer
# data are printed; evidence goes to a private temp dir.
set -euo pipefail
umask 077

EXPECTED_REF="proexrcjtijepaiupvqp"
FN="run-scheduled-dispatch"
V58_COMMIT="fcc782117703337f0f4b1b6b4c286da071209fdd"   # main when v58 was verified byte-identical to production
V58_LINE="$FN v58 verify_jwt=false 3bbd70e8c13381e6583e61ed60688b627c3986b610995dba6dd4a93c09ffd782"
CLI_VERSION="2.112.0"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
LAB="$REPO/security-lab"
MARKERS="$HOME/.regli-deploy"
SRC="$LAB/scripts/function-sources.sh"

REF="" COMMIT="" EXECUTE=0 VERIFY=0 ROLLBACK=0 PREFLIGHT=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --project-ref) REF="${2:-}"; shift 2 ;;
    --commit) COMMIT="${2:-}"; shift 2 ;;
    --execute) EXECUTE=1; shift ;;
    --verify) VERIFY=1; shift ;;
    --rollback) ROLLBACK=1; shift ;;
    --preflight) PREFLIGHT=1; shift ;;
    *) echo "usage: deploy-scheduled-timeout.sh --project-ref <ref> --commit <full-sha> [--execute|--verify] [--rollback]" >&2; exit 64 ;;
  esac
done
[[ $EXECUTE == 1 && $VERIFY == 1 ]] && { echo "--execute and --verify are exclusive" >&2; exit 64; }
[[ $ROLLBACK == 1 && $VERIFY == 1 ]] && { echo "--rollback and --verify are exclusive" >&2; exit 64; }
[[ $PREFLIGHT == 1 && ( $EXECUTE == 1 || $VERIFY == 1 || $ROLLBACK == 1 ) ]] && { echo "--preflight is exclusive" >&2; exit 64; }
OUT="$(mktemp -d /tmp/regli-std-deploy.XXXXXX)"
MODE=$([[ $EXECUTE == 1 ]] && echo EXECUTE || { [[ $VERIFY == 1 ]] && echo VERIFY || { [[ $PREFLIGHT == 1 ]] && echo PREFLIGHT || echo DRY-RUN; }; })
if [[ $ROLLBACK == 1 ]]; then
  TARGET="v58 (60 s, rollback)"; WANT="$LAB/expected/$FN-v58-sources.txt"; FROM="$LAB/expected/$FN-release-sources.txt"
  MARKER="$MARKERS/std-rollback.attempted"
else
  TARGET="release (20 s)"; WANT="$LAB/expected/$FN-release-sources.txt"; FROM="$LAB/expected/$FN-v58-sources.txt"
  MARKER="$MARKERS/std-release.attempted"
fi

fail() { echo "SCHEDULED TIMEOUT GATE FAILED: $*" >&2; echo "nothing was deployed (evidence: $OUT)" >&2; exit 1; }
ok()   { echo "  ok  $*"; }
q()    { REGLI_EXPECTED_PROJECT_REF="$EXPECTED_REF" "$LAB/scripts/remote-readonly-query.sh" "$1" 2>/dev/null; }
fn_manifest() {
  supabase functions list -o json 2>/dev/null | python3 -I -c '
import json, sys
for f in sorted(json.load(sys.stdin), key=lambda f: f["slug"]):
    print("%s v%s verify_jwt=%s %s" % (f["slug"], f["version"], str(f.get("verify_jwt")).lower(), f.get("ezbr_sha256", "-")))'
}
download() { # <dir>: production bundle of $FN only, without link state
  mkdir -p "$1/supabase/functions"
  ( cd "$1" && supabase functions download "$FN" --project-ref "$EXPECTED_REF" --use-api >"$1.log" 2>&1 ) || return 1
  rm -rf "$1/supabase/.temp"
}
others_unchanged() { # <manifest>: the 27 other functions exactly as expected/c1b-functions-predeploy.txt
  diff <(grep -v "^$FN " "$LAB/expected/c1b-functions-predeploy.txt") <(grep -v "^$FN " "$1") >/dev/null
}
health() {
  q "$LAB/sql/c1a-health.sql" >"$OUT/$1" || return 1
  diff <(grep '^gate:' "$OUT/$1") "$LAB/expected/c1a-health-ok.txt" >"$OUT/$1.diff"
}
cron_defs() { q "$LAB/sql/cron-jobs.sql" >"$OUT/$1" && diff -q "$LAB/expected/cron-jobs-after-dtr-step2.txt" "$OUT/$1" >/dev/null; }

echo "run-scheduled-dispatch $TARGET, $MODE. Evidence: $OUT"
cd "$REPO"

echo "== 1. explicit target, approved commit, CLI"
[[ "$REF" == "$EXPECTED_REF" ]] || fail "--project-ref must be exactly $EXPECTED_REF"
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || fail "--commit must be a full 40-character commit SHA"
[[ "$(git rev-parse HEAD)" == "$COMMIT" ]] || fail "HEAD $(git rev-parse HEAD) is not the approved $COMMIT"
[[ "$(cat supabase/.temp/project-ref 2>/dev/null)" == "$EXPECTED_REF" ]] || fail "linked project is not $EXPECTED_REF"
[[ "$(supabase --version 2>/dev/null)" == "$CLI_VERSION" ]] || fail "Supabase CLI is not $CLI_VERSION"
ok "project $EXPECTED_REF, HEAD = $COMMIT, CLI $CLI_VERSION"

echo "== 2. clean worktree and commit identity"
[[ -z "$(git status --porcelain --untracked-files=all)" ]] || fail "worktree not completely clean"
if [[ $ROLLBACK == 1 ]]; then
  [[ "$COMMIT" == "$V58_COMMIT" ]] || fail "rollback deploys only from $V58_COMMIT"
  ok "rollback worktree at $V58_COMMIT"
elif [[ $VERIFY == 1 || $PREFLIGHT == 1 ]]; then
  ok "$MODE ONLY (read-only): clean; HEAD = $COMMIT"
else
  git fetch --quiet origin +refs/heads/main:refs/remotes/origin/main || fail "git fetch origin main failed"
  [[ "$(git rev-parse --verify --quiet refs/heads/main)" == "$COMMIT" ]] || fail "local main is not the approved commit"
  [[ "$(git rev-parse --verify --quiet refs/remotes/origin/main)" == "$COMMIT" ]] || fail "fetched origin/main is not the approved commit"
  [[ "$(git ls-remote origin refs/heads/main | cut -f1)" == "$COMMIT" ]] || fail "origin main (ls-remote) is not the approved commit"
  ok "clean; HEAD, local main, origin/main = $COMMIT"
fi

echo "== 3. sources to deploy"
"$SRC" "$FN" --ref HEAD --check "$WANT" >"$OUT/sources.txt" 2>&1 || fail "HEAD closure of $FN differs from $(basename "$WANT"): $(cat "$OUT/sources.txt")"
if [[ $ROLLBACK != 1 ]]; then
  git diff "$V58_COMMIT" HEAD -- supabase/functions >"$OUT/release.diff"
  [[ "$(grep -c '^[-+][^-+]' "$OUT/release.diff")" == 2 ]] \
    && grep -qx -- '-const DISPATCH_TIMEOUT_SECONDS = 60' "$OUT/release.diff" \
    && grep -qx -- '+const DISPATCH_TIMEOUT_SECONDS = 20' "$OUT/release.diff" \
    && [[ "$(git diff --name-only "$V58_COMMIT" HEAD -- supabase/functions)" == "supabase/functions/$FN/index.ts" ]] \
    || fail "supabase/functions differs from $V58_COMMIT by more than the reviewed line"
  [[ ! -e supabase/functions/import_map.json && ! -e supabase/functions/deno.json && ! -e "supabase/functions/$FN/deno.json" ]] || fail "unexpected import map / deno.json"
  grep -A1 -x "\[functions.$FN\]" supabase/config.toml | grep -qx 'verify_jwt = false' || fail "config.toml: $FN verify_jwt is not false"
fi
ok "closure = $(basename "$WANT")$([[ $ROLLBACK != 1 ]] && echo "; only change vs $V58_COMMIT: DISPATCH_TIMEOUT_SECONDS 60 -> 20")"

if [[ $VERIFY != 1 ]]; then
  echo "== 4. production function state"
  fn_manifest >"$OUT/functions-pre.txt" || fail "functions list failed"
  [[ "$(wc -l <"$OUT/functions-pre.txt" | tr -d ' ')" == 28 ]] || fail "expected 28 Edge Functions"
  others_unchanged "$OUT/functions-pre.txt" || fail "other Edge Functions differ from expected/c1b-functions-predeploy.txt"
  if [[ $ROLLBACK == 1 ]]; then
    grep -Eq "^$FN v(59|[6-9][0-9]|[1-9][0-9]{2,}) verify_jwt=false [0-9a-f]{64}$" "$OUT/functions-pre.txt" || fail "production $FN is not a post-release version"
  else
    grep -qx "$V58_LINE" "$OUT/functions-pre.txt" || fail "production $FN is not v58 ($(grep "^$FN " "$OUT/functions-pre.txt"))"
  fi
  download "$OUT/prod-pre" || fail "download of production $FN failed"
  "$SRC" "$FN" --dir "$OUT/prod-pre" --check "$FROM" >"$OUT/prod-pre.txt" 2>&1 || fail "production $FN bundle differs from $(basename "$FROM"): $(cat "$OUT/prod-pre.txt")"
  ok "production $(grep "^$FN " "$OUT/functions-pre.txt" | cut -d' ' -f2) bundle = $(basename "$FROM"); other 27 functions as expected"

  echo "== 5. database security state (read-only deploy-dtr-db.sh --step 2 --verify)"
  if [[ $ROLLBACK == 1 ]]; then
    ok "skipped for rollback (no database dependency); run it separately if time allows"
  else
    bash "$LAB/scripts/deploy-dtr-db.sh" --project-ref "$EXPECTED_REF" --commit "$COMMIT" --step 2 --verify >"$OUT/dtr-verify.txt" 2>&1 \
      || fail "post-Step-2 verification failed: $(grep -m1 -E 'FAILED|differs' "$OUT/dtr-verify.txt")"
    ok "fingerprint, C1b, C1a, C0, Hotfix A, 105/105, cron 33 every 5 s, dispatch functions, health"
  fi

  echo "== 6. cron definitions, dispatch health, quiet window"
  cron_defs cron-pre.txt || fail "cron definitions differ from expected/cron-jobs-after-dtr-step2.txt"
  health health-pre.txt || fail "health gate failed: $(cat "$OUT/health-pre.txt.diff")"
  q "$LAB/sql/scheduled-timeout-quiet.sql" >"$OUT/quiet.txt" || fail "quiet-window query failed"
  ! grep '^gate:' "$OUT/quiet.txt" | grep -vq ' | 0$' || fail "not quiet: $(grep '^gate:' "$OUT/quiet.txt" | grep -v ' | 0$' | tr '\n' ';') (re-run the dry run later)"
  ok "5 cron jobs unchanged; health OK; no scheduled dispatch in progress or due within 20 min"

  echo "== 7. no previous attempt"
  [[ ! -e "$MARKER" ]] || fail "a previous --execute attempt exists ($MARKER): result may be ambiguous; use --verify and review, never re-run blindly"
  ok "no marker"

  if [[ $EXECUTE != 1 ]]; then
    [[ $PREFLIGHT == 1 ]] && { echo "PREFLIGHT PASSED: production preconditions OK; nothing was deployed. Evidence: $OUT"; exit 0; }
    echo "DRY RUN PASSED: every gate OK; nothing was deployed. Evidence: $OUT"
    exit 0
  fi

  echo "== 8. deploy $FN ($TARGET) ONCE"
  mkdir -p "$MARKERS"; chmod 700 "$MARKERS"
  { date -u +%FT%TZ; echo "commit=$COMMIT target=$TARGET"; } >"$MARKER"
  if ! supabase functions deploy "$FN" --project-ref "$EXPECTED_REF" --use-api --no-verify-jwt >"$OUT/deploy.log" 2>&1; then
    echo "DEPLOY COMMAND FAILED. RESULT AMBIGUOUS. Do NOT re-run. Inspect with --verify (evidence: $OUT)." >&2
    exit 3
  fi
  ok "deploy command returned 0"
  sleep 10
fi

echo "== 9. post-deployment verification (read-only)"
post_fail() { echo "POST-CHECK FAILED: $* (evidence: $OUT). No automatic retry or rollback." >&2; exit 2; }
fn_manifest >"$OUT/functions-post.txt" || post_fail "functions list failed"
[[ "$(wc -l <"$OUT/functions-post.txt" | tr -d ' ')" == 28 ]] || post_fail "expected 28 Edge Functions"
others_unchanged "$OUT/functions-post.txt" || post_fail "another Edge Function changed"
line="$(grep "^$FN " "$OUT/functions-post.txt")"
[[ "$line" =~ ^$FN\ v([0-9]+)\ verify_jwt=false\ [0-9a-f]{64}$ ]] || post_fail "unexpected $FN entry: $line"
version="${BASH_REMATCH[1]}"
(( version >= 59 )) || post_fail "$FN is v$version, expected a new version (>= 59)"
[[ "$line" != "$V58_LINE" ]] || post_fail "$FN is unchanged"
download "$OUT/prod-post" || post_fail "download of production $FN failed"
"$SRC" "$FN" --dir "$OUT/prod-post" --check "$WANT" >"$OUT/prod-post.txt" 2>&1 || post_fail "deployed bundle differs from $(basename "$WANT"): $(cat "$OUT/prod-post.txt")"
ok "$FN v$version verify_jwt=false, deployed bundle = $(basename "$WANT"); other 27 functions unchanged"
cron_defs cron-post.txt || post_fail "cron definitions changed"
if [[ $EXECUTE == 1 ]]; then
  echo "  waiting up to 150 s for a cron 29 run of the new version"
  t_end=$((SECONDS + 150))
  until health health-post.txt && grep -q '^gate: cron29 succeeded within 3 min | true$' "$OUT/health-post.txt"; do
    (( SECONDS < t_end )) || break
    sleep 15
  done
fi
health health-post.txt || post_fail "health gate: $(cat "$OUT/health-post.txt.diff")"
ok "cron definitions unchanged; dispatch health OK (cron 29 succeeding, no auth/misconfig, 0 stuck)"
echo "$([[ $ROLLBACK == 1 ]] && echo ROLLBACK || echo RELEASE) VERIFIED ($MODE). Evidence: $OUT"
echo "Next: monitor cron 29 HTTP results and the next real scheduled dispatch (first offer 20 s); then manual QA."
