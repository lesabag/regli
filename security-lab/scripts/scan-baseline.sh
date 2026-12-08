#!/usr/bin/env bash
# Fail-closed scan of a schema-only dump before it is used or kept on disk.
# Prints only pattern names and counts, never matching text.
source "$(dirname "$0")/lib.sh"

f="${1:?usage: scan-baseline.sh <schema.sql>}"
[[ -s "$f" ]] || die "empty or missing dump: $f"

bad=0
check() { # name regex
  local n; n="$(grep -cE -e "$2" "$f" || true)"
  if [[ "$n" != "0" ]]; then echo "  $1: $n" >&2; bad=1; fi
}
check "data statements (INSERT/COPY)"   '^(INSERT INTO|COPY [^ ]+ .*FROM stdin)'
check "Stripe secret/restricted keys"   '(sk|rk)_(live|test)_[A-Za-z0-9]{8,}'
check "Stripe webhook secrets"          'whsec_[A-Za-z0-9]{8,}'
check "JWTs"                            'eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}'
check "Supabase secret keys"            'sb_secret_[A-Za-z0-9_-]{8,}'
check "PEM private keys"                '-----BEGIN [A-Z ]*PRIVATE KEY-----'
check "URLs with credentials"           '[a-z]+://[^/ :@]+:[^/ @]+@'
check "AWS access keys"                 'AKIA[0-9A-Z]{16}'
check "role/user creation"              '^(CREATE|ALTER) (ROLE|USER) '
[[ "$bad" == "0" ]] || die "baseline dump failed the sensitive-content scan (counts above)"
echo "security-lab: baseline scan passed ($(wc -l <"$f" | tr -d ' ') lines, schema only)" >&2
