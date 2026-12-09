#!/usr/bin/env bash
# Stop the lab and delete its volumes. --purge also removes security-lab/.work.
source "$(dirname "$0")/lib.sh"
if docker inspect "$DB_CONTAINER" >/dev/null 2>&1; then
  [[ "$(label "$DB_CONTAINER" com.supabase.cli.project)" == "$LAB_PROJECT" ]] || die "refusing to stop a non-lab container"
  lab_cli stop --no-backup >&2
fi
if docker network inspect "$LAB_NETWORK" >/dev/null 2>&1; then
  [[ "$(docker network inspect -f '{{ index .Labels "com.supabase.cli.project" }}' "$LAB_NETWORK")" == "$LAB_PROJECT" ]] \
    || die "refusing to remove a non-lab network"
  docker network rm "$LAB_NETWORK" >/dev/null
fi
stop_loopback_proxy
[[ "${1:-}" == "--purge" ]] && rm -rf "$WORK"
log "lab stopped"
