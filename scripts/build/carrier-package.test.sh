#!/usr/bin/env bash
set -euo pipefail

# Exercise the real cache writer, restore, archive builder and verifier. Only
# the app build and the unrelated notification renderer are stand-ins.
repo="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"
mkdir -p scripts apps/backend apps/frontend dist
cp -r "$repo"/scripts/{build,carrier-catalog} scripts/
cp -r "$repo/deployment" .
(
    cd "$repo"
    cp --parents apps/backend/src/modules/modems/{provider-apn,provider-catalog-digest}.ts \
        apps/backend/src/modules/system/update-orchestrator/{stored-state-file,strict-authority-json}.ts "$work/"
)
ln -s "$repo/apps/backend/node_modules" apps/backend/node_modules
cp "$repo/package.json" .
export BUILD_ARCH=amd64 BUILD_VERSION=0.0.0 CERAUI_BUILD_ID=fixture-identity
mkdir -p fixture/assets
printf '%s\n' "$CERAUI_BUILD_ID" > fixture/index.html
printf '{"feature":"offline"}\n' > fixture/assets/settings.json
gzip -c fixture/assets/settings.json > fixture/assets/settings.json.gz
bun() {
    case "$1" in
        run)
            [[ "$*" == 'run build' && "$PWD" == "$work/apps/frontend" ]] || exit 81
            cp -r "$work/fixture" "$work/dist/public" ;;
        "$work/scripts/ci/notification-bundle.ts") : ;;
        *) command bun "$@" ;;
    esac
}
export work
export -f bun
# shellcheck source=scripts/build/shared-build-functions.sh
source scripts/build/shared-build-functions.sh

cp scripts/carrier-catalog/sources.lock.json deployment/
mkdir -p deployment/extra deployment/public/assets
cp scripts/carrier-catalog/decisions.json deployment/extra/other.json
cp deployment/carriers/v1.json deployment/public/assets/extra.json
mkdir -p "$BACKEND_CACHE/amd64"
sha256sum deployment/carriers/v1.json | cut -d' ' -f1 > "$BACKEND_CACHE/amd64/ceralive"
get_backend_hash > "$BACKEND_CACHE/amd64/hash.txt"
build_frontend_only

build_archive() {
    bash scripts/build/build-ceraui-system.sh > "$work/build.log" 2>&1
}
build_archive || { tail -30 "$work/build.log"; exit 1; }
grep -Fq 'Frontend cache valid - reusing existing build' "$work/build.log"
mkdir extracted
tar -xzpf dist/compressed/*.tar.gz -C extracted
failed=0
for unexpected in sources.lock.json extra public/assets/extra.json; do
    if [[ -e "extracted/$unexpected" ]]; then
        echo "FAIL: archive includes deployment/$unexpected" >&2
        failed=1
    fi
done
for member in "$repo"/deployment/*; do
    [[ -f "$member" ]] || continue
    cmp "$member" "extracted/${member##*/}"
done
cmp fixture/assets/settings.json extracted/public/assets/settings.json
cmp fixture/assets/settings.json.gz extracted/public/assets/settings.json.gz

# Root postbuild is a separate caller. It must preserve the built frontend.
command bun run postbuild
cmp fixture/assets/settings.json dist/public/assets/settings.json
cmp deployment/carriers/v1.json dist/carriers/v1.json
cmp deployment/carriers/THIRD_PARTY_NOTICES.txt dist/carriers/THIRD_PARTY_NOTICES.txt
[[ ! -e dist/public/assets/extra.json && ! -e dist/sources.lock.json && ! -e dist/extra ]]

# Use an older directory with a different digest and a brand new asset name.
jq -c 'del(.entries["26221"])' deployment/carriers/v1.json > stale.json
gzip -c stale.json > stale.json.gz
for suffix in '' .gz; do
    asset="$FRONTEND_CACHE/public/assets/apn-examples.json$suffix"
    cp "stale.json$suffix" "$asset"
    if build_archive; then
        echo "FAIL: accepted stale cached asset ${asset##*/}" >&2
        failed=1
    else
        grep -Fq 'Frontend cache content mismatch' "$work/build.log" || {
            tail -30 "$work/build.log"; exit 1;
        }
        [[ -z "$(find dist -name '*.tar.gz' -print)" ]]
    fi
    rm "$asset"
done

# Staging must also refuse a misplaced directory from the original frontend
# output, not only files added after caching. The filename is not the contract.
for payload in stale.json stale.json.gz scripts/carrier-catalog/decisions.json; do
    cp "$payload" fixture/assets/renamed.data
    rm -rf dist/public
    cp -r fixture dist/public
    cp "$BACKEND_CACHE/amd64/ceralive" dist/ceralive
    if bash scripts/build/stage-carriers.sh "$work/stage" > "$work/stage.log" 2>&1; then
        echo "FAIL: accepted misplaced $payload at staging" >&2
        failed=1
    else
        grep -Fq 'Carrier material in frontend' "$work/stage.log" || {
            tail -30 "$work/stage.log"; exit 1;
        }
    fi
done

# An exact cache receipt proves nothing about what the first build emitted.
# Reject both that original output and its untouched cache on the next build.
rm fixture/assets/renamed.data
for form in plain gzip; do
    rm -f "$FRONTEND_CACHE/hash.txt"
    if [[ "$form" == plain ]]; then
        cp scripts/carrier-catalog/generate.py fixture/assets/generate.py
    else
        gzip -c scripts/carrier-catalog/prefetch.py > fixture/assets/other.dat
    fi
    for path in 'Frontend changes detected' 'Frontend cache valid - reusing existing build'; do
        if build_archive; then
            echo "FAIL: shipped $form carrier tool ($path)" >&2
            tar -tzf dist/compressed/*.tar.gz | grep -E 'generate.py|other.dat'
            failed=1
        else
            grep -Fq 'Carrier material in frontend' "$work/build.log" || {
                tail -30 "$work/build.log"; exit 1;
            }
            [[ -z "$(find dist -name '*.tar.gz' -print)" ]]
        fi
        grep -Fq "$path" "$work/build.log"
        hash_frontend_output "$FRONTEND_CACHE/public" | cmp - "$FRONTEND_CACHE/output.sha256"
    done
    if command bun run postbuild > "$work/postbuild.log" 2>&1; then
        echo "FAIL: postbuild accepted $form carrier tool" >&2
        failed=1
    else
        grep -Fq 'Carrier material in frontend' "$work/postbuild.log" || {
            tail -30 "$work/postbuild.log"; exit 1;
        }
    fi
    rm -f fixture/assets/generate.py fixture/assets/other.dat
done
exit "$failed"
