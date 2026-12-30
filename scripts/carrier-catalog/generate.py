"""Build a review candidate only. No network, pin edits or installation."""

import argparse
import json
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

import adapters
import prefetch
from selection import CURRENT, Snapshot, digest, encode, select

LIMIT = 128 * 1024
FOLDER = Path("scripts/carrier-catalog")
NOTICE = Path("deployment/carriers/THIRD_PARTY_NOTICES.txt")


def accepted(root: Path) -> Snapshot:
    """Check the last accepted pair before using its ledger, including retired keys."""
    folder = root / FOLDER
    manifest = json.loads((folder / "catalog-manifest.json").read_bytes())
    payload = prefetch.checked_file(
        root / "deployment/carriers/v1.json", manifest["catalogSha256"], LIMIT
    )
    ledger = prefetch.checked_file(folder / "decisions.json", manifest["decisionsSha256"])
    catalog = json.loads(payload)
    decisions = json.loads(ledger)
    entries = {code: tuple(entry) for code, entry in catalog["entries"].items()}
    if (
        manifest["version"] != 1
        or manifest["lockSha256"] != prefetch.LOCK_SHA256
        or manifest["noticesSha256"] != digest((root / NOTICE).read_bytes())
        or catalog["version"] != 1
        or manifest["codes"] != len(decisions)
        or manifest["examples"] != len(entries)
        or entries.keys() != {k for k, v in decisions.items() if v["state"] == "example"}
        or any(
            len(entry) != 4 or decisions[k]["fingerprints"] != [digest(encode(entry[:3]))]
            for k, entry in entries.items()
        )
    ):
        raise adapters.InvalidSource("inconsistent accepted snapshot")
    return Snapshot(entries, decisions)


def verify_inputs(inputs: Mapping[str, bytes], lock: bytes, initial: bool) -> dict:
    """Monthly callers supply reviewed-schema candidate bytes and a separate proposed lock."""
    pins = json.loads(lock)
    approved = json.loads(
        prefetch.checked_file(prefetch.ROOT / FOLDER / "sources.lock.json", prefetch.LOCK_SHA256)
    )
    if (
        pins["sources"].keys() != prefetch.SOURCES
        or any(pins[k] != approved[k] for k in approved if k != "sources")
        or any(
            p["license"] != approved["sources"][k]["license"] for k, p in pins["sources"].items()
        )
        or any(
            pins["sources"][k]["sha256"] != approved["sources"][k]["sha256"]
            for k in ("bp", "bsd", "idproto", "opproto")
        )
        or pins["sources"]["debian"]["copyrightSha256"]
        != approved["sources"]["debian"]["copyrightSha256"]
    ):
        raise adapters.InvalidSource("source or license change requires review")
    expected = {}
    for key, pin in pins["sources"].items():
        if key == "baseline" and not initial:
            continue
        expected[key] = pin["sha256"]
        if key in {"debian", "baseline"}:
            expected[key + ".xml"] = pin["xmlSha256"]
            expected[key + ".copyright"] = pin["copyrightSha256"]
    if inputs.keys() != expected.keys():
        raise adapters.InvalidSource("incomplete source set")
    for key, sha in expected.items():
        xml = key == "apns" or key.endswith(".xml")
        prefetch.verify(inputs[key], sha, prefetch.XML_LIMIT if xml else prefetch.LIMIT)
    return pins


def census(index: Mapping[str, Sequence[adapters.Row]], initial: bool) -> dict:
    result = {}
    for source in (*CURRENT, "baseline") if initial else CURRENT:
        rows = [r for group in index.values() for r in group if r.source == source]
        codes = {r.code for r in rows if r.code}
        counts = Counter(r.status for r in rows)
        if not codes or not (counts["data"] + counts["restricted"]):
            raise adapters.InvalidSource("empty source census")
        result[source] = {
            "codes": len(codes),
            "rows": len(rows),
            "statuses": counts,
            "unmappedReasons": Counter(reason for r in rows if not r.code for reason in r.reasons),
        }
    if sum(v["rows"] for v in result.values()) != sum(map(len, index.values())):
        raise adapters.InvalidSource("unreconciled source census")
    return result


