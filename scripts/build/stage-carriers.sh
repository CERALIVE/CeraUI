#!/usr/bin/env bash
set -euo pipefail

# Both builders start with an empty package tree. Never ship dist/carriers,
# which is a deployment mirror, not the approved payload.
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
stage="${1:?missing package root}"
source_dir="$root/deployment/carriers"
if [[ ! -f "$source_dir/v1.json" || ! -f "$source_dir/THIRD_PARTY_NOTICES.txt" ]]; then
    echo 'Missing regular carrier payload' >&2
    exit 1
fi
# Unlike GNU install, uutils install -D applies the umask to new parent
# directories. Both builders need 0755 directories before verification.
umask 022
install -Dm0644 -T "$source_dir/v1.json" "$stage/usr/share/ceralive/carriers/v1.json"
install -Dm0644 -T "$source_dir/THIRD_PARTY_NOTICES.txt" \
    "$stage/usr/share/doc/ceralive-device/carriers/THIRD_PARTY_NOTICES.txt"
bun "$root/scripts/carrier-catalog/verify.ts" --staged "$stage" --public dist/public
# Input hashes alone do not prove that a restored binary belongs to this catalog.
digest="$(sha256sum "$source_dir/v1.json")"
LC_ALL=C grep -aFq -- "${digest%% *}" dist/ceralive || {
    echo 'Backend binary lacks the reviewed carrier digest' >&2
    exit 1
}
