#!/usr/bin/env bash
# Fail-closed deployment gate for Security Hotfix C1b (migration 2026121501, database only).
#   deploy-c1b-db.sh --project-ref <ref> --commit <full-sha>             read-only gate checks (dry run)
#   deploy-c1b-db.sh --project-ref <ref> --commit <full-sha> --execute   gates, `supabase db push --linked`,
#                                                                        read-only post checks.
# --execute only with explicit production deployment approval for this exact commit.
# Every gate must pass or nothing is pushed. No Edge Function is deployed, no cron, Stripe,
# credential or data change is made. Evidence (no secrets, no customer data) goes to a private
# temp dir. Requires the local, never-committed post-Hotfix-A baseline (security-lab/baseline-c0/).
# Recovery is forward-fix only: never restore the removed role-based / open-booking walker
# policies, the selected_walker_id branch or the unchecked overlap function, and never weaken
# C1a (anonymous access).
set -euo pipefail
umask 077

EXPECTED_REF="proexrcjtijepaiupvqp"
MIGRATION="2026121501_security_c1b_authenticated_booking_access.sql"
VERSION="2026121501"
EXPECTED_SHA="aa17f6bb5387efba4ffb1c7d5b13355c0c746914ddd4549322ecd0fda5f0b9d8"
EXPECTED_MATCHED=102
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
LAB="$REPO/security-lab"
BASE="$LAB/baseline-c0"

REF="" COMMIT="" EXECUTE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --project-ref) REF="${2:-}"; shift 2 ;;
    --commit) COMMIT="${2:-}"; shift 2 ;;
    --execute) EXECUTE=1; shift ;;
    *) echo "usage: deploy-c1b-db.sh --project-ref <ref> --commit <full-sha> [--execute]" >&2; exit 64 ;;
  esac
done
OUT="$(mktemp -d /tmp/regli-c1b-deploy.XXXXXX)"
MODE=$([[ $EXECUTE == 1 ]] && echo EXECUTE || echo DRY-RUN)

fail() { echo "C1b DEPLOY GATE FAILED: $*" >&2; echo "nothing was pushed (evidence: $OUT)" >&2; exit 1; }
ok()   { echo "  ok  $*"; }
q()    { REGLI_EXPECTED_PROJECT_REF="$EXPECTED_REF" "$LAB/scripts/remote-readonly-query.sh" "$1" 2>/dev/null; }
health() {
  q "$LAB/sql/c1a-health.sql" >"$OUT/$1" || return 1
  diff <(grep '^gate:' "$OUT/$1") "$LAB/expected/c1a-health-ok.txt" >"$OUT/$1.diff"
}

echo "C1b database deployment gate ($MODE), evidence: $OUT"
cd "$REPO"

echo "== 1. explicit target and approved commit"
[[ "$REF" == "$EXPECTED_REF" ]] || fail "--project-ref must be exactly $EXPECTED_REF"
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || fail "--commit must be a full 40-character commit SHA"
[[ "$(git rev-parse HEAD)" == "$COMMIT" ]] || fail "HEAD $(git rev-parse HEAD) is not the approved $COMMIT"
[[ "$(cat supabase/.temp/project-ref 2>/dev/null)" == "$EXPECTED_REF" ]] || fail "linked project is not $EXPECTED_REF"
ok "project $EXPECTED_REF, HEAD = approved $COMMIT ($(git rev-parse --abbrev-ref HEAD))"

echo "== 2. clean release worktree; HEAD = local main = origin/main = approved commit"
[[ -z "$(git status --porcelain --untracked-files=all -- supabase/migrations supabase/functions supabase/config.toml)" ]] \
  || fail "supabase/ has uncommitted or untracked files (db push would include them)"
[[ -z "$(git status --porcelain --untracked-files=no)" ]] || fail "tracked files modified"
[[ -z "$(git status --porcelain --untracked-files=all)" ]] || fail "worktree has untracked files"
# Any branch name (or a detached HEAD) is accepted; the commit identities are what count.
[[ "$(git rev-parse --verify --quiet refs/heads/main)" == "$COMMIT" ]] || fail "local main is not the approved commit"
git fetch --quiet origin +refs/heads/main:refs/remotes/origin/main || fail "git fetch origin main failed"
[[ "$(git rev-parse --verify --quiet refs/remotes/origin/main)" == "$COMMIT" ]] || fail "freshly fetched origin/main is not the approved commit"
[[ "$(git ls-remote origin refs/heads/main | cut -f1)" == "$COMMIT" ]] || fail "origin main (ls-remote) is not the approved commit"
ok "worktree completely clean; HEAD, local main and fetched origin/main = $COMMIT"

