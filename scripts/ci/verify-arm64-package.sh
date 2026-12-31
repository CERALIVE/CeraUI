#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C NO_COLOR=1

regular() {
  [[ -f "$1" && ! -L "$1" ]] || { echo "Expected regular non-symlink: $1" >&2; exit 1; }
}

log=$(mktemp)
trap 'rm -f "$log"' EXIT
BUILD_ARCH=arm64 bun run build 2>&1 | tee "$log"
grep -Eq 'Production notification guard: [1-9][0-9]* keys, [1-9][0-9]* locales, 0 failures' "$log"

regular dist/ceralive
regular dist/public/index.html
test -s dist/public/index.html
test -x dist/ceralive || { echo 'Expected executable: dist/ceralive' >&2; exit 1; }
header=$(readelf -h dist/ceralive)
grep -E 'Class:[[:space:]]+ELF64$' <<< "$header"
grep -E 'Data:.*little endian$' <<< "$header"
grep -E 'Machine:[[:space:]]+AArch64$' <<< "$header"
sha256sum dist/ceralive dist/public/index.html
for source in deployment/*; do
  target="dist/${source##*/}"
  if [[ "$source" == deployment/carriers ]]; then
    for dir in "$source" "$target"; do
      [[ -d "$dir" && ! -L "$dir" ]]
      [[ "$(find "$dir" -mindepth 1 -printf '%P\n' | sort)" == $'THIRD_PARTY_NOTICES.txt\nv1.json' ]]
    done
    for name in THIRD_PARTY_NOTICES.txt v1.json; do
      regular "$source/$name"
      regular "$target/$name"
      cmp "$source/$name" "$target/$name"
      sha256sum "$target/$name"
    done
    continue
  fi
  regular "$source"
  regular "$target"
  cmp "$source" "$target"
  sha256sum "$target"
done

entry=$(
  cd apps/frontend/src/lib/components/ui/sonner
  node --input-type=module -e 'import { fileURLToPath } from "node:url";
    console.log(fileURLToPath(import.meta.resolve("svelte-sonner")))'
)
renderer=$(dirname "$entry")
sha256sum "${renderer%/*}/package.json" "$entry" "$renderer/Toast.svelte" "$renderer/Toaster.svelte"

modules=$(jq -er '.moduleNamespaces | objects | keys[]' packages/i18n/generated/chunk-plan.json)
count=0
while read -r key; do
  message="packages/i18n/src/paraglide/messages/$key.js"
  regular "$message"
  test -s "$message"
  ((count += 1))
done <<< "$modules"
test "$count" -gt 0
echo "Catalog modules verified: $count"

bun run --filter @ceraui/srtla-send test -- --reporter=junit --reporter-outfile=sender-junit.xml
test -s packages/srtla-send/sender-junit.xml
cat packages/srtla-send/sender-junit.xml