@dataclass(frozen=True)
class Review:
    lock_sha256: str
    reinstatements: Mapping[str, str]


def build(
    inputs: Mapping[str, bytes],
    lock: bytes,
    previous: Snapshot | None,
    *,
    review: Review | None = None,
) -> dict[str, bytes]:
    """Return named bytes for review. None is the initial Trixie comparison only."""
    initial = previous is None
    pins = verify_inputs(inputs, lock, initial)
    index = adapters.inventory(inputs, previous.decisions if previous else ())
    totals = census(index, initial)
    if review and review.lock_sha256 != digest(lock):
        raise adapters.InvalidSource("stale reinstatement review")
    snapshot, changes, debian = select(index, previous, review.reinstatements if review else None)
    decisions = snapshot.decisions
    if decisions.keys() != index.keys() - {""} or not snapshot.entries:
        raise adapters.InvalidSource("empty catalog or incomplete decisions")
    payload = encode({"version": 1, "entries": snapshot.entries})
    if len(payload) > LIMIT:
        raise adapters.InvalidSource("catalog too large")
    ledger = encode(decisions)
    manifest = {
        "version": 1,
        "catalogSha256": digest(payload),
        "decisionsSha256": digest(ledger),
        "lockSha256": digest(lock),
        "noticesSha256": pins["noticesSha256"],
        "bytes": len(payload),
        "codes": len(decisions),
        "examples": len(snapshot.entries),
        "states": Counter(d["state"] for d in decisions.values()),
        "sources": {k: totals[k] for k in CURRENT},
        "revisionDates": {k: p.get("revisionDate") for k, p in pins["sources"].items()},
        "firstObservedSettingChange": None,
        "lastObservedSettingChange": None,
    }
    review = {
        "against": "baseline" if initial else "accepted",
        "totals": totals,
        "changes": changes,
        "counts": Counter(v["change"] for v in changes.values()),
        "requiresReview": [
            k for k, v in changes.items() if v["change"] in {"changed", "removed"} or "network" in v
        ],
        "held": [k for k, v in decisions.items() if v["state"] == "held"],
        "debian": debian,
        "debianRequiresReview": [
            k for k, v in debian.items() if "network" in v or "old" in v or "states" in v
        ],
    }
    return {
        "v1.json": payload,
        "catalog-manifest.json": encode(manifest),
        "decisions.json": ledger,
        "review.json": encode(review),
    }


def publish_candidate(files: Mapping[str, bytes], target: Path) -> None:
    """Expose one complete directory. Never overwrite a different pending review."""
    if target.resolve() != target or target.is_symlink():
        raise adapters.InvalidSource("unexpected candidate path")
    if target.exists():
        if {p.name for p in target.iterdir()} != files.keys():
            raise adapters.InvalidSource("dirty candidate directory")
        for name, data in files.items():
            prefetch.checked_file(target / name, digest(data))
        return
    with tempfile.TemporaryDirectory(dir=target.parent) as stage:
        for name, data in files.items():
            Path(stage, name).write_bytes(data)
        Path(stage).rename(target)


def main(argv: Sequence[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--offline", action="store_true", required=True)
    parser.add_argument("--compare-baseline", action="store_true")
    args = parser.parse_args(argv)
    root = prefetch.ROOT
    try:
        inputs = prefetch.load_sources(offline=True, include_baseline=args.compare_baseline)
        lock = prefetch.checked_file(root / FOLDER / "sources.lock.json", prefetch.LOCK_SHA256)
        previous = None if args.compare_baseline else accepted(root)
        files = build(inputs, lock, previous)
        publish_candidate(files, root / ".cache/carriers/candidate")
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        ET.ParseError,
        subprocess.SubprocessError,
        prefetch.Rejected,
    ) as exc:
        print(f"candidate refused: {type(exc).__name__}", file=sys.stderr)
        return 1
    for name, data in sorted(files.items()):
        print(digest(data), name)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
