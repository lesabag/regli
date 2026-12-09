#!/usr/bin/env bash
# Print the exact bundled sources (relative-import closure) of the four Hotfix C0 Edge
# Functions at a git ref, with sha256 per file, read from git objects (not the work tree).
#   c0-release-sources.sh <git-ref>                       print the manifest
#   c0-release-sources.sh <git-ref> --check <manifest>    exit 1 unless it equals <manifest>
# Remote imports (deno.land std, esm.sh supabase-js / stripe) are pinned by URL in the sources.
set -euo pipefail
REF="${1:?usage: c0-release-sources.sh <git-ref> [--check <manifest>]}"
cd "$(dirname "$0")/../.."
git rev-parse --verify "$REF^{commit}" >/dev/null
gen() {
  python3 -I - "$REF" <<'PY'
import posixpath, re, subprocess, sys, hashlib
ref = sys.argv[1]
def show(path):
    r = subprocess.run(["git", "show", f"{ref}:{path}"], capture_output=True)
    if r.returncode != 0:
        sys.exit(f"missing at {ref}: {path}")
    return r.stdout
for fn in ["advance-dispatch", "generate-recurring-bookings", "run-scheduled-dispatch", "start-dispatch"]:
    seen, todo, remote = set(), [f"supabase/functions/{fn}/index.ts"], set()
    while todo:
        f = todo.pop()
        if f in seen:
            continue
        seen.add(f)
        src = show(f).decode()
        specs = re.findall(r"""^\s*(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]""", src, re.M)
        specs += re.findall(r"""^\s*import\s*['"]([^'"]+)['"]""", src, re.M)
        specs += re.findall(r"""\bimport\(\s*['"]([^'"]+)['"]\s*\)""", src)
        for spec in specs:
            if spec.startswith("."):
                todo.append(posixpath.normpath(posixpath.join(posixpath.dirname(f), spec)))
            else:
                remote.add(spec)
    for f in sorted(seen):
        print(f"{fn}  {hashlib.sha256(show(f)).hexdigest()}  {f}")
    for r in sorted(remote):
        print(f"{fn}  remote  {r}")
PY
}
manifest="$(gen)"
if [[ "${2:-}" == "--check" ]]; then
  diff <(printf '%s\n' "$manifest") "${3:?manifest file}" && echo "release sources at $REF match ${3}"
else
  printf '%s\n' "$manifest"
fi
