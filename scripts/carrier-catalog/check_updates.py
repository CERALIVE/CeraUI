"""Prepare a review directory only. Use --fixture for an entirely offline comparison."""

import argparse
import copy
import hashlib
import http.client
import json
import re
import subprocess
import sys
import tarfile
import tempfile
import xml.etree.ElementTree as ET
from collections import Counter
from contextlib import closing
from dataclasses import fields
from datetime import date, datetime
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urlsplit

import adapters
import generate
import prefetch
from selection import CURRENT, FIELDS, digest, encode

GROUPS = {
    "apns": ("apns",),
    "ids": ("ids", "idproto", "bp"),
    "operators": ("operators", "opproto", "bsd"),
}
PACKAGE = "mobile-broadband-provider-info"
CHANNEL = re.compile(r"android([1-9][0-9]?)(?:-qpr([1-9][0-9]?))?-release")
OUTPUT = Path(".cache/carriers/monthly")
FAILURE = "Carrier comparison failed. No candidate published."


def require(condition):
    if not condition:
        raise prefetch.Rejected("inconsistent monthly source")


def gitiles(url):
    target = urlsplit(url)
    require(target.scheme == "https" and target.netloc in prefetch.HOSTS)
    with (
        prefetch.deadline(),
        closing(http.client.HTTPSConnection(target.netloc, timeout=30)) as conn,
    ):
        conn.request("GET", target.path + "?format=JSON")
        response = conn.getresponse()
        require(response.status == 200)
        body = response.read(prefetch.LIMIT + 1)
        require(len(body) <= prefetch.LIMIT and body.startswith(b")]}'\n"))
        require(response.getheader("Content-Length") in (None, str(len(body))))
        return json.loads(body[5:])


def heads(repo):
    return {
        name.removeprefix("refs/heads/"): info["value"]
        for name, info in gitiles(repo + "/+refs/heads").items()
    }


def newer_channels(names, approved):
    def number(name):
        major, minor = CHANNEL.fullmatch(name).groups()
        return int(major), int(minor or 0)

    return sorted(
        (n for n in names if CHANNEL.fullmatch(n) and number(n) > number(approved)),
        key=number,
    )


def git_sources(lock, inputs):
    """Read only immutable trees, then check the three branch tips again."""
    sources = lock["sources"]
    repos = {key: sources[key]["url"].split("/+/")[0] for key in GROUPS}
    branches = {k: "main" if k == "operators" else lock["androidChannel"] for k in GROUPS}
    refs = {k: heads(repo) for k, repo in repos.items()}
    for key, group in GROUPS.items():
        repo = repos[key]
        rev = refs[key][branches[key]]
        require(re.fullmatch("[0-9a-f]{40}", rev))
        if rev == sources[key]["revision"]:
            continue
        tree = f"{repo}/+/{rev}"
        commit = gitiles(tree)
        require(commit["commit"] == rev)
        when = parsedate_to_datetime(commit["committer"]["time"]).date().isoformat()
        blobs = {}
        for name in group:
            path = sources[name]["url"].split("/+/")[1].split("/", 1)[1].split("?")[0]
            directory, _, filename = path.rpartition("/")
            listing = gitiles(f"{tree}/{directory}")
            (entry,) = (e for e in listing["entries"] if e["name"] == filename)
            require(entry["type"] == "blob" and entry["mode"] == 0o100644)
            data = prefetch.download(f"{tree}/{path}?format=TEXT")
            # Git object identity from the immutable tree, not a self-issued pin.
            require(hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest() == entry["id"])
            blobs[name] = data
        if any(inputs[k] != data for k, data in blobs.items()):
            repin(sources, group, rev, when, blobs)
            inputs.update(blobs)
    for key, repo in repos.items():
        require(heads(repo)[branches[key]] == refs[key][branches[key]])
    return newer_channels(refs["apns"].keys() & refs["ids"].keys(), lock["androidChannel"])