echo "== 3. migration file, checksum, baseline"
[[ "$(shasum -a 256 "supabase/migrations/$MIGRATION" | cut -d' ' -f1)" == "$EXPECTED_SHA" ]] || fail "migration checksum mismatch"
grep -qx "$EXPECTED_SHA  $MIGRATION" "$LAB/expected/approved-migrations.sha256" || fail "checksum not in the approved list"
[[ "$(ls supabase/migrations | sort | tail -1)" == "$MIGRATION" ]] || fail "$MIGRATION is not the newest local migration"
[[ -f "$BASE/remote-fingerprint.txt" && -f "$BASE/SHA256SUMS" ]] || fail "post-Hotfix-A baseline missing ($BASE)"
( cd "$BASE" && shasum -a 256 -c SHA256SUMS >/dev/null 2>&1 ) || fail "baseline-c0 checksums do not verify"
ok "$MIGRATION sha256 $EXPECTED_SHA (approved); baseline-c0 verified"

echo "== 4. live security fingerprint equals baseline-c0 + the reviewed C0 and C1a deltas"
apply_delta() { # <base> <delta> -> sorted expected
  { comm -23 <(sort "$1") <(grep '^- ' "$2" | cut -c3- | sort); grep '^+ ' "$2" | cut -c3-; } | sort
}
apply_delta "$BASE/remote-fingerprint.txt" "$LAB/expected/c0-fingerprint-delta.txt" >"$OUT/expected-post-c0.txt"
apply_delta "$OUT/expected-post-c0.txt" "$LAB/expected/c1a-fingerprint-delta.txt" >"$OUT/expected-pre.txt"
q "$LAB/sql/fingerprint.sql" >"$OUT/pre.txt" || fail "fingerprint query failed"
[[ -s "$OUT/pre.txt" ]] || fail "empty fingerprint"
diff <(sort "$OUT/pre.txt") "$OUT/expected-pre.txt" >"$OUT/pre.diff" || fail "live fingerprint drifted from the post-C1a state (see $OUT/pre.diff)"
ok "$(wc -l <"$OUT/pre.txt" | tr -d ' ') lines, 0 diff"

echo "== 5. C1b preconditions: booking policies, RLS, privileges, overlap function, helpers; C1a intact"
q "$LAB/sql/c1b-state.sql" >"$OUT/c1b-pre.txt" || fail "C1b state query failed"
diff "$LAB/expected/c1b-predeploy.txt" "$OUT/c1b-pre.txt" >"$OUT/c1b-pre.diff" || fail "C1b pre-deployment state differs (see $OUT/c1b-pre.diff)"
q "$LAB/sql/c1a-state.sql" >"$OUT/c1a-pre.txt" || fail "C1a state query failed"
diff "$LAB/expected/c1a-postdeploy.txt" "$OUT/c1a-pre.txt" >"$OUT/c1a-pre.diff" || fail "C1a state differs from expected/c1a-postdeploy.txt"
ok "C1b state equals expected/c1b-predeploy.txt; C1a state equals expected/c1a-postdeploy.txt"

echo "== 6. C0 state and Hotfix A invariants"
q "$LAB/sql/c0-predeploy.sql" >"$OUT/c0.txt" || fail "C0 state query failed"
diff -q "$LAB/expected/c0-postdeploy.txt" "$OUT/c0.txt" >/dev/null || fail "C0 state differs from expected/c0-postdeploy.txt"
q "$LAB/sql/guard-invariants.sql" >"$OUT/inv.txt" || fail "invariants query failed"
! grep -q '^violation:' "$OUT/inv.txt" || fail "guard bypass violations on live"
grep -qx 'info:api_role_privileged_membership | none' "$OUT/inv.txt" || fail "API role has privileged membership"
ok "C0 post state intact, 0 invariant violations"

