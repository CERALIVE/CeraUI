#!/usr/bin/env bash
set -euo pipefail
umask 022
[[ -f /run/apt-resume-fixture && -f /.dockerenv ]]
apt --version
flock --version
mountpoint /data/ceralive/apt-archives

mkdir /seed /repo
cd /repo
arch="$(dpkg --print-architecture)"
for version in 1 2; do
	mkdir -p /build/DEBIAN /build/usr/share/ceralive-device
	printf '%s\n' 'Package: ceralive-device' "Version: $version" "Architecture: $arch" \
		'Maintainer: Fixture <test@example.invalid>' 'Installed-Size: 4096' \
		'Description: offline APT evaluation' >/build/DEBIAN/control
	# Distinct, reproducible payloads. Keep archive size independent of compression.
	dd if=/dev/zero bs=1M count=4 status=none | tr '\0' "$version" >/build/usr/share/ceralive-device/payload
	dpkg-deb -Znone --build /build "/seed/ceralive-device_${version}_${arch}.deb"
done
cp /build/usr/share/ceralive-device/payload /seed/expected
mv "/seed/ceralive-device_2_${arch}.deb" .
sha256sum ./*.deb /seed/*.deb /seed/expected
apt-ftparchive packages . >Packages
apt-ftparchive release . >/seed/Release
gpg --batch --pinentry-mode loopback --passphrase '' \
	--quick-generate-key 'APT fixture <test@example.invalid>' ed25519 sign 0
gpg --batch --export >/etc/apt/keyrings/fixture.gpg
gpg --batch --clearsign --output InRelease /seed/Release
printf '%s\n' 'deb [signed-by=/etc/apt/keyrings/fixture.gpg] http://127.0.0.1:8080/ ./' >/etc/apt/sources.list

# Run only the two finished-archive cases against a disposable no-op RECLAIM.
# A setup error, a timeout or just one failing case is not a valid control.
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
cp /fixture/cases.py "$scratch/"
sed '/^def reclaim(/,/^$/c\def reclaim(expected: int = 0) -> None:\n    pass\n' \
	/fixture/fixture.py >"$scratch/fixture.py"
status=0
python3 -Bu "$scratch/cases.py" control >"$scratch/log" 2>&1 || status=$?
sed 's/^/CONTROL /' "$scratch/log"
printf 'CONTROL exit=%s\n' "$status"
[[ $status == 1 ]]
printf '%s\n' 'FAIL device E6: damaged archive survived RECLAIM' \
	'FAIL device E7: URI missing after RECLAIM' >"$scratch/expected"
grep -E '^(PASS|FAIL) ' "$scratch/log" >"$scratch/results"
diff -u "$scratch/expected" "$scratch/results"

python3 -Bu /fixture/cases.py
