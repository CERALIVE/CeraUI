"""Resolve complete settings, retaining vetoes and withdrawals across refreshes."""

import hashlib
import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import NotRequired, TypedDict

from adapters import InvalidSource, Row, tuples

CURRENT = ("debian", "android", "shill")
HOLDS = {"debian-withdrawal", "lost-example", "network-withdrawal"}
FIELDS = ("apn", "username", "password", "plan")
Entry = tuple[str, str, str, str]


def encode(value) -> bytes:
    return (
        json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")) + "\n"
    ).encode()


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class Decision(TypedDict):
    sources: list[str]
    votes: list[str]
    reasons: list[str]
    state: str
    fingerprints: list[str]
    reinstatement: NotRequired[str]


@dataclass(frozen=True)
class Snapshot:
    entries: Mapping[str, Entry]
    decisions: Mapping[str, Decision]


def resolve(rows: Sequence[Row]) -> tuple[Entry | None, Decision]:
    sources = sorted({r.source for r in rows})
    data = [r for r in rows if r.status == "data"]
    votes = [key for key in ("baseline", *CURRENT) if any(r.source == key for r in data)]
    settings = tuples(data)
    reasons = {reason for r in rows if r.status == "restricted" for reason in r.reasons}
    if any(r.status == "restricted" for r in rows):
        reasons.add("restricted")
    if len(settings) > 1:
        reasons.add("tuple-conflict")
    # Help cannot set a required auth method or single-stack protocol.
    methods = {r.auth for r in data if r.auth}
    if methods - {"NONE"}:
        reasons.add("auth-required")
    if "NONE" in methods and any(any(r.settings[1:]) for r in data):
        reasons.add("auth-login-conflict")
    if len(methods - {"PAP_OR_CHAP"}) > 1 or {"PAP_OR_CHAP", "NONE"} <= methods:
        reasons.add("auth-conflict")
    if any({r.ip, r.roaming} - {"", "IPV4V6"} for r in data):
        reasons.add("protocol-required")
    if not settings and not reasons:
        reasons.add("no-data")
    entry = None
    if not reasons:
        # Only Debian supplies plan metadata. A gap in another family is not a plan.
        ((triple, plan),) = tuples(r for r in data if r.source == votes[0]).items()
        entry = (*triple, plan)
    state = "example"
    if reasons:
        state = "restricted" if "restricted" in reasons else "conflicting"
        if reasons == {"no-data"}:
            state = "no-data"
        elif "auth-required" in reasons or "protocol-required" in reasons:
            state = "restricted"
    return entry, {
        "sources": sources,
        "votes": votes,
        "state": state,
        "reasons": sorted(reasons),
        "fingerprints": sorted(digest(encode(t)) for t in settings),
    }


def compare(before: Entry | None, after: Entry | None) -> dict:
    if before == after:
        return {"change": "unchanged" if before else "omitted"}
    result = {"change": "changed" if before and after else "added" if after else "removed"}
    if before:
        result["before"] = digest(encode(before))
    if after:
        result["after"] = digest(encode(after))
    if before and after:
        result["fields"] = [
            name for name, a, b in zip(FIELDS, before, after, strict=True) if a != b
        ]
    return result


def differences(old: Sequence[Row], new: Sequence[Row]) -> dict:
    """Compare Debian evidence even when one or both sides are ambiguous."""
    left, prior = resolve(old)
    right, current = resolve(new)
    result = compare(left, right)
    if not old or not new:
        result["network"] = "added" if new else "removed"
    if prior["state"] != current["state"]:
        result["states"] = [prior["state"], current["state"]]
    for name, rows in (("old", old), ("new", new)):
        result[name] = sorted(
            {
                digest(encode((r.settings, r.plan, r.auth, r.ip, r.roaming, r.status, r.reasons)))
                for r in rows
                if r.status in {"data", "restricted"}
            }
        )
    if result["old"] == result["new"]:
        del result["old"], result["new"]
    else:
        a, b = tuples(old), tuples(new)
        if a and b:
            result["changedColumns"] = [
                field
                for i, field in enumerate(FIELDS)
                if {(*t, p)[i] for t, p in a.items()} != {(*t, p)[i] for t, p in b.items()}
            ]
            result["requalified"] = sorted(
                digest(encode(t)) for t in a.keys() & b.keys() if a[t] != b[t]
            )
    return result


def select(
    index: Mapping[str, Sequence[Row]],
    previous: Snapshot | None,
    reinstatements: Mapping[str, str] | None = None,
) -> tuple[Snapshot, dict, dict]:
    entries = {}
    decisions = {}
    changes = {}
    debian = {}
    reviewed = dict(reinstatements or {})
    if previous and previous.decisions.keys() - index.keys():
        raise InvalidSource("incomplete previous census")
    for code, rows in sorted(index.items()):
        if not code:
            continue
        old = [r for r in rows if r.source == "baseline"]
        new = [r for r in rows if r.source == "debian"]
        if previous is None and (old or new):
            debian[code] = differences(old, new)
        entry, decision = resolve([r for r in rows if r.source in CURRENT])
        if previous is None:
            before, prior = resolve(old)
        else:
            before = previous.entries.get(code)
            prior = previous.decisions.get(code)
        holds = set()
        if prior:
            if prior["state"] == "held":
                holds.update(HOLDS.intersection(prior["reasons"]))
                if not holds:
                    raise InvalidSource("missing withdrawal reason")
            if "reinstatement" in prior and entry == before:
                decision["reinstatement"] = prior["reinstatement"]
            if {"baseline", "debian"} & set(prior["sources"]) and not new:
                holds.add("debian-withdrawal")
            if before and not entry:
                holds.add("lost-example")
            # Identity-only rows still establish presence, even without a data vote.
            if previous and not decision["sources"]:
                holds.add("network-withdrawal")
        if code in reviewed:
            reason = reviewed.pop(code)
            if not previous or not prior or prior["state"] != "held" or not entry:
                raise InvalidSource("reinstatement requires a held code and clear current data")
            if reason not in {"provider-returned", "restriction-resolved", "replacement-confirmed"}:
                raise InvalidSource("unrecognized review rationale")
            decision["reinstatement"] = reason
        elif holds:
            decision["state"] = "held"
            decision["reasons"] = sorted(holds.union(decision["reasons"]))
            entry = None
        if entry:
            entries[code] = entry
        decisions[code] = decision
        changes[code] = compare(before, entry)
        if previous and prior and bool(prior["sources"]) != bool(decision["sources"]):
            changes[code]["network"] = "returned" if decision["sources"] else "removed"
    if reviewed:
        raise InvalidSource("unknown reinstatement code")
    return Snapshot(entries, decisions), changes, debian