echo "== 7. migration history: $EXPECTED_MATCHED matched, exactly $VERSION pending"
supabase migration list --linked 2>/dev/null >"$OUT/list.json" || fail "migration list failed"
python3 -I - "$OUT/list.json" "$EXPECTED_MATCHED" "$VERSION" <<'PY' || fail "migration history is not exactly $EXPECTED_MATCHED matched + $VERSION pending"
import json, sys
pairs = [(x["local"], x["remote"]) for x in json.load(open(sys.argv[1]))["migrations"]]
L = {a for a, _ in pairs if a}; R = {b for _, b in pairs if b}
print(f"  local={len(L)} remote={len(R)} matched={len(L & R)} local_only={sorted(L - R)} remote_only={sorted(R - L)}")
sys.exit(0 if (L - R) == {sys.argv[3]} and not (R - L) and len(L & R) == int(sys.argv[2]) else 1)
PY
ok "only $VERSION pending"

echo "== 8. push dry-run lists exactly $MIGRATION"
supabase db push --linked --dry-run >"$OUT/dry.txt" 2>&1 || fail "dry-run failed"
python3 -I - "$OUT/dry.txt" "$MIGRATION" <<'PY' || fail "dry-run does not list exactly $MIGRATION"
import json, sys
t = open(sys.argv[1]).read()
if '{"upToDate"' in t:
    d = json.loads(t[t.rindex('{"upToDate"'):].splitlines()[0])
    ok = d["dryRun"] and d["migrations"] == [sys.argv[2]] and not d["seeds"] and not d["roles"]
else:
    names = [l.split()[-1] for l in t.splitlines() if l.strip().startswith("•")]
    ok = names == [sys.argv[2]]
sys.exit(0 if ok else 1)
PY
ok "dry-run: exactly $MIGRATION, no seeds, no roles"

echo "== 9. Edge Functions unchanged (no function deploy is part of C1b)"
fn_manifest() {
  supabase functions list -o json 2>/dev/null | python3 -I -c '
import json, sys
for f in sorted(json.load(sys.stdin), key=lambda f: f["slug"]):
    print("%s v%s verify_jwt=%s %s" % (f["slug"], f["version"], str(f.get("verify_jwt")).lower(), f.get("ezbr_sha256", "-")))'
}
fn_manifest >"$OUT/functions-pre.txt" || fail "functions list failed"
diff "$LAB/expected/c1b-functions-predeploy.txt" "$OUT/functions-pre.txt" >/dev/null || fail "Edge Functions differ from expected/c1b-functions-predeploy.txt"
ok "28 functions equal the pinned manifest"

echo "== 10. fresh backup"
supabase backups list 2>/dev/null >"$OUT/backups.json" || fail "backups list failed"
python3 -I - "$OUT/backups.json" <<'PY' || fail "no COMPLETED backup in the last 26h"
import json, sys, datetime as dt
d = json.load(open(sys.argv[1])); b = [x for x in d["backups"] if x["status"] == "COMPLETED"]
latest = max(dt.datetime.fromisoformat(x["inserted_at"].replace("Z", "+00:00")) for x in b)
age = dt.datetime.now(dt.timezone.utc) - latest
print(f"  latest completed backup {latest.isoformat()} ({age.total_seconds()/3600:.1f}h ago), pitr_enabled={d.get('pitr_enabled')}")
sys.exit(0 if age < dt.timedelta(hours=26) else 1)
PY
ok "recent backup available"

echo "== 11. dispatch health: cron 29/33 healthy, no stuck or overdue work"
health health-pre.txt || fail "health gate failed: $(cat "$OUT/health-pre.txt.diff")"
ok "all health gates pass ($(grep '^info:' "$OUT/health-pre.txt" | tr '\n' ';'))"

echo "== 12. lock contention right now"
cat >"$OUT/locks.sql" <<'SQL'
select k, v from (
  select 'locks_strong_on_dispatch_attempts' as k, count(*)::text as v from pg_locks where relation = 'public.dispatch_attempts'::regclass and mode not in ('AccessShareLock', 'RowShareLock', 'RowExclusiveLock') and pid <> pg_backend_pid()
  union all select 'locks_strong_on_walk_requests', count(*)::text from pg_locks where relation = 'public.walk_requests'::regclass and mode not in ('AccessShareLock', 'RowShareLock', 'RowExclusiveLock') and pid <> pg_backend_pid()
  union all select 'xacts_open_gt_10s', count(*)::text from pg_stat_activity where xact_start < now() - interval '10 seconds' and backend_type = 'client backend' and pid <> pg_backend_pid()
  union all select 'idle_in_xact', count(*)::text from pg_stat_activity where state like 'idle in transaction%'
) s order by k;
SQL
q "$OUT/locks.sql" >"$OUT/locks.txt" || fail "lock query failed"
for k in idle_in_xact locks_strong_on_dispatch_attempts locks_strong_on_walk_requests xacts_open_gt_10s; do
  grep -qx "$k | 0" "$OUT/locks.txt" || fail "lock contention: $(grep "^$k" "$OUT/locks.txt")"
