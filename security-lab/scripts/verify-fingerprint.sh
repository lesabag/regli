#!/usr/bin/env bash
# Security fingerprint (policies, RLS, function ACLs, column/table privileges,
# triggers, default ACLs, check constraints).
#   verify-fingerprint.sh lab              print the lab fingerprint
#   verify-fingerprint.sh remote           print the linked project's fingerprint (read-only)
#   verify-fingerprint.sh diff <a> <b>     diff two saved fingerprints; exit 1 on difference
source "$(dirname "$0")/lib.sh"
case "${1:-}" in
  lab)    assert_lab; lab_psql -F ' | ' <"$LAB_ROOT/sql/fingerprint.sql" ;;
  remote) "$LAB_ROOT/scripts/remote-readonly-query.sh" "$LAB_ROOT/sql/fingerprint.sql" ;;
  diff)   n="$(diff "$2" "$3" | grep -c '^[<>]' || true)"; echo "fingerprint diff lines: $n" >&2
          [[ "$n" == "0" ]] || { diff "$2" "$3"; exit 1; } ;;
  *)      die "usage: verify-fingerprint.sh lab|remote|diff <a> <b>" ;;
esac
