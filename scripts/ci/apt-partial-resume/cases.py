# /// script
# requires-python = ">=3.13"
# dependencies = []
# ///
# How to run: bun run test:apt-partial-resume (hosted Trixie only).
"""Exercise real APT. Each case starts uninstalled, with empty archives."""

import fcntl
import os
import shutil
import sys
import traceback
from pathlib import Path

from fixture import (
    DOWNLOAD,
    INSTALL,
    NAME,
    OFFLINE,
    OLD,
    PACKAGE,
    PACKAGE_SIZE,
    TARGET,
    Mirror,
    archives,
    clean,
    command,
    digest,
    installed,
    probe,
    reclaim,
    reset,
)


def snapshot(folder: Path) -> dict[str, tuple[int, str]]:
    files = {
        p.name: (p.stat().st_size, digest(p))
        for p in folder.iterdir()
        # Closing another descriptor for lock would release E9's POSIX lock.
        if (folder.name == "partial" or p.name != "lock") and p.is_file()
    }
    print(folder, files)
    return files


def corrupt(path: Path) -> None:
    with path.open("r+b") as stream:
        byte = stream.read(1)
        stream.seek(0)
        stream.write(bytes([byte[0] ^ 1]))


def evaluate(case: int, mirror: Mirror) -> None:
    cache = archives()
    partial = cache / "partial"
    kept = partial / TARGET.name
    finished = cache / TARGET.name
    size = TARGET.stat().st_size
    full = [(None, 200)]

    def cut(args: list[str] = INSTALL) -> int:
        mirror.start("cut")
        command(args, expected=100)
        have = kept.stat().st_size
        assert 0 < have < size and kept.read_bytes() == TARGET.read_bytes()[:have]
        assert mirror.requests[0] == (None, 200)
        if args == DOWNLOAD:
            assert command(["dpkg-query", "-W", "-f=${Version}", NAME]) == "1"
        else:
            assert not PACKAGE.exists()
        print("partial", have, digest(kept))
        return have

    def repeat(args: list[str] = INSTALL) -> None:
        have = cut(args)
        reclaim()
        assert kept.stat().st_size == have
        mirror.start()
        command(args)
        assert mirror.requests == [(have, 206)]
        if args == DOWNLOAD:
            assert digest(finished) == digest(TARGET)
            mirror.start()
            command(OFFLINE)
            assert not mirror.requests
        installed()

    match case:
        case 1:
            repeat()
        case 2:
            cut()
            clean()
            assert not kept.exists()
            mirror.start()
            command(INSTALL)
            assert mirror.requests == full
            installed()
        case 3:
            have = cut()
            reclaim()
            mirror.start("ignore")
            command(INSTALL)
            assert mirror.requests == [(have, 200)]
            installed()
        case 4:
            stale = partial / OLD.name
            stale.write_bytes(OLD.read_bytes()[:262144])
            reclaim()
            command(INSTALL)
            assert mirror.requests == full and stale.exists()
            installed()
            clean()
            assert not stale.exists()
        case 5:
            have = cut()
            reclaim()
            marker = snapshot(partial)
            assert kept.name in marker
            corrupt(kept)
            damaged = kept.read_bytes()
            stamp = kept.stat().st_mtime_ns
            # Control: the same damaged prefix without the preflight comparison.
            mirror.start()
            result = command(INSTALL, expected=100)
            assert "Hash Sum mismatch" in result and not PACKAGE.exists()
            assert mirror.requests == [(have, 206)]
            clean()
            kept.write_bytes(damaged)
            os.utime(kept, ns=(stamp, stamp))
            current = snapshot(partial)
            assert current.keys() == marker.keys()
            assert current[kept.name][0] == marker[kept.name][0]
            assert current[kept.name][1] != marker[kept.name][1]
            if current != marker:
                clean()
            assert not kept.exists()
            mirror.start()
            command(INSTALL)
            assert mirror.requests == full
            installed()
        case 6:
            command(["dpkg", "-i", str(OLD)])
            shutil.copyfile(TARGET, finished)
            corrupt(finished)
            damaged = finished.read_bytes()
            assert len(damaged) == size and digest(finished) != digest(TARGET)
            # APT's verdict is observational. Re-present the exact bad file
            # even if this version of APT removed or redownloaded it.
            command(DOWNLOAD, expected=(0, 100))
            print("after download-only", snapshot(cache), mirror.requests)
            finished.write_bytes(damaged)
            reclaim()
            assert not finished.exists(), "damaged archive survived RECLAIM"
        case 7:
            shutil.copyfile(TARGET, finished)
            assert digest(finished) == digest(TARGET)
            assert probe() == []
            reclaim()
            assert probe() == [size], "URI missing after RECLAIM"
            assert not finished.exists()
        case 8:
            have = cut()
            assert probe() == [size] and kept.stat().st_size == have
        case 9:
            shutil.copyfile(TARGET, finished)
            kept.write_bytes(TARGET.read_bytes()[:262144])
            before = snapshot(cache), snapshot(partial)
            with (cache / "lock").open("a") as lock:
                fcntl.lockf(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                reclaim(expected=75)
                assert (snapshot(cache), snapshot(partial)) == before
                assert str(cache / "lock") in clean(expected=100)
                assert (snapshot(cache), snapshot(partial)) == before
        case 10:
            cut()
            reclaim()
            assert cache.stat().st_dev != Path("/").stat().st_dev
            reserve = 268435456
            assert probe() == [size]
            before_free = shutil.disk_usage(cache).free
            clean()
            assert probe() == [size] and not kept.exists()
            after_free = shutil.disk_usage(cache).free
            print("free before/required/after", before_free, size + reserve, after_free)
            assert before_free < size + reserve <= after_free
            assert shutil.disk_usage("/").free >= reserve + PACKAGE_SIZE
            mirror.start()
            command(INSTALL)
            assert mirror.requests == full
            installed()
        case 11:
            repeat()
            reset()
            command(["dpkg", "-i", str(OLD)])
            assert probe(OFFLINE) == [size]
            repeat(DOWNLOAD)
        case 12:
            shutil.copyfile(TARGET, kept)
            assert digest(kept) == digest(TARGET)
            command(INSTALL)
            installed()
            reset()
            have = cut()
            mirror.start("reject-once")
            command(INSTALL)
            assert mirror.requests == [(have, 416), (None, 200)]
            installed()
        case 13:
            mirror.start("cut-once")
            command(INSTALL)
            assert mirror.requests == [(None, 200), (mirror.cut_bytes, 206)]
            installed()
        case _:
            raise AssertionError(case)


if __name__ == "__main__":
    if not __debug__ or not Path("/run/apt-resume-fixture").is_file():
        sys.exit("Requires the isolated hosted fixture with assertions enabled")

    control = sys.argv[1:] == ["control"]
    failures = 0
    with Mirror() as server:
        server.refresh()
        for layout, cases in [
            ("device", [6, 7] if control else range(1, 14)),
            ("default", [] if control else [1, 7, 9]),
        ]:
            for number in cases:
                try:
                    reset(layout)
                    server.start()
                    evaluate(number, server)
                except (AssertionError, OSError, RuntimeError, ValueError) as error:
                    traceback.print_exc()
                    print(f"FAIL {layout} E{number}: {error}")
                    failures += 1
                else:
                    print(f"PASS {layout} E{number}")
    sys.exit(int(failures != 0))
