# /// script
# requires-python = ">=3.13"
# dependencies = []
# ///
# How to run: imported by cases.py in the hosted Trixie fixture.
"""Loopback package mirror and CeraUI's unforced-family APT vectors."""

import hashlib
import re
import shlex
import subprocess
from concurrent.futures import ThreadPoolExecutor
from http.server import HTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from types import TracebackType
from typing import Literal, Self

REPO = Path("/repo")
PACKAGE = Path("/usr/share/ceralive-device/payload")
PACKAGE_SIZE = 4 * 1024 * 1024
NAME = "ceralive-device"
TARGET = next(REPO.glob(f"{NAME}_2_*.deb"))
OLD = next(Path("/seed").glob(f"{NAME}_1_*.deb"))
APT = "/usr/bin/apt-get"
OPTIONS = [
    "-o",
    "Dpkg::Options::=--force-confdef",
    "-o",
    "Dpkg::Options::=--force-confold",
]
INSTALL = [APT, "-y", *OPTIONS, "install", NAME]
DOWNLOAD = [APT, "-d", "-y", "upgrade", "--with-new-pkgs"]
OFFLINE = [APT, "-y", "--no-download", "--no-remove", *OPTIONS, "install", f"{NAME}=2"]
CONFIG = Path("/etc/apt/apt.conf.d/99fixture")
DEVICE = Path("/data/ceralive/apt-archives")
Mode = Literal["normal", "cut", "cut-once", "ignore", "reject-once"]


def command(argv: list[str], expected: int | tuple[int, ...] = 0) -> str:
    print("+", shlex.join(argv))
    try:
        result = subprocess.run(
            argv, capture_output=True, text=True, timeout=60, check=False
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"timed out: {argv}") from exc
    print(result.stdout, result.stderr, f"exit={result.returncode}")
    allowed = (expected,) if isinstance(expected, int) else expected
    assert result.returncode in allowed, (argv, result.returncode, allowed)
    return result.stdout + result.stderr


def digest(path: Path) -> str:
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def installed() -> None:
    expected = digest(Path("/seed/expected"))
    actual = digest(PACKAGE)
    print("installed SHA256", actual, "expected", expected)
    assert actual == expected
    assert (
        command(["dpkg-query", "-W", "-f=${Status} ${Version}", NAME])
        == "install ok installed 2"
    )


def archives() -> Path:
    output = command(
        ["/usr/bin/apt-config", "shell", "ARCHIVES", "Dir::Cache::archives/d"]
    )
    match = re.fullmatch(r"ARCHIVES='(/[^'\n]+)';?", output.strip())
    assert match, output
    path = Path(match[1])
    assert path == (DEVICE if CONFIG.exists() else Path("/var/cache/apt/archives"))
    return path


def clean(expected: int = 0) -> str:
    return command([APT, "clean"], expected)


def reclaim(expected: int = 0) -> None:
    path = archives()
    command(
        [
            "/usr/bin/flock",
            "--fcntl",
            "--nonblock",
            "--conflict-exit-code",
            "75",
            str(path / "lock"),
            "/usr/bin/find",
            str(path),
            "-maxdepth",
            "1",
            "-type",
            "f",
            "-name",
            "*.deb",
            "-delete",
        ],
        expected,
    )


def probe(argv: list[str] = INSTALL) -> list[int]:
    executable, *args = argv
    probe_args = [arg for arg in args if arg != "--no-download"]
    output = command([executable, "--print-uris", *probe_args])
    sizes = []
    for row in output.splitlines():
        if row.startswith("'"):
            uri, name, size, *_ = shlex.split(row)
            assert name == TARGET.name and uri.endswith("/" + name)
            sizes.append(int(size))
    return sizes


def reset(layout: str = "device") -> None:
    if layout == "device":
        CONFIG.write_text(f'Dir::Cache::archives "{DEVICE}/";\n')
    else:
        CONFIG.unlink(missing_ok=True)
    command(["dpkg", "--purge", NAME])
    cache = archives()
    (cache / "partial").mkdir(exist_ok=True)
    clean()
    assert not PACKAGE.exists() and not list(cache.glob("*.deb"))
    assert not list((cache / "partial").iterdir())


class Mirror:
    """Serve one sequential apt-get at a time, retaining its complete deb trace."""

    cut_bytes = 262144

    def refresh(self) -> None:
        command(
            [
                APT,
                "update",
                "--allow-releaseinfo-change",
                "-o",
                "Acquire::http::Timeout=15",
                "-o",
                "Acquire::https::Timeout=15",
                "-o",
                "Acquire::Retries=1",
            ]
        )
        policy = command(["apt-cache", "policy", NAME])
        assert "Candidate: 2\n" in policy and "http://127.0.0.1:8080" in policy

    def start(self, mode: Mode = "normal") -> None:
        self.mode = mode
        self.requests: list[tuple[int | None, int]] = []

    def __enter__(self) -> Self:
        mirror = self
        self.start()

        class Handler(SimpleHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            timeout = 15

            def do_GET(self) -> None:
                if not self.path.endswith(".deb"):
                    super().do_GET()
                    return
                if self.path.split("/")[-1] != TARGET.name:
                    self.send_error(404)
                    return
                header = self.headers.get("Range")
                match = re.fullmatch(r"bytes=(\d+)-", header or "")
                if header and not match:
                    self.send_error(400)
                    return
                offset = int(match[1]) if match else None
                size = TARGET.stat().st_size
                first = not mirror.requests
                status = 200
                if offset is not None and mirror.mode != "ignore":
                    reject = mirror.mode == "reject-once" and first
                    status = 416 if reject or offset >= size else 206
                mirror.requests.append((offset, status))
                start = offset if offset is not None and status == 206 else 0
                length = 0 if status == 416 else size - start
                cut = mirror.mode == "cut" or (mirror.mode == "cut-once" and first)
                sent = min(length, mirror.cut_bytes) if cut else length
                validator = self.headers.get("If-Range")
                print(
                    f"GET {self.path} Range={header} If-Range={validator} "
                    f"status={status} advertised={length} sending={sent}"
                )
                self.send_response(status)
                self.send_header(
                    "Last-Modified", self.date_time_string(TARGET.stat().st_mtime)
                )
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Length", str(length))
                if status == 416:
                    self.send_header("Content-Range", f"bytes */{size}")
                if status == 206:
                    self.send_header(
                        "Content-Range", f"bytes {start}-{size - 1}/{size}"
                    )
                self.close_connection = True
                if not cut:
                    self.send_header("Connection", "close")
                self.end_headers()
                with TARGET.open("rb") as file:
                    file.seek(start)
                    self.wfile.write(file.read(sent))

        self.server = HTTPServer(("127.0.0.1", 8080), Handler)
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.future = self.pool.submit(self.server.serve_forever)
        return self

    def __exit__(
        self,
        kind: type[BaseException] | None,
        error: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.pool.shutdown()
        self.future.result(timeout=5)
