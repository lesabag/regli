#!/usr/bin/env bash
# Produce the (gitignored, 0600) schema baseline the lab restores.
#   dump-baseline.sh                     schema-only dump of the LINKED project plus its
#                                        security fingerprint (both read-only on remote)
#   dump-baseline.sh --import <schema.sql> <fingerprint.txt>
#                                        adopt an existing schema dump + matching fingerprint
# Never dumps data. The dump is scanned for sensitive content and rejected on any hit.
source "$(dirname "$0")/lib.sh"

mkdir -p "$BASELINE_DIR"; chmod 700 "$BASELINE_DIR"
tmp="$(mktemp -d "$BASELINE_DIR/.incoming.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

if [[ "${1:-}" == "--import" ]]; then
  [[ -f "${2:-}" && -f "${3:-}" ]] || die "usage: dump-baseline.sh --import <schema.sql> <fingerprint.txt>"
  cp "$2" "$tmp/schema.sql"; cp "$3" "$tmp/remote-fingerprint.txt"
else
  [[ $# -eq 0 ]] || die "unknown arguments"
  log "schema-only dump of the linked project (read-only)"
  ( cd "$REPO_ROOT" && supabase db dump --linked -f "$tmp/schema.sql" ) >&2
  "$LAB_ROOT/scripts/remote-readonly-query.sh" "$LAB_ROOT/sql/fingerprint.sql" >"$tmp/remote-fingerprint.txt"
fi
chmod 600 "$tmp/schema.sql" "$tmp/remote-fingerprint.txt"
"$LAB_ROOT/scripts/scan-baseline.sh" "$tmp/schema.sql"
[[ -s "$tmp/remote-fingerprint.txt" ]] || die "empty fingerprint"
mv "$tmp/schema.sql" "$BASELINE_DIR/schema.sql"
mv "$tmp/remote-fingerprint.txt" "$BASELINE_DIR/remote-fingerprint.txt"
shasum -a 256 "$BASELINE_DIR/schema.sql" "$BASELINE_DIR/remote-fingerprint.txt" | sed "s#$BASELINE_DIR/##" >"$BASELINE_DIR/SHA256SUMS"
chmod 600 "$BASELINE_DIR/SHA256SUMS"
log "baseline stored in $BASELINE_DIR (mode 600)"
