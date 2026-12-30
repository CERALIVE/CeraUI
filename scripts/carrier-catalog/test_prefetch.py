"""Offline tests. The temporary repository never shares the maintainer cache."""

import base64
import hashlib
import io
import json
import tarfile
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import MagicMock, patch

import prefetch


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class LockedSources(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cache = self.root / ".cache/carriers/sha256"
        self.cache.mkdir(parents=True)
        folder = self.root / "scripts/carrier-catalog"
        folder.mkdir(parents=True)
        self.lock = folder / "sources.lock.json"
        self.notice = self.root / "deployment/carriers/THIRD_PARTY_NOTICES.txt"
        self.notice.parent.mkdir(parents=True)
        for target in (self.notice, folder / "requirements.lock"):
            target.write_bytes((prefetch.ROOT / target.relative_to(self.root)).read_bytes())
        pins = json.loads((Path(__file__).parent / self.lock.name).read_bytes())
        self.files = {}
        for key, pin in pins["sources"].items():
            for field in ("sha256", "xmlSha256", "copyrightSha256"):
                if field in pin:
                    data = f"{key}.{field}".encode()
                    pin[field] = digest(data)
                    path = self.cache / pin[field]
                    path.write_bytes(data)
                    self.files[data] = path
        self.lock.write_text(json.dumps(pins))
        self.enterContext(patch.object(prefetch, "ROOT", self.root))
        self.enterContext(patch.object(prefetch, "LOCK_SHA256", digest(self.lock.read_bytes())))
        self.http = self.enterContext(patch("http.client.HTTPSConnection"))
        self.response = self.http.return_value.getresponse.return_value
        self.response.status = 200
        self.response.getheader.return_value = None

    def invoke(self, *flags: str, error: str = "") -> str:
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            status = prefetch.main(["--locked", *flags])
        self.assertEqual(status, 1 if error else 0, err.getvalue())
        if error:
            self.assertIn(error, err.getvalue())
            self.assertEqual(out.getvalue(), "")
        return out.getvalue()

    def test_offline_rehashes_full_set_without_network(self) -> None:
        report = self.invoke("--include-baseline", "--offline")
        self.assertEqual(
            {line.split()[0] for line in report.splitlines()}, {p.name for p in self.files.values()}
        )
        self.http.assert_not_called()

    def test_baseline_is_optional_but_never_silently_skipped(self) -> None:
        self.files[b"baseline.xmlSha256"].unlink()
        self.invoke("--offline")
        self.invoke("--offline", "--include-baseline", error="missing")
        self.http.assert_not_called()

    def test_changed_license_cache_is_never_repaired(self) -> None:
        path = self.files[b"bsd.sha256"]
        path.write_bytes(b"changed terms")
        self.invoke(error="digest")
        self.assertEqual(path.read_bytes(), b"changed terms")
        self.http.assert_not_called()

    def test_changed_shipped_notice_is_rejected(self) -> None:
        self.notice.write_bytes(b"shortened")
        self.invoke(error="digest")

    def test_unreviewed_lock_cannot_change_host(self) -> None:
        self.lock.write_bytes(self.lock.read_bytes().replace(b"deb.debian.org", b"example.org"))
        self.invoke(error="digest")
        self.http.assert_not_called()

    def test_unsupported_or_incomplete_source_set_never_reports_success(self) -> None:
        for field in ("schema", "generatorFormat", "sources"):
            with self.subTest(field=field):
                pins = json.loads(self.lock.read_bytes())
                if field == "sources":
                    del pins[field]["ids"]
                else:
                    pins[field] = 2
                original = self.lock.read_bytes()
                self.lock.write_text(json.dumps(pins))
                with patch.object(prefetch, "LOCK_SHA256", digest(self.lock.read_bytes())):
                    self.invoke("--offline", error="unsupported")
                self.lock.write_bytes(original)

    def test_symlink_is_not_an_accepted_cache_hit(self) -> None:
        path = self.files[b"ids.sha256"]
        target = self.root / "outside"
        path.rename(target)
        path.symlink_to(target)
        self.invoke("--offline", error="regular")

    def test_rejected_responses_never_publish_or_replace_data(self) -> None:
        path = self.files[b"apns.sha256"]
        path.unlink()
        before = {p: p.read_bytes() for p in self.cache.iterdir()}
        encoded = base64.b64encode(b"apns.sha256")
        for status, body, error in (
            (302, encoded, "HTTP 302"),
            (200, encoded + b"!", "base64"),
            (200, encoded[:-4], "digest"),
            (200, b"A" * (4194304 + 1), "size"),
        ):
            with self.subTest(status=status, error=error):
                self.response.status = status
                self.response.read.return_value = body
                self.invoke(error=error)
                self.assertEqual(before, {p: p.read_bytes() for p in self.cache.iterdir()})

    def test_retry_after_interrupted_download_stores_decoded_bytes(self) -> None:
        data = b"apns.sha256"
        path = self.files[data]
        path.unlink()
        self.response.read.side_effect = [
            TimeoutError("deadline"),
            TimeoutError("deadline"),
            base64.b64encode(data),
        ]
        for _ in range(2):
            self.invoke(error="deadline")
            self.assertFalse(path.exists())
        self.invoke()
        self.assertEqual(path.read_bytes(), data)

    def test_failed_deb_digest_precedes_unpacking(self) -> None:
        self.files[b"debian.sha256"].unlink()
        self.response.read.return_value = b"partial"
        with patch("subprocess.Popen") as unpack:
            self.invoke(error="digest")
            unpack.assert_not_called()

    def test_invalid_package_members_cannot_populate_cache(self) -> None:
        path = self.files[b"debian.xmlSha256"]
        path.unlink()
        for kind, size, error in (
            (tarfile.SYMTYPE, 0, "regular"),
            (tarfile.REGTYPE, 2097153, "size"),
            (tarfile.REGTYPE, 3, "digest"),
        ):
            with self.subTest(error=error), patch("subprocess.Popen") as popen:
                stream = io.BytesIO()
                with tarfile.open(fileobj=stream, mode="w") as archive:
                    member = tarfile.TarInfo(
                        "./usr/share/mobile-broadband-provider-info/serviceproviders.xml"
                    )
                    member.type, member.size = kind, size
                    archive.addfile(member, io.BytesIO(b"x" * size))
                stream.seek(0)
                process = MagicMock(stdout=stream)
                popen.return_value.__enter__.return_value = process
                self.invoke(error=error)
                self.assertFalse(path.exists())
