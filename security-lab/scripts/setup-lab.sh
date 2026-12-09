#!/usr/bin/env bash
# Start a fresh, disposable, isolated lab and load the production schema baseline.
#   1. refuse if a lab is already running (teardown first)
#   2. start db/auth/rest/kong only, from security-lab/.work (never the app project)
#   3. containers are created only through scripts/docker-loopback-proxy.py, which pins
#      every published port to 127.0.0.1 at creation; then verify container identity,
#      port mapping, loopback-only bindings and host listeners (no override)
#   4. per-setup instance nonce (security_lab.lab_instance), created by a generated
#      lab-only bootstrap migration so PostgREST can expose it at startup
#   5. restore baseline/schema.sql in one transaction, in the same session as the
#      identity check
#   6. verify isolation (no outbound integrations) and that the restored security
#      fingerprint equals the fingerprint captured with the baseline
source "$(dirname "$0")/lib.sh"

docker info >/dev/null 2>&1 || die "Docker is not running"
if docker inspect "$DB_CONTAINER" >/dev/null 2>&1; then
  die "a lab is already running; run scripts/teardown-lab.sh first (setup always starts fresh)"
fi

assert_private_file "$BASELINE_DIR/schema.sql"
assert_private_file "$BASELINE_DIR/remote-fingerprint.txt"
"$LAB_ROOT/scripts/scan-baseline.sh" "$BASELINE_DIR/schema.sql"

rm -rf "$WORK"
mkdir -p "$WORK/supabase/migrations" "$WORK/logs"
chmod 700 "$WORK"
cp "$LAB_ROOT/lab/config.toml" "$WORK/supabase/config.toml"
assert_not_linked
assert_lab_config

openssl rand -hex 32 >"$WORK/lab-instance"
chmod 600 "$WORK/lab-instance"
instance_migration_sql "$(cat "$WORK/lab-instance")" >"$WORK/supabase/migrations/$INSTANCE_MIGRATION"

log "starting isolated stack ($LAB_PROJECT)"
# The proxy's policy tests (no Docker) must pass before any lab container is created.
node --test --experimental-strip-types "$LAB_ROOT/tests/docker-loopback-proxy.test.ts" >"$WORK/logs/proxy-policy.log" 2>&1 \
  || { tail -20 "$WORK/logs/proxy-policy.log" >&2; die "loopback proxy policy tests failed"; }
start_loopback_proxy
lab_cli_start >"$WORK/logs/start.log" 2>&1 || { tail -20 "$WORK/logs/start.log" >&2; lab_cli stop --no-backup >/dev/null 2>&1; stop_loopback_proxy; die "supabase start failed"; }
stop_loopback_proxy
( assert_containers && assert_loopback_listeners ) || { log "stopping lab: container checks failed"; lab_cli stop --no-backup >/dev/null 2>&1; exit 1; }
echo "select 1;" | { identity_prelude; cat; } | lab_psql >/dev/null || die "instance nonce not present in the lab database"

log "restoring schema baseline (single transaction)"
docker cp "$BASELINE_DIR/schema.sql" "$DB_CONTAINER:/tmp/regli-baseline.sql" >/dev/null
identity_prelude | docker exec -i "$DB_CONTAINER" sh -c 'cat > /tmp/regli-identity.sql'
docker exec "$DB_CONTAINER" psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 -q --single-transaction \
  -f /tmp/regli-identity.sql -f /tmp/regli-baseline.sql >"$WORK/logs/restore.log" 2>&1 \
  || { tail -20 "$WORK/logs/restore.log" >&2; die "baseline restore failed"; }
docker exec "$DB_CONTAINER" rm -f /tmp/regli-baseline.sql /tmp/regli-identity.sql

echo "notify pgrst, 'reload schema';" | lab_psql >/dev/null

iso="$(lab_psql -F ' | ' <"$LAB_ROOT/sql/isolation.sql")"
[[ -z "$iso" ]] || { echo "$iso" >&2; die "lab isolation check failed"; }

lab_psql -F ' | ' <"$LAB_ROOT/sql/fingerprint.sql" >"$WORK/fingerprint-restored.txt"
if ! diff -q "$BASELINE_DIR/remote-fingerprint.txt" "$WORK/fingerprint-restored.txt" >/dev/null; then
  diff "$BASELINE_DIR/remote-fingerprint.txt" "$WORK/fingerprint-restored.txt" | head -20 >&2
  die "restored lab does not reproduce the baseline security fingerprint"
fi

log "lab ready: $(wc -l <"$WORK/fingerprint-restored.txt" | tr -d ' ') fingerprint lines identical to baseline; API $LAB_API_URL"
