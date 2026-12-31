#!/usr/bin/env bash
# Build a self-contained runner bundle: dist + production node_modules.
# Output: apps/runner/bundle/brigade-runner.tgz, served by the API at /runner/bundle.tgz.
set -euo pipefail
cd "$(dirname "$0")/.."
# A clean environment: nested pnpm commands misbehave under `pnpm run`.
PNPM() { env -i PATH="$PATH" HOME="$HOME" pnpm "$@"; }
# A fixed folder, not mktemp's: pnpm writes it into the shims in node_modules/.bin.
OUT=/tmp/brigade-runner-bundle
rm -rf "$OUT" && mkdir -p "$OUT"
# Run quietly, but show the output of a step that fails.
quiet() {
  "$@" >"$OUT/log" 2>&1 || { cat "$OUT/log" >&2; rm -rf "$OUT"; exit 1; }
}
quiet PNPM --filter @brigade/contracts build
quiet PNPM --filter @brigade/runner build
quiet PNPM --filter @brigade/runner --prod deploy "$OUT/runner"
# .modules.yaml is pnpm's record of the install, with its time and this machine's store path.
rm -rf "$OUT/runner/src" "$OUT/runner/tsconfig.json" "$OUT/runner/scripts" "$OUT/runner/node_modules/.modules.yaml"
# Windows creates no symbolic links without Developer Mode or an administrator, so its installer
# (install.ps1) extracts the bundle without pnpm's links and makes a junction for each, from
# this list: one "path<TAB>target" line per link, both relative to runner/ (all link folders).
# The package's own pnpm junction can still point at this checkout. Only the
# package's exact self-link maps to the installed root. Every other link must
# resolve to a directory already present inside the deployed runner.
SOURCE_RUNNER=$(realpath -e .)
(cd "$OUT/runner" && root=$(realpath -e .) && find . -type l | LC_ALL=C sort | while IFS= read -r link; do
  [ -d "$link" ] || { echo "$link: expected a runner directory" >&2; exit 1; }
  target=$(realpath -e "$link")
  if [ "$link" = "./node_modules/.pnpm/node_modules/@brigade/runner" ] && [ "$target" = "$SOURCE_RUNNER" ]; then
    [ -f ./dist/index.js ] && [ -f ./package.json ] || { echo "Incomplete runner package" >&2; exit 1; }
    target=$root
  fi
  case "$target" in
    "$root"|"$root"/*) ;;
    *) echo "$link: target outside the runner package" >&2; exit 1 ;;
  esac
  relative=$(realpath --relative-to="$(dirname "$link")" "$target")
  printf '%s\t%s\n' "${link#./}" "$relative"
done) >"$OUT/runner/.symlinks"
mkdir -p bundle
if tar --version 2>/dev/null | grep -q 'GNU tar'; then
  # The same files give the same bundle, so runners update only when the runner changed
  # (each deploy of the API offers its bundle by SHA-256).
  tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - -C "$OUT" runner |
    gzip -n >bundle/brigade-runner.tgz
else
  COPYFILE_DISABLE=1 tar --no-xattrs -czf bundle/brigade-runner.tgz -C "$OUT" runner
fi
rm -rf "$OUT"
ls -la bundle/brigade-runner.tgz
# The API serves it as a Worker asset, and Workers take none past 25 MiB: a bigger bundle fails the
# API's deploy (it did with agent-desktop's binaries in it, which runners now download instead).
SIZE=$(wc -c <bundle/brigade-runner.tgz)
if [ "$SIZE" -gt $((24 * 1024 * 1024)) ]; then
  echo "The runner bundle is $SIZE bytes: past 24 MiB, near the 25 MiB a Worker asset may be" >&2
  exit 1
fi
