#!/usr/bin/env bash
set -euo pipefail

# Deployment is an input directory, not an inventory of release artifacts.
# Neither a new directory nor a loose file may overlay the built SPA or binary.
target="${1:?missing deployment target}"
members=(
    98-ceralive-audio.rules
    99-ceralive-check-usb-devices.rules
    ceralive-addon-reconciler.service
    ceralive-nbd-release
    ceralive-os-stage-guard
    ceralive-update-recover
    ceralive.service
    ceralive.socket
    config.json
    override-ceralive.sh
    reset-to-default.sh
)

# The ordinary dist mirror includes the carrier pair. Packages instead use
# stage-carriers.sh to install and verify it at its final paths.
if [[ "$target" == dist ]]; then
    members+=(carriers/v1.json carriers/THIRD_PARTY_NOTICES.txt)
    mkdir -p dist/carriers
fi
for member in "${members[@]}"; do
    source_file="deployment/$member"
    [[ -f "$source_file" && ! -L "$source_file" ]] || {
        echo "Expected regular deployment member: $source_file" >&2
        exit 1
    }
    cp -T "$source_file" "$target/$member"
done
