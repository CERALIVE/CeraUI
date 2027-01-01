# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Maintainer only: python3 -B scripts/carrier-catalog/prefetch.py --locked [--offline]."""

import argparse
import base64
import binascii
import hashlib
import http.client
import json
import os
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
from collections.abc import Iterator, Mapping, Sequence
from contextlib import closing, contextmanager
from pathlib import Path
from types import FrameType
from typing import BinaryIO, Final
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]
# Review the entire source set, including channel, evidence and tool pins, together.
# A candidate lock is never accepted just because its own hashes agree.
LOCK_SHA256 = "4b7a02ea298a245c5070b216f3ce4b5b8175cf735a2130293b3eb3db08869008"
LIMIT: Final = 4 * 1024 * 1024
XML_LIMIT: Final = 2 * 1024 * 1024
HOSTS: Final = {"android.googlesource.com", "chromium.googlesource.com", "deb.debian.org"}
SOURCES: Final = {
    "baseline",
    "debian",
    "apns",
    "ids",
    "idproto",
    "operators",
    "opproto",
    "bp",
    "bsd",
}
XML: Final = "usr/share/mobile-broadband-provider-info/serviceproviders.xml"
COPYRIGHT: Final = "usr/share/doc/mobile-broadband-provider-info/copyright"


class Rejected(Exception):
    """An input or its provenance could not be verified."""


def expired(_number: int, _frame: FrameType | None) -> None:
    raise TimeoutError("30 second deadline exceeded")


@contextmanager
def deadline() -> Iterator[None]:
    """Bound total elapsed time, including DNS, slow reads and archive pipes."""
    previous = signal.signal(signal.SIGALRM, expired)
    try:
        signal.alarm(30)
        yield
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)


def verify(data: bytes, digest: str, limit: int = LIMIT) -> bytes:
    if len(data) > limit:
        raise Rejected("input exceeds size limit")
    if hashlib.sha256(data).hexdigest() != digest:
        raise Rejected(f"digest mismatch: expected {digest}")
    return data


def checked_file(path: Path, digest: str, limit: int = LIMIT) -> bytes:
    if not stat.S_ISREG(path.lstat().st_mode):
        raise Rejected(f"expected regular file: {path.name}")
    with path.open("rb") as source:
        return verify(source.read(limit + 1), digest, limit)


def download(url: str) -> bytes:
    target = urlsplit(url)
    if target.scheme != "https" or target.netloc not in HOSTS or target.fragment:
        raise Rejected("unexpected source URL")
    with deadline(), closing(http.client.HTTPSConnection(target.netloc, timeout=30)) as conn:
        conn.request("GET", target.path + ("?" + target.query if target.query else ""))
        response = conn.getresponse()
        if response.status != 200:
            raise Rejected(f"HTTP {response.status} from {target.netloc}")
        length = response.getheader("Content-Length")
        body = response.read(LIMIT + 1)
        if len(body) > LIMIT or (length is not None and length != str(len(body))):
            raise Rejected("invalid response size")
    if target.netloc == "deb.debian.org":
        return body
    try:
        data = base64.b64decode(body, validate=True)
    except binascii.Error as exc:
        raise Rejected("invalid Gitiles base64") from exc
    if base64.b64encode(data) != body:
        raise Rejected("noncanonical Gitiles base64")
    return data


def members(stream: BinaryIO, expected: Mapping[str, str]) -> Mapping[str, bytes]:
    found = {}
    with tarfile.open(fileobj=stream, mode="r|") as archive:
        for member in archive:
            name = member.name.removeprefix("./")
            if name not in expected:
                continue
            if name in found or not member.isfile() or member.issparse():
                raise Rejected("expected unique regular package member")
            limit = XML_LIMIT if name == XML else LIMIT
            if not 0 < member.size <= limit:
                raise Rejected("invalid package member size")
            source = archive.extractfile(member)
            if source is None:
                raise Rejected("missing member data")
            with source:
                found[name] = verify(source.read(limit + 1), expected[name], limit)
    if found.keys() != expected.keys():
        raise Rejected("missing package member")
    return found


def unpack(package: bytes, expected: Mapping[str, str]) -> Mapping[str, bytes]:
    # Feed the verified bytes, never reopen an archive by its cache pathname.
    with tempfile.TemporaryFile() as source:
        source.write(package)
        source.seek(0)
        with subprocess.Popen(
            ["dpkg-deb", "--fsys-tarfile", "-"], stdin=source, stdout=subprocess.PIPE
        ) as process:
            try:
                with deadline():
                    if process.stdout is None:
                        raise Rejected("missing archive pipe")
                    result = members(process.stdout, expected)
                    while process.stdout.read(65536):
                        continue
                    if process.wait() != 0:
                        raise Rejected("dpkg-deb failed")
                    return result
            finally:
                if process.poll() is None:
                    process.kill()


def publish(path: Path, data: bytes) -> None:
    """Publish a complete blob without overwriting a concurrent writer."""
    with tempfile.NamedTemporaryFile(dir=path.parent) as temp:
        temp.write(data)
        temp.flush()
        os.link(temp.name, path)


def load_sources(*, offline: bool = True, include_baseline: bool = False) -> Mapping[str, bytes]:
    """Return verified inputs. Debian XML keys are 'debian.xml' and 'baseline.xml'."""
    folder = ROOT / "scripts/carrier-catalog"
    lock = json.loads(checked_file(folder / "sources.lock.json", LOCK_SHA256))
    if lock["schema"] != 1 or lock["generatorFormat"] != 1 or lock["sources"].keys() != SOURCES:
        raise Rejected("unsupported lock schema or source set")
    checked_file(folder / "requirements.lock", lock["toolsSha256"])
    checked_file(ROOT / "deployment/carriers/THIRD_PARTY_NOTICES.txt", lock["noticesSha256"])
    cache = ROOT / ".cache/carriers/sha256"
    if cache.resolve() != cache:
        raise Rejected("unexpected cache path")
    if not offline:
        cache.mkdir(mode=0o700, parents=True, exist_ok=True)

    def cached(digest: str, limit: int) -> bytes | None:
        try:
            return checked_file(cache / digest, digest, limit)
        except FileNotFoundError as exc:
            if offline:
                raise Rejected(f"missing cached input {digest}") from exc
            return None

    inputs = {}
    for key, pin in lock["sources"].items():
        if key == "baseline" and not include_baseline:
            continue
        digest = pin["sha256"]
        limit = XML_LIMIT if key == "apns" else LIMIT
        data = cached(digest, limit)
        if data is None:
            data = verify(download(pin["url"]), digest, limit)
            publish(cache / digest, data)
        inputs[key] = data
        if key in {"baseline", "debian"}:
            expected = {XML: pin["xmlSha256"], COPYRIGHT: pin["copyrightSha256"]}
            files = {}
            for name, sha in expected.items():
                content = cached(sha, XML_LIMIT if name == XML else LIMIT)
                if content is None:
                    if not files:
                        files = unpack(data, expected)
                    content = files[name]
                    publish(cache / sha, content)
                inputs[key + (".xml" if name == XML else ".copyright")] = content
    return inputs


def main(argv: Sequence[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--locked", action="store_true", required=True)
    parser.add_argument("--include-baseline", action="store_true")
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args(argv)
    try:
        inputs = load_sources(offline=args.offline, include_baseline=args.include_baseline)
    except (OSError, Rejected, http.client.HTTPException, tarfile.TarError) as exc:
        print(f"prefetch: {exc}", file=sys.stderr)
        return 1
    for name, data in sorted(inputs.items()):
        print(hashlib.sha256(data).hexdigest(), name)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
