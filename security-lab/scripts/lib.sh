# Shared safety helpers for the Regli security lab. Sourced by the other scripts.
# Every helper fails closed: any unexpected state aborts the calling script.
# shellcheck shell=bash

set -euo pipefail
umask 077

LAB_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
REPO_ROOT="$(cd "$LAB_ROOT/.." && pwd -P)"
WORK="$LAB_ROOT/.work"
# Baselines: "baseline" = Hotfix A pre-fix production schema (preserved);
# "baseline-c0" = post-Hotfix-A production schema used for Hotfix C0.
LAB_BASELINE="${REGLI_SECURITY_LAB_BASELINE:-baseline}"
[[ "$LAB_BASELINE" == "baseline" || "$LAB_BASELINE" == "baseline-c0" ]] || { echo "security-lab: ABORT: unknown baseline $LAB_BASELINE" >&2; exit 1; }
BASELINE_DIR="$LAB_ROOT/$LAB_BASELINE"

LAB_PROJECT="regli-security-lab"
DB_CONTAINER="supabase_db_${LAB_PROJECT}"
KONG_CONTAINER="supabase_kong_${LAB_PROJECT}"
LAB_NETWORK="supabase_network_${LAB_PROJECT}"
# Realtime is off unless REGLI_SECURITY_LAB_REALTIME=1 (Hotfix C1b Realtime RLS tests); it then
# uses the reviewed lab/config.realtime.toml (identical except [realtime] enabled = true) and the
# realtime container joins the expected set. It publishes no host port (reached through kong).
case "${REGLI_SECURITY_LAB_REALTIME:-0}" in
  0) LAB_CONFIG="$LAB_ROOT/lab/config.toml"
     LAB_CONTAINERS="supabase_auth_${LAB_PROJECT} supabase_db_${LAB_PROJECT} supabase_kong_${LAB_PROJECT} supabase_rest_${LAB_PROJECT}" ;;
  1) LAB_CONFIG="$LAB_ROOT/lab/config.realtime.toml"
     LAB_CONTAINERS="supabase_auth_${LAB_PROJECT} supabase_db_${LAB_PROJECT} supabase_kong_${LAB_PROJECT} supabase_realtime_${LAB_PROJECT} supabase_rest_${LAB_PROJECT}" ;;
  *) echo "security-lab: ABORT: REGLI_SECURITY_LAB_REALTIME must be 0 or 1" >&2; exit 1 ;;
esac
LAB_API_URL="http://127.0.0.1:55321"
LAB_API_PORT="55321"
LAB_DB_PORT="55322"

die() { echo "security-lab: ABORT: $*" >&2; exit 1; }
log() { echo "security-lab: $*" >&2; }

# Minimal environment for child processes: nothing that could carry production
# credentials or point a client at a remote project.
scrubbed() {
  env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" \
    ${DOCKER_HOST:+DOCKER_HOST="$DOCKER_HOST"} ${DOCKER_CONTEXT:+DOCKER_CONTEXT="$DOCKER_CONTEXT"} \
    ${DOCKER_CONFIG:+DOCKER_CONFIG="$DOCKER_CONFIG"} "$@"
}

lab_cli() { scrubbed supabase --workdir "$WORK" "$@"; }

# ---------------------------------------------------------------------------
# Loopback-only container creation (see README "Network exposure").
# The CLI publishes ports with an empty host IP, which Docker Desktop binds on every
# interface. `supabase start` therefore talks to Docker only through
# docker-loopback-proxy.py, which pins every binding to 127.0.0.1 in the create request
# itself and rejects anything else. There is no override.
# ---------------------------------------------------------------------------
PROXY_DIR="$WORK/docker-proxy"
PROXY_SOCK="$PROXY_DIR/docker.sock"
PROXY_PID="$PROXY_DIR/proxy.pid"

