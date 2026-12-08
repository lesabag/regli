#!/usr/bin/env bash
# Run a SELECT-only SQL file against the LINKED (remote) project inside a
# READ ONLY transaction and print "k | v" rows. Used only for fingerprint and
# pre-deployment checks; never by the lab tests.
#   usage: remote-readonly-query.sh <file.sql>
# Optional: REGLI_EXPECTED_PROJECT_REF=<ref> makes the script refuse any other link.
source "$(dirname "$0")/lib.sh"

sql_file="${1:?usage: remote-readonly-query.sh <file.sql>}"
ref_file="$REPO_ROOT/supabase/.temp/project-ref"
[[ -f "$ref_file" ]] || die "application project is not linked"
ref="$(cat "$ref_file")"
if [[ -n "${REGLI_EXPECTED_PROJECT_REF:-}" && "$ref" != "$REGLI_EXPECTED_PROJECT_REF" ]]; then
  die "linked project $ref is not the expected $REGLI_EXPECTED_PROJECT_REF"
fi
# Refuse anything that is not a plain read: no semicolon-separated writes, no DDL.
if grep -qiE '(^|[^a-z_])(insert|update|delete|merge|create|alter|drop|grant|revoke|truncate|comment|copy|call|do|vacuum|reindex|cluster|refresh|lock|notify|listen|set|reset|begin|commit|rollback)[[:space:]]' \
     <(sed -E 's/--.*$//' "$sql_file" | tr 'A-Z' 'a-z' | grep -vE "^[[:space:]]*$" | sed -E "s/'[^']*'//g"); then
  die "$sql_file contains a statement keyword that is not allowed in read-only checks"
fi
log "read-only query against linked project $ref"
cd "$REPO_ROOT"
supabase db query --linked -o json "begin transaction read only; $(cat "$sql_file")" 2>&1 | python3 -I -c '
import sys, json
t = sys.stdin.read()
try:
    d = json.loads(t[t.index("{"):t.rindex("}") + 1])
except Exception:
    sys.stderr.write(t[-800:]); sys.exit(1)
rows = next((x for x in d.values() if isinstance(x, list)), None)
if rows is None:
    sys.stderr.write(t[-800:]); sys.exit(1)
for r in rows:
    print(r.get("k"), "|", r.get("v"))
'
