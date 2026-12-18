#!/usr/bin/env bash
# Exact bundled sources (relative-import closure) of ONE Edge Function, with sha256 per file, read
# from git objects at a ref or from a directory (e.g. a `supabase functions download` of production).
#   function-sources.sh <fn> --ref <git-ref> [--check <manifest>]
#   function-sources.sh <fn> --dir <dir containing supabase/functions> [--check <manifest>]
# Remote imports (deno.land std, npm: supabase-js) are listed by their pinned specifier.
# With --dir, files in <dir>/supabase/functions that are NOT in the closure fail the check too (the
# deployed bundle must contain exactly the closure).
set -euo pipefail
FN="${1:?usage: function-sources.sh <fn> --ref <git-ref>|--dir <dir> [--check <manifest>]}"
KIND="${2:?}" SRC="${3:?}"
[[ "$FN" =~ ^[a-z0-9-]+$ ]] || { echo "bad function name" >&2; exit 64; }
case "$KIND" in
  --ref) cd "$(dirname "$0")/../.."; git rev-parse --verify --quiet "$SRC^{commit}" >/dev/null || { echo "unknown ref $SRC" >&2; exit 64; } ;;
  --dir) [[ -d "$SRC/supabase/functions/$FN" ]] || { echo "no $SRC/supabase/functions/$FN" >&2; exit 64; } ;;
  *) echo "usage: function-sources.sh <fn> --ref <git-ref>|--dir <dir> [--check <manifest>]" >&2; exit 64 ;;
esac
gen() {
  python3 -I - "$FN" "$KIND" "$SRC" <<'PY'
import hashlib, os, posixpath, re, subprocess, sys
fn, kind, src = sys.argv[1:4]
def show(path):
    if kind == "--ref":
        r = subprocess.run(["git", "show", f"{src}:{path}"], capture_output=True)
        if r.returncode != 0:
            sys.exit(f"missing at {src}: {path}")
        return r.stdout
    full = os.path.join(src, path)
    if not os.path.isfile(full):
        sys.exit(f"missing in {src}: {path}")
    return open(full, "rb").read()
seen, todo, remote = set(), [f"supabase/functions/{fn}/index.ts"], set()
while todo:
    f = todo.pop()
    if f in seen:
        continue
    seen.add(f)
    text = show(f).decode()
    specs = re.findall(r"""^\s*(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]""", text, re.M)
    specs += re.findall(r"""^\s*import\s*['"]([^'"]+)['"]""", text, re.M)
    specs += re.findall(r"""\bimport\(\s*['"]([^'"]+)['"]\s*\)""", text)
    for spec in specs:
        if spec.startswith("."):
            todo.append(posixpath.normpath(posixpath.join(posixpath.dirname(f), spec)))
        else:
            remote.add(spec)
for f in sorted(seen):
    print(f"{hashlib.sha256(show(f)).hexdigest()}  {f}")
for r in sorted(remote):
    print(f"remote  {r}")
if kind == "--dir":
    present = set()
    for root, _, files in os.walk(os.path.join(src, "supabase", "functions")):
        for name in files:
            present.add(os.path.relpath(os.path.join(root, name), src).replace(os.sep, "/"))
    for extra in sorted(present - seen):
        print(f"EXTRA  {extra}")
PY
}
manifest="$(gen)"
if [[ "${4:-}" == "--check" ]]; then
  diff <(printf '%s\n' "$manifest") "${5:?manifest file}" >&2 || { echo "$FN sources ($KIND $SRC) differ from $5" >&2; exit 1; }
  echo "$FN sources ($KIND $SRC) match $(basename "$5")"
else
  printf '%s\n' "$manifest"
fi
