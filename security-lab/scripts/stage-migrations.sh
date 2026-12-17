# Sourceable helpers for staged (single-migration) deployments.
#
# `supabase db push` applies EVERY pending local migration. When two reviewed migrations are on
# main but must be applied in separate, separately approved steps (2026121701, then 2026121702),
# the push runs from a private staged workdir that contains the repository's migrations except
# the excluded ones. Used by deploy-dtr-db.sh (production) and run-dispatch-timeout.sh (lab,
# which proves that a standard push would apply both and the staged push applies exactly one).

# stage_migrations <src-migrations-dir> <dest-migrations-dir> [excluded-file-name...]
# Copies every *.sql from src except the excluded names (each must exist in src), byte-verified.
stage_migrations() {
  local src="$1" dest="$2" f b x
  shift 2
  [[ -d "$src" ]] || { echo "stage_migrations: no source dir $src" >&2; return 1; }
  for x in "$@"; do
    [[ -f "$src/$x" ]] || { echo "stage_migrations: excluded $x not in $src" >&2; return 1; }
  done
  mkdir -p "$dest"
  [[ -z "$(ls -A "$dest")" ]] || { echo "stage_migrations: $dest is not empty" >&2; return 1; }
  for f in "$src"/*.sql; do
    b="$(basename "$f")"
    for x in "$@"; do [[ "$b" == "$x" ]] && continue 2; done
    cp -p "$f" "$dest/$b"
    cmp -s "$f" "$dest/$b" || { echo "stage_migrations: copy of $b differs" >&2; return 1; }
  done
  for x in "$@"; do
    [[ ! -e "$dest/$x" ]] || { echo "stage_migrations: excluded $x was staged" >&2; return 1; }
  done
}

# dry_run_migrations <file with `supabase db push --dry-run` output>
# Prints the migration file names the push would apply, space separated (empty if up to date).
# Fails if the output also lists seeds or roles, or cannot be parsed.
dry_run_migrations() {
  python3 -I - "$1" <<'PY'
import json, sys
t = open(sys.argv[1]).read()
if '{"upToDate"' in t:
    d = json.loads(t[t.rindex('{"upToDate"'):].splitlines()[0])
    if not d.get("dryRun") or d.get("seeds") or d.get("roles"):
        sys.exit(1)
    names = d.get("migrations") or []
elif "Remote database is up to date" in t or "Local database is up to date" in t:
    names = []
else:
    names = [l.split()[-1] for l in t.splitlines() if l.strip().startswith("•")]
    if not names:
        sys.exit(1)
    if any("seed" in l.lower() and l.strip().startswith("•") for l in t.splitlines()):
        sys.exit(1)
print(" ".join(names))
PY
}
