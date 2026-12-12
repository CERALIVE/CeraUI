#!/usr/bin/env bash
set -euo pipefail

# Docker Hub can answer a pull with a transient 500, 502, 503 or 504 (Build Check run
# 48866587972: "auth.docker.io/token: 500 Internal Server Error"), so retry only those,
# up to three attempts. Every other failure (any 4xx including the 429 rate limit, auth,
# DNS, an unknown tag) fails at once with Docker's own message and exit status.
image="$1"
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
for attempt in 1 2 3; do
	# tee streams the pull into the job log while it runs, so a hung pull still shows its
	# progress, and keeps a copy to match; PIPESTATUS[0] is docker's status, never tee's.
	status=0
	docker pull "$image" 2>&1 | tee "$log" >&2 || status="${PIPESTATUS[0]}"
	if ((status == 0)); then
		exit 0
	fi
	# Retry only on a line ending in Docker's ": <code> <reason>" status, not on a 5xx
	# number or phrase elsewhere in the output.
	if ((attempt == 3)) ||
		! grep -qE ': (500 Internal Server Error|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)$' "$log"; then
		exit "$status"
	fi
	printf 'Retrying docker pull %s after a transient registry error (attempt %d of 3)\n' \
		"$image" "$((attempt + 1))" >&2
	sleep "$((attempt * 2))"
done
