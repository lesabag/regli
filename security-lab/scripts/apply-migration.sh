#!/usr/bin/env bash
# Apply one reviewed migration to the LAB with the real migration runner.
#   apply-migration.sh <migration-file-name> [--stage-only]
# The file must be listed (name + sha256) in expected/approved-migrations.sha256 and
# must be byte-identical to supabase/migrations/<name> in the repository.
source "$(dirname "$0")/lib.sh"

name="${1:?usage: apply-migration.sh <migration-file-name> [--stage-only]}"
[[ "$name" =~ ^[0-9]+_[a-z0-9_]+\.sql$ ]] || die "invalid migration name"
src="$REPO_ROOT/supabase/migrations/$name"
want="$(awk -v n="$name" '$2 == n { print $1 }' "$LAB_ROOT/expected/approved-migrations.sha256")"
[[ -n "$want" ]] || die "$name is not an approved lab migration"
have="$(shasum -a 256 "$src" | awk '{print $1}')"
[[ "$have" == "$want" ]] || die "$name checksum $have does not match the approved $want"

assert_lab
dst="$WORK/supabase/migrations/$name"
cp "$src" "$dst"; cmp -s "$src" "$dst" || die "staged copy differs"
# Only approved files may ever be staged in the lab.
for f in "$WORK"/supabase/migrations/*; do
  b="$(basename "$f")"
  if [[ "$b" == "$INSTANCE_MIGRATION" ]]; then
    cmp -s "$f" <(instance_migration_sql "$(nonce)") || die "lab bootstrap migration was modified"
    continue
  fi
  awk -v n="$b" '$2 == n { found = 1 } END { exit !found }' "$LAB_ROOT/expected/approved-migrations.sha256" \
    || die "unapproved file staged in lab migrations: $b"
done
[[ "${2:-}" == "--stage-only" ]] && { log "staged $name"; exit 0; }

identity_prelude | lab_psql >/dev/null   # connection identity, immediately before the write
log "applying $name with: supabase migration up --local"
lab_cli migration up --local
echo "notify pgrst, 'reload schema';" | lab_psql >/dev/null