def repin(sources, group, revision, when, blobs):
    require(re.fullmatch("[0-9a-f]{40}", revision))
    require(date.fromisoformat(when).isoformat() == when)
    for key in group:
        pin = sources[key]
        require(when >= pin["revisionDate"])
        pin.update(
            revision=revision,
            revisionDate=when,
            url=pin["url"].replace(pin["revision"], revision),
            sha256=digest(blobs[key]),
        )


def command(*args, timeout=30):
    return subprocess.run(args, check=True, capture_output=True, timeout=timeout).stdout


def stable_metadata():
    """APT authenticates InRelease and Packages. Never consult host package lists."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        keyring = Path("/usr/share/keyrings/debian-archive-keyring.gpg")
        if not keyring.is_file():
            # Ubuntu runners: use the distribution's authenticated keyring package.
            subprocess.run(
                ["apt-get", "download", "debian-archive-keyring"],
                cwd=root,
                check=True,
                timeout=30,
                capture_output=True,
            )
            (package,) = root.glob("debian-archive-keyring_*.deb")
            command("dpkg-deb", "-x", package, root)
            keyring = root / keyring.relative_to("/")
        require(keyring.is_file())
        source = root / "stable.list"
        source.write_text(f"deb [signed-by={keyring}] https://deb.debian.org/debian stable main\n")
        (root / "lists/partial").mkdir(parents=True)
        options = [
            f"-oDir::Etc::sourcelist={source}",
            "-oDir::Etc::sourceparts=-",
            f"-oDir::State::lists={root}/lists",
            "-oDir::State::status=/dev/null",
            "-oDir::Cache::pkgcache=",
            "-oDir::Cache::srcpkgcache=",
            "-oAcquire::Languages=none",
            "-oAcquire::AllowInsecureRepositories=false",
            "-oAcquire::Check-Valid-Until=true",
            "-oAPT::Update::Error-Mode=any",
        ]
        command("apt-get", *options, "update", timeout=180)
        return command("apt-cache", *options, "show", PACKAGE).decode()


def debian_source(pin, inputs, metadata):
    fields = {}
    for line in metadata.strip().splitlines():
        if not line.startswith(" ") and ": " in line:
            key, value = line.split(": ", 1)
            require(key not in fields)
            fields[key] = value
    require(fields["Package"] == PACKAGE and fields["Architecture"] == "all")
    version = fields["Version"]
    require(re.fullmatch(r"[0-9]{8}-[0-9]+(?:\+deb[0-9]+u[0-9]+)?", version))
    require(fields["Filename"] == f"pool/main/m/{PACKAGE}/{PACKAGE}_{version}_all.deb")
    sha = fields["SHA256"]
    require(re.fullmatch("[0-9a-f]{64}", sha))
    if version == pin["revision"]:
        require(sha == pin["sha256"])
        return
    older = subprocess.run(
        ["dpkg", "--compare-versions", version, "lt", pin["revision"]],
        timeout=10,
        check=False,
        capture_output=True,
    )
    if older.returncode == 0:
        return
    command("dpkg", "--compare-versions", version, "gt", pin["revision"])
    url = "https://deb.debian.org/debian/" + fields["Filename"]
    package = prefetch.verify(prefetch.download(url), sha)
    # Inspect data only. No maintainer scripts, installation or filesystem extraction.
    with tempfile.TemporaryFile() as source:
        source.write(package)
        source.seek(0)
        with subprocess.Popen(
            ["dpkg-deb", "--fsys-tarfile", "-"],
            stdin=source,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        ) as proc:
            try:
                with prefetch.deadline():
                    xml, copyright = package_members(proc.stdout)
                    while proc.stdout.read(65536):
                        continue
                    require(proc.wait() == 0)
            finally:
                if proc.poll() is None:
                    proc.kill()
    inputs.update({"debian": package, "debian.xml": xml, "debian.copyright": copyright})
    pin.update(
        revision=version,
        revisionDate=datetime.strptime(version[:8], "%Y%m%d").date().isoformat(),
        url=url,
        sha256=sha,
        xmlSha256=digest(xml),
        copyrightSha256=digest(copyright),
    )


def package_members(stream):
    members = {}
    with tarfile.open(fileobj=stream, mode="r|") as archive:
        for item in archive:
            name = item.name.removeprefix("./")
            if name in (prefetch.XML, prefetch.COPYRIGHT):
                require(name not in members and item.isfile() and not item.issparse())
                require(0 < item.size <= prefetch.XML_LIMIT)
                with archive.extractfile(item) as data:
                    members[name] = data.read()
    return members[prefetch.XML], members[prefetch.COPYRIGHT]


def fixture_sources(folder, lock, inputs):
    release = json.loads((folder / "release.json").read_bytes())
    require(release["channel"] == lock["androidChannel"])
    data = inputs["operators"].replace(release["remove"].encode(), b"")
    prefetch.verify(data, release["sha256"])
    if data != inputs["operators"]:
        inputs["operators"] = data
        repin(lock["sources"], GROUPS["operators"], release["revision"], release["date"], inputs)
    return newer_channels(release["newChannels"], lock["androidChannel"])


def drift(old, new):
    for name, data in new.items():
        require(0 < len(data) <= prefetch.LIMIT)
        if name != "debian":
            data.decode("utf-8")
    schemas = [k for k in ("idproto", "opproto") if old[k] != new[k]]
    licenses = [k for k in ("bp", "bsd", "debian.copyright") if old[k] != new[k]]
    validation = dict(new, idproto=old["idproto"], opproto=old["opproto"])
    for key, tag, attributes in (
        ("apns", "apns", {"version": "8"}),
        ("debian.xml", "serviceproviders", {"format": "2.0"}),
    ):
        marker = b"<" + tag.encode()
        if old[key].partition(marker)[0] != new[key].partition(marker)[0]:
            licenses.append(key)
        require(len(new[key]) <= prefetch.XML_LIMIT and b"<!ENTITY" not in new[key])
        root = ET.fromstring(new[key].decode())
        require(root.tag == tag and len(root) > 0)
        if root.attrib != attributes:
            schemas.append(key)
            # Validate the body against the approved shape only. Never generate
            # from this copy or approve a changed version through normalization.
            root.attrib = attributes
            validation[key] = ET.tostring(root, encoding="utf-8")
    for key, marker in (("operators", b"mno {"), ("ids", b"carrier_id {")):
        if old[key].partition(marker)[0] != new[key].partition(marker)[0]:
            licenses.append(key)
    # A hold skips build(), not its data integrity and census requirements.
    if schemas or licenses:
        generate.census(adapters.inventory(validation), initial=False)
    return schemas, licenses


def evidence_columns(row):
    values = dict(zip(FIELDS[:3], row.settings, strict=True))
    for field in fields(row):
        if field.name not in {"settings", "code", "source"}:
            values[field.name] = getattr(row, field.name)
    return values


def evidence_delta(before, after):
    """Compare whole normalized rows, including non-voting rows. Never emit values."""
    delta = {}
    for source in CURRENT:
        left = Counter(r for r in before if r.source == source)
        right = Counter(r for r in after if r.source == source)
        if left == right:
            continue
        old = [evidence_columns(r) for r in (left - right).elements()]
        new = [evidence_columns(r) for r in (right - left).elements()]
        changed = [
            key
            for key in (old or new)[0]
            if Counter(r[key] for r in old if r[key]) != Counter(r[key] for r in new if r[key])
        ]
        # Swapping credentials between two profiles can preserve every column's totals.
        delta[source] = {
            "removed": len(old),
            "added": len(new),
            "before": Counter(r["status"] for r in old),
            "after": Counter(r["status"] for r in new),
            "fields": changed or ["associations"],
        }
    return delta


def review_evidence(files, old, inputs, previous):
    report = json.loads(files["review.json"])
    decisions = json.loads(files["decisions.json"])
    before = adapters.inventory(old, previous.decisions)
    after = adapters.inventory(inputs, previous.decisions)
    required = set(report["requiresReview"])
    for code, change in report["changes"].items():
        prior = previous.decisions.get(code)
        current = decisions[code]
        left, right = before.get(code, ()), after[code]
        if left == right and prior == current:
            continue
        change["states"] = [prior["state"] if prior else None, current["state"]]
        change["evidence"] = evidence_delta(left, right)
        required.add(code)
    report["requiresReview"] = sorted(required)
    files["review.json"] = encode(report)
    return report


def compare(fixture=None):
    root = prefetch.ROOT
    original = prefetch.checked_file(
        root / generate.FOLDER / "sources.lock.json", prefetch.LOCK_SHA256
    )
    previous = generate.accepted(root)
    approved = json.loads(original)
    old = prefetch.load_sources(offline=fixture is not None)
    inputs = dict(old)
    lock = copy.deepcopy(approved)
    if fixture is None:
        debian_source(lock["sources"]["debian"], inputs, stable_metadata())
        channels = git_sources(lock, inputs)
    else:
        channels = fixture_sources(fixture, lock, inputs)
    require(inputs.keys() == old.keys())
    changes = sorted(k for k in inputs if inputs[k] != old[k])
    schemas, licenses = drift(old, inputs)
    status = "hold" if schemas or licenses else "updates" if changes else "unchanged"
    provenance = {
        "status": status,
        "fixture": fixture is not None,
        "acceptedLock": digest(original),
        "changedFiles": changes,
        "schemaChanges": schemas,
        "licenseChanges": licenses,
        "newAndroidChannels": channels,
    }
    summary = (
        f"## Carrier catalog: {status}\n\nChanged files: {len(changes)}. "
        f"Schema holds: {len(schemas)}. License holds: {len(licenses)}.\n\n"
        f"New Android channels (manual choice): {', '.join(channels) or 'none'}.\n"
    )
    files = {}
    notice = (root / generate.NOTICE).read_bytes()
    if status != "hold":
        draft = encode(lock) if changes else original
        files = generate.build(inputs, draft, previous)
        report = review_evidence(files, old, inputs, previous)
        summary += (
            f"\nCodes requiring review: {len(report['requiresReview'])}. "
            f"Currently held: {len(report['held'])}.\n"
        )
        old_version = approved["sources"]["debian"]["revision"].encode()
        new_version = lock["sources"]["debian"]["revision"].encode()
        if old_version != new_version:
            # Only a version substitution is permitted after the license check.
            require(notice.count(old_version) == 1)
            notice = notice.replace(old_version, new_version)
            lock["noticesSha256"] = digest(notice)
            manifest = json.loads(files["catalog-manifest.json"])
            manifest.update(lockSha256=digest(encode(lock)), noticesSha256=digest(notice))
            files["catalog-manifest.json"] = encode(manifest)
        files[generate.NOTICE.name] = notice
        files["v1.sha256"] = (digest(files["v1.json"]) + "  v1.json\n").encode()
    files["sources.lock.json"] = encode(lock) if changes else original
    provenance["proposedLock"] = digest(files["sources.lock.json"])
    files["provenance.json"] = encode(provenance)
    files["summary.md"] = summary.encode()
    return files


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--fixture", type=Path)
    mode.add_argument("--scheduled", action="store_true")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        target = prefetch.ROOT / OUTPUT
        require(args.output.absolute() == target and target.resolve() == target)
        files = compare(args.fixture)
        target.parent.mkdir(parents=True, exist_ok=True)
        generate.publish_candidate(files, target)
    except Exception:
        # A decoder or provider error can contain raw settings or workflow commands.
        print(FAILURE, file=sys.stderr)
        return 1
    print(files["summary.md"].decode(), end="")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
