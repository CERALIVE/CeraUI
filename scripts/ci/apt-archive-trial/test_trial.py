# /// script
# requires-python = ">=3.11"
# dependencies = ["pyyaml"]
# ///
"""Run locally with python3 -B scripts/ci/apt-archive-trial/test_trial.py."""

import json
import os
import tempfile
import unittest
from pathlib import Path

import yaml

import trial

HERE = Path(__file__).resolve().parent
NAME = "sample_1%3a2.0-3_amd64.deb"
RECORD = """Package: sample
Version: 1:2.0-3
Architecture: amd64
Filename: pool/main/s/sample/sample_2.0-3_amd64.deb
Size: 3
SHA256: ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
"""
INDEX = "frontend test:e2e:install-deps | Fetched 12.3 MB in 2s (6150 kB/s)\n"
ORIGIN = "frontend test:e2e:install-deps | Fetched 3 B in 1s (3 B/s)\n"
V3_NAME = "xfonts-utils_1%3a7.7+7build1_amd64v3.deb"
V3_RECORD = """Package: xfonts-utils
Version: 1:7.7+7build1
Architecture: amd64
Architecture-Variant: amd64v3
Filename: pool/main/x/xfonts-utils/xfonts-utils_7.7+7build1_amd64v3.deb
Size: 3
SHA256: ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
"""