upstream_docker_socket() {
  [[ -z "${DOCKER_HOST:-}" ]] || die "DOCKER_HOST is set; unset it (the lab resolves the Docker socket from the active context)"
  local h; h="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null)" || die "cannot resolve the Docker context"
  [[ "$h" == unix://* ]] || die "Docker endpoint is not a local unix socket: $h"
  echo "${h#unix://}"
}

start_loopback_proxy() {
  local upstream; upstream="$(upstream_docker_socket)"
  [[ -S "$upstream" ]] || die "Docker socket not found"
  mkdir -p "$PROXY_DIR"; chmod 700 "$PROXY_DIR"
  python3 -I -B "$LAB_ROOT/scripts/docker-loopback-proxy.py" "$PROXY_SOCK" "$upstream" 2>>"$WORK/logs/docker-proxy.log" &
  echo $! >"$PROXY_PID"
  local i; for i in $(seq 1 50); do [[ -S "$PROXY_SOCK" ]] && break; sleep 0.1; done
  [[ -S "$PROXY_SOCK" ]] || die "loopback proxy did not start"
  [[ "$(file_mode "$PROXY_SOCK")" == "600" ]] || die "loopback proxy socket is not 0600"
  # Self-test before the lab may use it: a wildcard binding must be refused.
  local probe
  probe="$(curl -s --unix-socket "$PROXY_SOCK" -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
    -d '{"Image":"security-lab-proxy-selftest","HostConfig":{"PortBindings":{"1/tcp":[{"HostIp":"0.0.0.0","HostPort":"1"}]}}}' \
    'http://docker/containers/create?name=security-lab-proxy-selftest')"
  [[ "$probe" == "403" ]] || { stop_loopback_proxy; die "loopback proxy self-test failed (HTTP $probe)"; }
}

stop_loopback_proxy() {
  if [[ -f "$PROXY_PID" ]]; then
    kill "$(cat "$PROXY_PID")" 2>/dev/null || true
    rm -f "$PROXY_PID"
  fi
  rm -f "$PROXY_SOCK"
}

# `supabase start` only through the proxy.
lab_cli_start() {
  [[ -S "$PROXY_SOCK" ]] || die "loopback proxy is not running"
  DOCKER_HOST="unix://$PROXY_SOCK" lab_cli start "$@"
}

# Host-level proof: every listener on a lab port is bound to loopback only.
assert_loopback_listeners() {
  local port addrs
  for port in "$LAB_API_PORT" "$LAB_DB_PORT"; do
    addrs="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null | awk 'NR>1 {print $9}' | sort -u | tr '\n' ' ')"
    [[ -n "$addrs" ]] || die "no listener on lab port $port"
    for a in $addrs; do
      [[ "$a" == "127.0.0.1:$port" ]] || die "lab port $port is listening on $a (must be 127.0.0.1 only)"
    done
  done
}

file_mode() { stat -f '%Lp' "$1" 2>/dev/null || stat -c '%a' "$1"; }

assert_private_file() {
  [[ -f "$1" ]] || die "missing file: $1"
  local m; m="$(file_mode "$1")"
  [[ "$m" == "600" || "$m" == "400" ]] || die "insecure permissions $m on $1 (expected 600)"
}

assert_not_linked() {
  local t="$WORK/supabase/.temp"
  for f in project-ref pooler-url linked-project.json; do
    [[ ! -e "$t/$f" ]] || die "lab workdir is linked to a remote project ($t/$f exists)"
  done
  [[ "$WORK" != "$REPO_ROOT" && "$WORK/supabase" != "$REPO_ROOT/supabase" ]] || die "workdir is the application project"
}

assert_lab_config() {
  cmp -s "$LAB_CONFIG" "$WORK/supabase/config.toml" \
    || die "workdir config differs from the reviewed $(basename "$LAB_CONFIG")"
  grep -q '^project_id = "regli-security-lab"$' "$WORK/supabase/config.toml" || die "unexpected project_id"
}

label() { docker inspect -f "{{ index .Config.Labels \"$2\" }}" "$1" 2>/dev/null || true; }
host_port() { docker inspect -f "{{ (index (index .NetworkSettings.Ports \"$2\") 0).HostPort }}" "$1" 2>/dev/null || true; }

assert_containers() {
  local c
  for c in "$DB_CONTAINER" "$KONG_CONTAINER"; do
    [[ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" == "true" ]] || die "container $c is not running"
    [[ "$(label "$c" com.supabase.cli.project)" == "$LAB_PROJECT" ]] || die "container $c belongs to another project"
    [[ "$(label "$c" com.supabase.cli.workdir)" == "$WORK" ]] || die "container $c was started from another workdir"
  done
  [[ "$(host_port "$KONG_CONTAINER" 8000/tcp)" == "$LAB_API_PORT" ]] || die "API port mapping is not $LAB_API_PORT"
  [[ "$(host_port "$DB_CONTAINER" 5432/tcp)" == "$LAB_DB_PORT" ]] || die "DB port mapping is not $LAB_DB_PORT"
  # Every published port of every lab container must be bound to 127.0.0.1 only.
  local ips
  for c in $LAB_CONTAINERS; do
    ips="$(docker inspect -f '{{range $p, $b := .NetworkSettings.Ports}}{{range $b}}{{.HostIp}} {{end}}{{end}}' "$c")"
    for ip in $ips; do
      [[ "$ip" == "127.0.0.1" ]] && continue
      die "$c publishes a port on ${ip:-all interfaces} (must be 127.0.0.1; see README \"Network exposure\")"
    done
  done
  local names
  names="$(docker ps -a --filter "label=com.supabase.cli.project=$LAB_PROJECT" --format '{{.Names}}' | sort | tr '\n' ' ')"
  [[ "$names" == "$LAB_CONTAINERS " ]] || die "unexpected containers in the lab project: $names"
}



assert_lab() { assert_not_linked; assert_lab_config; assert_containers; }

# psql inside the lab DB container. SQL on stdin. Extra args are passed to psql.
lab_psql() {
  docker exec -i "$DB_CONTAINER" psql -X -U "${LAB_PSQL_USER:-postgres}" -d postgres -v ON_ERROR_STOP=1 -At "$@"
}

nonce() { assert_private_file "$WORK/lab-instance"; cat "$WORK/lab-instance"; }

INSTANCE_MIGRATION="00000000000000_security_lab_instance.sql"

# Lab-only bootstrap migration carrying the per-setup nonce. Applied by
# `supabase start` before PostgREST loads its schema cache (PostgREST refuses to
# start if an exposed schema is missing). Not part of the application schema.
instance_migration_sql() {
  local n="$1"
  [[ "$n" =~ ^[0-9a-f]{64}$ ]] || die "malformed lab nonce"
  cat <<SQL
-- security-lab instance identity (generated by setup-lab.sh; lab only)
create schema security_lab;
revoke all on schema security_lab from public;
create table security_lab.lab_instance (nonce text primary key, created_at timestamptz not null default now());
alter table security_lab.lab_instance enable row level security;
revoke all on security_lab.lab_instance from public, anon, authenticated;
grant usage on schema security_lab to service_role;
grant select on security_lab.lab_instance to service_role;
insert into security_lab.lab_instance (nonce) values ('$n');
SQL
}

# SQL that aborts the session unless it is connected to this lab instance.
identity_prelude() {
  local n; n="$(nonce)"
  [[ "$n" =~ ^[0-9a-f]{64}$ ]] || die "malformed lab nonce"
  cat <<SQL
do \$\$ begin
  if to_regclass('security_lab.lab_instance') is null
     or (select count(*) from security_lab.lab_instance) <> 1
     or (select nonce from security_lab.lab_instance) <> '$n' then
    raise exception 'security-lab: database identity check failed';
  end if;
end \$\$;
SQL
}

# Run SQL (stdin) as a write, in the same session as the identity check.
lab_write() {
  assert_lab
  { identity_prelude; cat; } | lab_psql "$@"
}