done
ok "no strong locks on walk_requests / dispatch_attempts, no long or idle-in-transaction sessions"
echo "  note: DROP/ALTER POLICY need a brief AccessExclusiveLock on walk_requests (CREATE TRIGGER a"
echo "        ShareRowExclusiveLock);"
echo "        the migration aborts (lock_timeout 5s) rather than queueing behind live traffic."

if [[ $EXECUTE != 1 ]]; then
  echo "ALL GATES PASSED (DRY-RUN; nothing pushed). Evidence: $OUT"
  exit 0
fi

echo "== 13. DEPLOY"
date -u +%Y-%m-%dT%H:%M:%SZ >"$OUT/deployed_at.txt"
supabase db push --linked --yes 2>&1 | tee "$OUT/push.log"

echo "== 14. post-deployment verification (read-only)"
post_fail() { echo "POST-CHECK FAILED: $* (evidence: $OUT). Forward-fix only; do NOT restore the removed policies or anonymous access." >&2; exit 2; }
q "$LAB/sql/fingerprint.sql" >"$OUT/post.txt"
apply_delta "$OUT/expected-pre.txt" "$LAB/expected/c1b-fingerprint-delta.txt" >"$OUT/expected-post.txt"
diff <(sort "$OUT/post.txt") "$OUT/expected-post.txt" >"$OUT/post.diff" || post_fail "fingerprint differs from pre-state + reviewed C1b delta"
q "$LAB/sql/c1b-state.sql" >"$OUT/c1b-post.txt"
diff "$LAB/expected/c1b-postdeploy.txt" "$OUT/c1b-post.txt" >"$OUT/c1b-post.diff" || post_fail "C1b state differs from expected/c1b-postdeploy.txt"
q "$LAB/sql/c1a-state.sql" >"$OUT/c1a-post.txt"
diff "$LAB/expected/c1a-postdeploy-after-c1b.txt" "$OUT/c1a-post.txt" >"$OUT/c1a-post.diff" || post_fail "C1a state differs from expected/c1a-postdeploy-after-c1b.txt (anonymous containment)"
q "$LAB/sql/c0-predeploy.sql" >"$OUT/c0-post.txt"
diff -q "$LAB/expected/c0-postdeploy.txt" "$OUT/c0-post.txt" >/dev/null || post_fail "C0 state changed"
q "$LAB/sql/guard-invariants.sql" >"$OUT/inv-post.txt"
! grep -q '^violation:' "$OUT/inv-post.txt" || post_fail "Hotfix A invariants"
supabase migration list --linked 2>/dev/null >"$OUT/list-post.json"
python3 -I - "$OUT/list-post.json" "$((EXPECTED_MATCHED + 1))" <<'PY' || post_fail "migration history is not fully synchronized"
import json, sys
pairs = [(x["local"], x["remote"]) for x in json.load(open(sys.argv[1]))["migrations"]]
L = {a for a, _ in pairs if a}; R = {b for _, b in pairs if b}
sys.exit(0 if L == R and len(L) == int(sys.argv[2]) else 1)
PY
fn_manifest >"$OUT/functions-post.txt"
diff -q "$LAB/expected/c1b-functions-predeploy.txt" "$OUT/functions-post.txt" >/dev/null || post_fail "Edge Functions changed"
health health-post.txt || post_fail "health gate: $(cat "$OUT/health-post.txt.diff")"
echo "DEPLOYED AND VERIFIED: exact fingerprint delta, exact C1b post state (policies, overlap function),"
echo "C1a containment, C0 state, Hotfix A invariants, $((EXPECTED_MATCHED + 1)) migrations, functions unchanged,"
echo "dispatch health. Evidence: $OUT. Next: monitoring windows (security-lab/scripts/c1b-window.sh) and manual QA."
