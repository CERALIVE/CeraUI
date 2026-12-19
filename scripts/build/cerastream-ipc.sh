#!/usr/bin/env bash

ipc_dependency() {
    local match major count=0
    local declaration="^export const PROTOCOL_VERSION = ['\"]cerastream-ipc/([0-9]+)['\"]"
    while IFS= read -r match || [[ -n $match ]]; do
        if [[ $match =~ $declaration ]]; then
            major=${BASH_REMATCH[1]}
            count=$((count + 1))
        fi
    done < "$1" || return 1
    [[ $count == 1 ]] || return 1
    printf 'cerastream-ipc-%s\n' "$major"
}

has_ipc_dependency() {
    awk -v expected="$1" -v RS=',' '{
        gsub(/^[[:space:]]+|[[:space:]]+$/, "")
        if ($0 == expected) found = 1
    } END { exit !found }' <<< "$2"
}