class Trial(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory(dir=HERE)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.cache = self.root / "cache"
        self.cache.mkdir()
        self.archives = self.root / "archives"
        self.archives.mkdir()
        self.used = self.archives / NAME
        (self.root / "used").write_text(f"{self.used}\n")

    def test_cold_seed_and_exact_warm_delivery(self) -> None:
        for phase in ("control", "populate", "warm"):
            with self.subTest(phase=phase):
                trial.stage(self.root, phase, RECORD)
                if phase != "warm":
                    self.assertFalse(self.used.exists())
                    self.used.write_bytes(b"abc")
                self.assertEqual(self.used.read_bytes(), b"abc")
                log = INDEX if phase == "warm" else INDEX + ORIGIN
                result = trial.measure(self.root, RECORD, log)
                self.assertEqual(result["origin_bytes"], 0 if phase == "warm" else 3)
                self.assertEqual(result["reused_bytes"], 3 if phase == "warm" else 0)
                self.assertEqual(result["index_fetched"], "12.3 MB")
                self.assertEqual((self.cache / NAME).exists(), phase != "control")
                self.used.unlink()

    def test_mixed_ubuntu_receipts_survive_seed_and_warm_restore(self) -> None:
        index = "frontend test:e2e:install-deps: Fetched 6216 kB in 1s (11.4 MB/s)\n"
        origin = (
            "frontend test:e2e:install-deps: Fetched 36.3 MB in 7min 42s (78.5 kB/s)\n"
        )
        universal = RECORD.replace("sample", "fonts").replace("amd64", "all")
        records = "\n".join([V3_RECORD, universal, RECORD])
        paths = [
            self.archives / V3_NAME,
            self.archives / "fonts_1%3a2.0-3_all.deb",
            self.used,
        ]
        (self.root / "used").write_text("".join(f"{p}\n" for p in paths))
        for phase in ("control", "populate", "warm"):
            trial.stage(self.root, phase, records)
            if phase != "warm":
                for path in paths:
                    with path.open("xb") as out:
                        out.write(b"abc")
            self.assertCountEqual(trial.entries(self.archives), paths)
            log = index if phase == "warm" else index + origin
            totals = trial.measure(self.root, records, log)
            self.assertEqual(totals["index_fetched"], "6216 kB")
            self.assertEqual(
                totals["archive_fetched"], "0 B" if phase == "warm" else "36.3 MB"
            )
            self.assertEqual(totals["origin_bytes"], 0 if phase == "warm" else 9)
            self.assertEqual(totals["reused_bytes"], 9 if phase == "warm" else 0)
            for path in paths:
                path.unlink()

    def test_wrong_variant_is_a_miss_even_with_matching_digest(self) -> None:
        plain = V3_NAME.replace("amd64v3", "amd64")
        ordinary = V3_RECORD.replace("Architecture-Variant: amd64v3\n", "").replace(
            "amd64v3", "amd64"
        )
        for name, records in [(plain, V3_RECORD), (V3_NAME, ordinary)]:
            with self.subTest(name=name):
                root = self.root / name
                (root / "cache").mkdir(parents=True)
                (root / "archives").mkdir()
                (root / "cache" / name).write_bytes(b"abc")
                trial.stage(root, "warm", records)
                self.assertEqual(list((root / "archives").iterdir()), [])

    def test_invalid_entries_fall_back_without_trusting_cache_metadata(self) -> None:
        (self.cache / "manifest").write_text(RECORD)
        cached = self.cache / NAME
        for bad in ("same-length", "short", "symlink", "fifo", "stale", "missing"):
            with self.subTest(bad=bad):
                if bad == "symlink":
                    cached.symlink_to(self.root / "target")
                    (self.root / "target").write_bytes(b"abc")
                if bad == "fifo":
                    os.mkfifo(cached)
                if bad in {"same-length", "short", "stale"}:
                    cached.write_bytes(
                        {"short": b"a", "stale": b"abc"}.get(bad, b"xyz")
                    )
                records = RECORD.replace("1:2", "1:3") if bad == "stale" else RECORD
                trial.stage(self.root, "warm", records)
                self.assertEqual(list(self.archives.iterdir()), [])
                self.used.write_bytes(b"abc")
                result = trial.measure(self.root, RECORD, INDEX + ORIGIN)
                self.assertEqual(result["origin_bytes"], 3)
                self.used.unlink()
                cached.unlink(missing_ok=True)

    def test_corrupt_origin_or_incomplete_measurement_cannot_seed(self) -> None:
        trial.stage(self.root, "populate", "")
        self.used.write_bytes(b"abc")
        for data, records, log in [
            (b"xyz", RECORD, INDEX + ORIGIN),
            (b"abc", "", INDEX + ORIGIN),
            (b"abc", RECORD.replace("Size: 3", "Size: 4"), INDEX + ORIGIN),
            (b"abc", RECORD, INDEX),
            (b"abc", RECORD, ""),
        ]:
            self.used.write_bytes(data)
            with self.assertRaises(trial.Invalid):
                trial.measure(self.root, records, log)
            self.assertEqual(list(self.cache.iterdir()), [])

    def test_empty_or_foreign_dpkg_receipt_is_not_use(self) -> None:
        trial.stage(self.root, "control", "")
        self.used.write_bytes(b"abc")
        for text in ("", str(self.cache / NAME), f"{self.used}\n{self.used}\n"):
            (self.root / "used").write_text(text)
            with self.assertRaises(trial.Invalid):
                trial.measure(self.root, RECORD, INDEX + ORIGIN)

    def test_partial_hit_counts_only_installed_bytes(self) -> None:
        records = RECORD + "\n" + RECORD.replace("sample", "second")
        (self.cache / NAME).write_bytes(b"abc")
        trial.stage(self.root, "warm", records)
        missing = self.archives / NAME.replace("sample", "second")
        missing.write_bytes(b"abc")
        (self.root / "used").write_text(f"{missing}\n{self.used}\n")
        result = trial.measure(self.root, records, INDEX + ORIGIN)
        self.assertEqual(result["reused_bytes"], 3)
        self.assertEqual(result["origin_bytes"], 3)
        self.assertEqual(result["archive_fetched"], "3 B")

    def test_browser_evidence_ignores_suffix_and_requires_size(self) -> None:
        log = "pw:install -- download complete, size: 123 +1s\n"
        self.assertEqual(trial.browser_bytes(log + log), 246)
        for bad in ("", log.replace("123", "0"), log.replace("123", "unknown")):
            with self.assertRaises(trial.Invalid):
                trial.browser_bytes(bad)

    def test_shared_archive_and_unknown_phase_refused(self) -> None:
        with self.assertRaises(trial.Invalid):
            trial.stage(self.root, "save", "")
        self.used.write_bytes(b"abc")
        with self.assertRaises(trial.Invalid):
            trial.stage(self.root, "control", "")

    def test_branch_matrix_and_cache_contract(self) -> None:
        path = HERE.parents[2] / ".github/workflows/apt-archive-trial.yml"
        flow = yaml.load(path.read_text(), Loader=yaml.BaseLoader)
        self.assertEqual(
            flow["on"], {"push": {"branches": ["ci/apt-archive-trial-885"]}}
        )
        self.assertEqual(flow["permissions"], {"contents": "read"})
        self.assertEqual(flow["concurrency"]["cancel-in-progress"], "true")
        (job,) = flow["jobs"].values()
        matrix = job["strategy"]["matrix"]
        value = matrix["phase"].removeprefix("${{ fromJSON('").removesuffix("') }}")
        self.assertIn(json.loads(value), [["control"], ["populate"], ["warm"]])
        lanes = [
            "guardrails",
            "desktop1",
            "desktop2",
            "desktop3",
            "desktop4",
            "desktop5",
            "mobile1",
            "mobile2",
            "mobile3",
        ]
        for phase in ("control", "warm", "populate"):
            profiles = [
                lane
                for lane in matrix["profile"]
                if {"phase": phase, "profile": lane} not in matrix["exclude"]
            ]
            self.assertEqual(profiles, lanes[:1] if phase == "populate" else lanes)
        actions = [step for step in job["steps"] if "uses" in step]
        checkout, node, bun, restore, save, lookup = actions
        self.assertEqual(checkout["with"]["persist-credentials"], "false")
        self.assertEqual(node["with"]["package-manager-cache"], "false")
        self.assertEqual(bun["with"]["no-cache"], "true")
        self.assertEqual(restore["uses"], "actions/cache/restore@v6")
        self.assertEqual(save["uses"], "actions/cache/save@v6")
        self.assertEqual(lookup["uses"], restore["uses"])
        self.assertEqual(lookup["with"]["lookup-only"], "true")
        self.assertEqual(restore["if"], "matrix.phase == 'warm'")
        self.assertEqual(save["if"], "matrix.phase == 'populate'")
        self.assertEqual(lookup["if"], save["if"])
        self.assertEqual(restore["with"], save["with"])
        self.assertEqual(set(save["with"]), {"path", "key"})


if __name__ == "__main__":
    unittest.main()
