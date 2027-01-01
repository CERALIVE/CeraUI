#!/usr/bin/env bash
set -euo pipefail
umask 022
[[ ${GITHUB_ACTIONS:-} == true && ${APT_RESUME_RUNNER:-} == github-hosted ]] ||
	{ echo 'Real APT evaluation requires a GitHub-hosted runner' >&2; exit 1; }

here="$(cd "$(dirname "$0")" && pwd)/apt-partial-resume"
name="apt-resume-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}-$$"
cleanup() {
	local status=$?
	trap - EXIT
	if docker container inspect "$name" >/dev/null 2>&1; then
		timeout 15 docker rm -fv "$name" || status=1
	fi
	if docker image inspect "$name" >/dev/null 2>&1; then
		timeout 15 docker image rm "$name" || status=1
	fi
	exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Only dependency preparation has a network. No repository files enter the
# build context. Docker's post-invoke hook otherwise removes cached archives.
timeout 180 docker build --pull=false -t "$name" - <<'DOCKERFILE'
FROM debian:trixie
RUN apt-get update && apt-get install -y --no-install-recommends \
      apt-utils gpg gpg-agent python3 util-linux \
    && rm -f /etc/apt/apt.conf.d/docker-clean /etc/apt/sources.list /etc/apt/sources.list.d/* \
    && rm -rf /var/lib/apt/lists/* && touch /run/apt-resume-fixture
DOCKERFILE

# 256 MiB reserve + 4 MiB uncompressed package + 128 KiB headroom.
# One 256 KiB interruption is enough to cross the admission boundary.
timeout --kill-after=10 420 docker run --pull=never --rm --name "$name" \
	--network none --tmpfs /data/ceralive/apt-archives:size=266368k \
	-v "$here:/fixture:ro" -e LC_ALL=C -e DEBIAN_FRONTEND=noninteractive \
	"$name" bash /fixture/run.sh
