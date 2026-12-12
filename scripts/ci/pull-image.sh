#!/usr/bin/env bash
set -euo pipefail

# Docker Hub can answer a pull with a transient 500, 502, 503 or 504 (Build Check run
# 48866587972: "auth.docker.io/token: 500 Internal Server Error"), so retry only those,
# up to three attempts. Every other failure (any 4xx including the 429 rate limit, auth,
# DNS, an unknown tag) fails at once with Docker's own message.
image="$1"
for attempt in 1 2 3; do
	if output="$(docker pull "$image" 2>&1)"; then
		printf '%s\n' "$output"
		exit 0
	fi
	printf '%s\n' "$output" >&2
	if ((attempt == 3)) ||
		! grep -qE '(500 Internal Server Error|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)$' <<<"$output"; then
		exit 1
	fi
	printf 'Retrying docker pull %s after a transient registry error (attempt %d of 3)\n' \
		"$image" "$((attempt + 1))" >&2
	sleep "$((attempt * 2))"
done
