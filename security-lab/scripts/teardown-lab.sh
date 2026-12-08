#!/usr/bin/env bash
# Stop the lab and delete its volumes. --purge also removes security-lab/.work.
source "$(dirname "$0")/lib.sh"
if docker inspect "$DB_CONTAINER" >/dev/null 2>&1; then
  [[ "$(label "$DB_CONTAINER" com.supabase.cli.project)" == "$LAB_PROJECT" ]] || die "refusing to stop a non-lab container"
  lab_cli stop --no-backup >&2
fi
[[ "${1:-}" == "--purge" ]] && rm -rf "$WORK"
log "lab stopped"
