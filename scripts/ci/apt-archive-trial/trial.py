# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Hosted only: trial.py stage ROOT PHASE after update; PHASE ROOT after install."""

import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import time
from pathlib import Path
from typing import TypedDict

DEB = re.compile(r"([a-z0-9][a-z0-9+.-]+)_[a-zA-Z0-9.+%~-]+_(amd64|amd64v3|all)\.deb")


class Invalid(RuntimeError):
    """The run cannot establish package provenance or transfer evidence."""


class Totals(TypedDict):
    index_fetched: str
    archive_fetched: str
    origin_bytes: int
    reused_bytes: int


def candidates(text: str) -> dict[str, tuple[int, str]]:
    """Use repository stanzas only, never the local dpkg status entry."""
    result = {}
    for stanza in text.split("\n\n"):
        fields = dict(re.findall(r"^([\w-]+): (\S+)$", stanza, re.MULTILINE))
        if "Filename" not in fields or "SHA256" not in fields:
            continue
        version = fields["Version"].replace(":", "%3a")
        suffix = fields.get("Architecture-Variant", fields["Architecture"])
        name = f"{fields['Package']}_{version}_{suffix}.deb"
        pair = int(fields["Size"]), fields["SHA256"]
        if name in result and result[name] != pair:
            raise Invalid(f"conflicting repository hashes for {name}")
        result[name] = pair
    return result


def entries(directory: Path) -> list[Path]:
    try:
        if directory.is_symlink():
            return []
        return [f for f in directory.iterdir() if DEB.fullmatch(f.name)]
    except (FileNotFoundError, NotADirectoryError, PermissionError):
        return []


def verified(path: Path, expected: tuple[int, str]) -> bytes | None:
    size, digest = expected
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != size:
        return None
    with os.fdopen(
        os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
    ) as f:
        data = f.read(size + 1)
    if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
        return None
    return data


def stage(root: Path, phase: str, records: str) -> None:
    archives = root / "archives"
    if phase not in ("control", "populate", "warm") or any(archives.iterdir()):
        raise Invalid("unknown phase or nonempty APT archive directory")
    staged = {}
    if phase == "warm":
        expected = candidates(records)
        for path in entries(root / "cache"):
            if path.name not in expected:
                continue
            try:
                data = verified(path, expected[path.name])
            except (PermissionError, FileNotFoundError):
                data = None
            if not data:
                print("rejected", path.name)
                continue
            target = archives / path.name
            with target.open("xb") as out:
                out.write(data)
            info = target.stat()
            staged[path.name] = [info.st_ino, info.st_mtime_ns]
    (root / "stage.json").write_text(json.dumps([phase, staged]))
    print("verified candidates", len(staged))


def measure(root: Path, records: str, log: str) -> Totals:
    phase, staged = json.loads((root / "stage.json").read_text())
    expected = candidates(records)
    used = (root / "used").read_text().splitlines()
    if not used or len(set(used)) != len(used):
        raise Invalid("empty or duplicate dpkg receipt")
    origin = reused = 0
    for line in used:
        path = Path(line)
        if path.parent != root / "archives" or path.name not in expected:
            raise Invalid(f"unexpected dpkg archive: {line}")
        size, digest = expected[path.name]
        data = verified(path, expected[path.name])
        if not data:
            raise Invalid(f"archive mismatch: {path.name}")
        info = path.stat()
        hit = staged.get(path.name) == [info.st_ino, info.st_mtime_ns]
        if hit:
            reused += size
        else:
            origin += size
        print("used", path.name, size, digest, "cache" if hit else "origin")

    fetched = re.findall(r"\bFetched ([0-9.]+ [kMGT]?B) in ", log)
    if len(fetched) != 1 + bool(origin):
        raise Invalid(f"expected index and {bool(origin)=} fetch summaries: {fetched}")
    if phase == "populate":
        for line in used:
            path = Path(line)
            with (root / "cache" / path.name).open("xb") as out:
                out.write(path.read_bytes())
    return Totals(
        index_fetched=fetched[0],
        archive_fetched=fetched[1] if origin else "0 B",
        origin_bytes=origin,
        reused_bytes=reused,
    )


def browser_bytes(log: str) -> int:
    sizes = re.findall(r"download complete, size: ([1-9]\d*)\b", log)
    if not sizes or len(sizes) != log.count("download complete, size:"):
        raise Invalid("missing browser download size")
    return sum(map(int, sizes))


def current(directory: Path) -> str:
    names = sorted({p.name.split("_")[0] for p in entries(directory)})
    if not names:
        return ""
    result = subprocess.run(
        ["/usr/bin/apt-cache", "--no-all-versions", "show", *names],
        stdout=subprocess.PIPE,
        text=True,
        timeout=90,
        check=False,
    )
    # A removed package may leave no candidates. Never use partial output;
    # the mandatory post-install receipt still needs complete records.
    if result.returncode:
        print("candidate lookup failed", result.returncode)
        return ""
    return result.stdout


if __name__ == "__main__":
    start = time.monotonic()
    folder = Path(sys.argv[2])
    if sys.argv[1] == "stage":
        mode = sys.argv[3]
        stage(folder, mode, current(folder / "cache") if mode == "warm" else "")
    else:
        print(
            "browser_completed_bytes",
            browser_bytes((folder / "browser.log").read_text()),
        )
        totals = measure(
            folder, current(folder / "archives"), (folder / "apt.log").read_text()
        )
        print(json.dumps(totals))
        if sys.argv[1] == "warm" and not totals["reused_bytes"]:
            raise Invalid("installer completed via fallback only; no proven reuse")
    print(sys.argv[1], "verification_seconds", round(time.monotonic() - start, 4))
