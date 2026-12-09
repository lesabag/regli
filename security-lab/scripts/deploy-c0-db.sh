#!/usr/bin/env bash
# Fail-closed deployment gate for Security Hotfix C0 (database half, migration 2026120901).
#   deploy-c0-db.sh <reviewed-commit>             read-only gate checks only (nothing is written)
#   deploy-c0-db.sh <reviewed-commit> --execute   gate checks, `supabase db push --linked`, read-only
#                                                 post checks. Only with explicit deployment approval.
# Any failed gate aborts before the push. Evidence goes to a private temp dir.
# Requires the local, never-committed post-Hotfix-A baseline (security-lab/baseline-c0/).
set -euo pipefail
umask 077

EXPECTED_REF="proexrcjtijepaiupvqp"
MIGRATION="2026120901_security_c0_dispatch_authorization.sql"
EXPECTED_SHA="a7b5f916ed0da8ff73b0796f00500f4c6a362f6cdc5bbd3c2b78560085a109b2"
EXPECTED_MATCHED=100
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
LAB="$REPO/security-lab"
BASE="$LAB/baseline-c0"
REVIEWED="${1:?usage: deploy-c0-db.sh <reviewed-commit> [--execute]}"
EXECUTE=0; [[ "${2:-}" == "--execute" ]] && EXECUTE=1
OUT="$(mktemp -d /tmp/regli-c0-deploy.XXXXXX)"

fail() { echo "C0 DEPLOY GATE FAILED: $*" >&2; echo "nothing was pushed (evidence: $OUT)" >&2; exit 1; }
ok()   { echo "  ok  $*"; }
q()    { REGLI_EXPECTED_PROJECT_REF="$EXPECTED_REF" "$LAB/scripts/remote-readonly-query.sh" "$1" 2>/dev/null; }

cd "$REPO"
echo "== 1. repository"
[[ "$(git rev-parse HEAD)" == "$(git rev-parse --verify "$REVIEWED^{commit}")" ]] || fail "HEAD $(git rev-parse HEAD) is not the reviewed $REVIEWED"
[[ -z "$(git status --porcelain --untracked-files=no)" ]] || fail "tracked files modified"
if [[ $EXECUTE == 1 ]]; then
  [[ "$(git rev-parse --abbrev-ref HEAD)" == "main" ]] || fail "execute only from main"
  [[ "$(git ls-remote origin refs/heads/main | cut -f1)" == "$(git rev-parse HEAD)" ]] || fail "origin/main is not the reviewed commit (push main first)"
fi
ok "HEAD $(git rev-parse --short HEAD) ($(git rev-parse --abbrev-ref HEAD)), tracked tree clean"

echo "== 2. target, migration file, baseline"
[[ "$(cat supabase/.temp/project-ref 2>/dev/null)" == "$EXPECTED_REF" ]] || fail "linked project is not $EXPECTED_REF"
[[ "$(shasum -a 256 "supabase/migrations/$MIGRATION" | cut -d' ' -f1)" == "$EXPECTED_SHA" ]] || fail "migration checksum mismatch"
grep -qx "$EXPECTED_SHA  $MIGRATION" "$LAB/expected/approved-migrations.sha256" || fail "checksum not in the approved list"
[[ -f "$BASE/remote-fingerprint.txt" && -f "$BASE/SHA256SUMS" ]] || fail "post-Hotfix-A baseline missing ($BASE)"
( cd "$BASE" && shasum -a 256 -c SHA256SUMS >/dev/null 2>&1 ) || fail "baseline-c0 checksums do not verify"
ok "linked $EXPECTED_REF; $MIGRATION sha256 $EXPECTED_SHA; baseline-c0 verified"

echo "== 3. live security fingerprint equals the tested post-Hotfix-A baseline"
q "$LAB/sql/fingerprint.sql" >"$OUT/pre.txt" || fail "fingerprint query failed"
[[ -s "$OUT/pre.txt" ]] || fail "empty fingerprint"
diff -q "$BASE/remote-fingerprint.txt" "$OUT/pre.txt" >/dev/null || fail "live fingerprint drifted (diff $BASE/remote-fingerprint.txt $OUT/pre.txt)"
ok "$(wc -l <"$OUT/pre.txt" | tr -d ' ') lines, 0 diff (function owners, bodies, privileges unchanged)"

echo "== 4. C0 pre-deployment state (view definition/options, signatures, dependencies, cron 29/33, Hotfix A)"
q "$LAB/sql/c0-predeploy.sql" >"$OUT/predeploy.txt" || fail "pre-deploy query failed"
diff -q "$LAB/expected/c0-predeploy.txt" "$OUT/predeploy.txt" >/dev/null || fail "pre-deploy state differs (diff $LAB/expected/c0-predeploy.txt $OUT/predeploy.txt)"
ok "$(wc -l <"$OUT/predeploy.txt" | tr -d ' ') rows equal expected/c0-predeploy.txt"

