#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
source scripts/build/cerastream-ipc.sh
expected=$(ipc_dependency packages/cerastream/src/constants.ts)
[[ $expected == cerastream-ipc-1 ]]
file=$(mktemp)
trap 'rm -f "$file"' EXIT
printf '%s\n' '// cerastream-ipc/1' > "$file"
if ipc_dependency "$file"; then exit 1; fi
printf '%s\n' 'export const PROTOCOL_VERSION = "cerastream-ipc/1";' 'export const PROTOCOL_VERSION = "cerastream-ipc/2";' > "$file"
if ipc_dependency "$file"; then exit 1; fi
has_ipc_dependency "$expected" 'systemd (>= 257),  cerastream-ipc-1 , bash'
for invalid in 'systemd, bash' 'systemd, cerastream-ipc-10'; do
    if has_ipc_dependency "$expected" "$invalid"; then exit 1; fi
done
echo 'IPC dependency contract passed'