echo "== 5. Hotfix A guard invariants"
q "$LAB/sql/guard-invariants.sql" >"$OUT/inv.txt" || fail "invariants query failed"
! grep -q '^violation:' "$OUT/inv.txt" || fail "guard bypass violations on live: $(grep '^violation:' "$OUT/inv.txt")"
grep -qx 'info:api_role_privileged_membership | none' "$OUT/inv.txt" || fail "API role has privileged membership"
ok "0 violations"

echo "== 6. migration history"
supabase migration list --linked 2>/dev/null >"$OUT/list.json" || fail "migration list failed"
python3 -I - "$OUT/list.json" "$EXPECTED_MATCHED" <<'PY' || fail "migration history is not exactly $EXPECTED_MATCHED matched + 2026120901 pending"
import json, sys
t = open(sys.argv[1]).read().strip()
if t.startswith("{"):
    pairs = [(x["local"], x["remote"]) for x in json.loads(t)["migrations"]]
else:
    pairs = []
    for line in t.splitlines():
        cols = [c.strip().strip("`").strip() for c in line.split("|")]
        if len(cols) >= 2 and (cols[0].isdigit() or cols[1].isdigit()):
            pairs.append((cols[0], cols[1]))
L = {a for a, _ in pairs if a}; R = {b for _, b in pairs if b}
print(f"  local={len(L)} remote={len(R)} matched={len(L & R)} local_only={sorted(L - R)} remote_only={sorted(R - L)}")
sys.exit(0 if (L - R) == {"2026120901"} and not (R - L) and len(L & R) == int(sys.argv[2]) else 1)
PY
ok "$EXPECTED_MATCHED matched, only 2026120901 pending"

echo "== 7. push dry-run"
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
ok "dry-run: exactly $MIGRATION"

echo "== 8. backups"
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

echo "== 9. lock contention right now"
cat >"$OUT/locks.sql" <<'SQL'
select k, v from (
  select 'locks_on_view' as k, count(*)::text as v from pg_locks where relation = 'public.active_dispatch_offers'::regclass and pid <> pg_backend_pid()
  union all select 'locks_excl_on_dispatch_tables', count(*)::text from pg_locks where relation in ('public.dispatch_attempts'::regclass, 'public.dispatch_candidates'::regclass, 'public.walk_requests'::regclass) and mode like '%Exclusive%' and mode not in ('RowExclusiveLock') and pid <> pg_backend_pid()
  union all select 'xacts_open_gt_10s', count(*)::text from pg_stat_activity where xact_start < now() - interval '10 seconds' and backend_type = 'client backend' and pid <> pg_backend_pid()
  union all select 'idle_in_xact', count(*)::text from pg_stat_activity where state like 'idle in transaction%'
) s order by k;
SQL
q "$OUT/locks.sql" >"$OUT/locks.txt" || fail "lock query failed"
for k in idle_in_xact locks_excl_on_dispatch_tables locks_on_view xacts_open_gt_10s; do
  grep -qx "$k | 0" "$OUT/locks.txt" || fail "lock contention: $(grep "^$k" "$OUT/locks.txt")"
done
ok "no locks on the view, no exclusive locks on dispatch tables, no long or idle-in-transaction sessions"

if [[ $EXECUTE != 1 ]]; then
  echo "ALL GATES PASSED (check mode; nothing pushed). Evidence: $OUT"
  exit 0
fi

echo "== 10. DEPLOY"
date -u +%Y-%m-%dT%H:%M:%SZ >"$OUT/deployed_at.txt"
supabase db push --linked --yes

echo "== 11. post-deployment verification (read-only)"
q "$LAB/sql/fingerprint.sql" >"$OUT/post.txt"
grep '^- ' "$LAB/expected/c0-fingerprint-delta.txt" | cut -c3- | sort >"$OUT/removed.txt"
grep '^+ ' "$LAB/expected/c0-fingerprint-delta.txt" | cut -c3- | sort >"$OUT/added.txt"
{ comm -23 <(sort "$BASE/remote-fingerprint.txt") "$OUT/removed.txt"; cat "$OUT/added.txt"; } | sort >"$OUT/expected-post.txt"
diff <(sort "$OUT/post.txt") "$OUT/expected-post.txt" >/dev/null \
  || { echo "POST-CHECK FAILED: fingerprint differs from baseline-c0 + reviewed C0 delta (see $OUT)"; exit 2; }
q "$LAB/sql/c0-predeploy.sql" >"$OUT/postdeploy.txt"
diff -q "$LAB/expected/c0-postdeploy.txt" "$OUT/postdeploy.txt" >/dev/null \
  || { echo "POST-CHECK FAILED: C0 state differs from expected/c0-postdeploy.txt (see $OUT)"; exit 2; }
q "$LAB/sql/guard-invariants.sql" >"$OUT/inv-post.txt"
! grep -q '^violation:' "$OUT/inv-post.txt" || { echo "POST-CHECK FAILED: Hotfix A invariants"; exit 2; }
echo "DEPLOYED AND VERIFIED: exact fingerprint delta, exact C0 post state, Hotfix A invariants. Evidence: $OUT"
echo "Next: deploy-c0-db.sh is done; run the cron 33 / view health checks from docs/hotfix-c0-release.md."
