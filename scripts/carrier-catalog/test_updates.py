"""Monthly review uses the accepted offline inputs, not a live provider."""

import hashlib
import io
import json
import tempfile
import unittest
import xml.etree.ElementTree as ET
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from google.protobuf import text_format

import adapters
import check_updates as watch
import generate
import prefetch
from selection import digest

FIXTURE = generate.FOLDER / "fixtures/monthly"
REQUIRED = {
    "sources.lock.json",
    "v1.json",
    "catalog-manifest.json",
    "decisions.json",
    "review.json",
    "THIRD_PARTY_NOTICES.txt",
    "provenance.json",
    "v1.sha256",
    "summary.md",
}


class Monthly(unittest.TestCase):
    def setUp(self):
        self.inputs = dict(prefetch.load_sources())
        self.lock = json.loads((generate.FOLDER / "sources.lock.json").read_bytes())
        self.enterContext(patch("http.client.HTTPSConnection", side_effect=AssertionError))

    def test_release_is_reviewable_without_the_source_tree(self):
        release = json.loads((FIXTURE / "release.json").read_bytes())
        inputs = dict(prefetch.load_sources())
        inputs["operators"] = inputs["operators"].replace(release["remove"].encode(), b"")
        self.assertEqual(digest(inputs["operators"]), release["sha256"])
        files = watch.compare(FIXTURE)
        self.assertEqual(files, watch.compare(FIXTURE))
        report = json.loads(files["review.json"])
        self.assertEqual(report["changes"]["52507"]["network"], "removed")
        self.assertEqual(report["requiresReview"], ["52507"])
        self.assertEqual(files.keys(), REQUIRED)
        provenance = json.loads(files["provenance.json"])
        self.assertEqual(provenance["status"], "updates")
        self.assertEqual(provenance["changedFiles"], ["operators"])
        self.assertEqual(provenance["newAndroidChannels"], ["android18-release"])
        pins = json.loads(files["sources.lock.json"])["sources"]
        for key in ("operators", "opproto", "bsd"):
            self.assertEqual(pins[key]["revision"], release["revision"])
            self.assertIn("/+/" + release["revision"] + "/", pins[key]["url"])
        self.assertEqual(pins["operators"]["sha256"], release["sha256"])
        manifest = json.loads(files["catalog-manifest.json"])
        self.assertEqual(manifest["lockSha256"], digest(files["sources.lock.json"]))
        self.assertEqual(manifest["noticesSha256"], digest(files["THIRD_PARTY_NOTICES.txt"]))
        self.assertEqual(files["v1.sha256"], (digest(files["v1.json"]) + "  v1.json\n").encode())
        self.assertEqual(
            digest((generate.FOLDER / "sources.lock.json").read_bytes()), prefetch.LOCK_SHA256
        )
        generate.accepted(prefetch.ROOT)

    def metadata(self, version, sha):
        name = watch.PACKAGE
        return (
            f"Package: {name}\nArchitecture: all\nVersion: {version}\n"
            f"Filename: pool/main/m/{name}/{name}_{version}_all.deb\nSHA256: {sha}\n"
        )

    def scheduled(self, data, *, moved=False, wrong_hash=False):
        """Mock authenticated metadata and immutable trees, not the comparison."""
        sources = self.lock["sources"]
        channel = self.lock["androidChannel"]
        rev = "a" * 40
        refs = [
            {channel: rev, "android19-release": rev, "android20-release\n::error::": rev},
            {channel: sources["ids"]["revision"], "android19-release": rev},
            {"main": sources["operators"]["revision"]},
        ]
        after = [{channel: "b" * 40}, *refs[1:]] if moved else refs
        self.enterContext(patch.object(watch, "heads", side_effect=refs + after))
        blob = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
        entry = {
            "name": "apns-full-conf.xml",
            "type": "blob",
            "mode": 0o100644,
            "id": "0" * 40 if wrong_hash else blob,
        }
        commit = {"commit": rev, "committer": {"time": "Wed, 30 Dec 2026 06:00:00 +0000"}}
        self.enterContext(
            patch.object(watch, "gitiles", side_effect=[commit, {"entries": [entry]}])
        )
        self.enterContext(patch.object(prefetch, "download", return_value=data))
        self.enterContext(patch.object(prefetch, "load_sources", return_value=self.inputs))
        pin = sources["debian"]
        meta = self.metadata(pin["revision"], pin["sha256"])
        self.enterContext(patch.object(watch, "stable_metadata", return_value=meta))
        return watch.compare()

    def test_unrelated_commit_does_not_change_any_pin(self):
        files = self.scheduled(self.inputs["apns"])
        self.assertEqual(json.loads(files["provenance.json"])["status"], "unchanged")
        self.assertEqual(json.loads(files["review.json"])["requiresReview"], [])
        self.assertEqual(digest(files["sources.lock.json"]), prefetch.LOCK_SHA256)
        self.assertEqual(files["v1.json"], Path("deployment/carriers/v1.json").read_bytes())
        self.assertNotIn(b"::error::", files["summary.md"])
        self.assertIn(b"android19-release", files["summary.md"])

    def test_password_only_change_redacted_outside_data(self):
        marker = b'mcc="204"\n      mnc="65"'
        self.assertEqual(self.inputs["apns"].count(marker), 1)
        xml = self.inputs["apns"].replace(marker, marker + b' password="fixture-only"')
        files = self.scheduled(xml)
        report = json.loads(files["review.json"])
        self.assertEqual(report["requiresReview"], ["20465"])
        self.assertEqual(report["changes"]["20465"]["fields"], ["password"])
        self.assertIn(b"fixture-only", files.pop("v1.json"))
        for data in files.values():
            self.assertNotIn(b"fixture-only", data)

    def test_withheld_networks_still_report_conflicts_and_password_edits(self):
        raw = self.inputs["apns"]
        additions = (
            b'<apn mcc="204" mnc="21" apn="probe.a" type="default"/>'
            b'<apn mcc="204" mnc="21" apn="probe.b" type="default"/>'
        )
        for code, states in (
            ("20421", ["no-data", "conflicting"]),
            ("33818", ["conflicting", "conflicting"]),
            ("20407", ["restricted", "restricted"]),
        ):
            with self.subTest(code=code):
                if code == "20421":
                    data = raw.replace(b"</apns>", additions + b"</apns>")
                else:
                    marker = f'mcc="{code[:3]}"\n      mnc="{code[3:]}"'.encode()
                    end = raw.index(b"/>", raw.index(marker))
                    data = raw[:end] + b' password="only-secret"' + raw[end:]
                files = self.scheduled(data)
                report = json.loads(files["review.json"])
                self.assertEqual(report["requiresReview"], [code])
                self.assertIn(b"Codes requiring review: 1.", files["summary.md"])
                change = report["changes"][code]
                self.assertEqual(change["change"], "omitted")
                self.assertEqual(change["states"], states)
                delta = change["evidence"]["android"]
                if code == "20421":
                    self.assertIn("apn", delta["fields"])
                    self.assertNotIn("username", delta["fields"])
                    self.assertNotIn("password", delta["fields"])
                    self.assertEqual(delta["added"], 2)
                    self.assertEqual(delta["after"], {"data": 2})
                else:
                    self.assertEqual(delta["fields"], ["password"])
                    disposition = "restricted" if code == "20407" else "data"
                    self.assertEqual(delta["before"], {disposition: 1})
                    self.assertEqual(delta["after"], {disposition: 1})
                self.assertNotIn(code, json.loads(files["v1.json"])["entries"])
                for content in files.values():
                    self.assertNotIn(b"only-secret", content)
                    self.assertNotIn(b"probe.a", content)

    def test_multiple_sources_and_same_column_totals_do_not_hide_changes(self):
        def propose(folder, lock, inputs):
            # Preserve the reviewed XML preamble while modifying one Debian setting.
            xml = inputs["debian.xml"]
            root = ET.fromstring(xml)
            apn = root.find("country/provider/gsm/apn")
            ET.SubElement(apn, "username").text = "only-secret"
            inputs["debian.xml"] = xml.partition(b"<serviceproviders")[0] + ET.tostring(root)
            lock["sources"]["debian"]["xmlSha256"] = digest(inputs["debian.xml"])
            ids, operators = adapters.schemas(inputs)
            db = adapters.parse(operators, inputs["operators"])
            host = next(m for m in db.mno if "52507" in m.data.mccmnc)
            self.assertEqual(sorted(host.data.mccmnc), ["52501", "52502", "52507"])
            host.data.mobile_apn[0].password = "only-secret"
            carriers = adapters.parse(ids, inputs["ids"])
            carrier = next(
                c
                for c in carriers.carrier_id
                if any("20421" in a.mccmnc_tuple for a in c.carrier_attribute)
            )
            carrier.carrier_attribute.add(mccmnc_tuple=["20421"])
            for key, message in (("ids", carriers), ("operators", db)):
                header = inputs[key].partition(b"mno {")[0] if key == "operators" else b""
                inputs[key] = header + text_format.MessageToString(message).encode()
                lock["sources"][key]["sha256"] = digest(inputs[key])
            return []

        with patch.object(watch, "fixture_sources", propose):
            files = watch.compare(FIXTURE)
        report = json.loads(files["review.json"])
        self.assertEqual(report["requiresReview"], ["20421", "21303", "52501", "52502", "52507"])
        changes = report["changes"]
        self.assertEqual(changes["21303"]["evidence"]["debian"]["fields"], ["username"])
        self.assertEqual(changes["52507"]["evidence"]["shill"]["fields"], ["password"])
        for code in ("52501", "52502"):
            self.assertEqual(changes[code]["states"], ["held", "held"])
            self.assertEqual(changes[code]["evidence"]["shill"]["fields"], ["password"])
            self.assertNotIn(code, json.loads(files["v1.json"])["entries"])
        self.assertEqual(changes["20421"]["evidence"]["android"]["after"], {"ignored": 1})
        for data in files.values():
            self.assertNotIn(b"only-secret", data)

        def row(apn, login):
            return adapters.Row("android", "20421", "default", (apn, login, ""))

        prior = [row("a", "x"), row("b", "y")]
        self.assertEqual(watch.evidence_delta(prior, prior[::-1]), {})
        swapped = [row("a", "y"), row("b", "x")]
        self.assertEqual(
            watch.evidence_delta(prior, swapped)["android"]["fields"], ["associations"]
        )

    def test_moving_branch_and_wrong_git_blob_fail(self):
        for option in ("moved", "wrong_hash"):
            with self.subTest(option=option), self.assertRaises(prefetch.Rejected):
                self.scheduled(self.inputs["apns"], **{option: True})

    def test_mixed_channel_and_mismatched_fixture_fail(self):
        release = json.loads((FIXTURE / "release.json").read_bytes())
        with tempfile.TemporaryDirectory() as tmp:
            for edit in ({"channel": "android18-release"}, {"sha256": "0" * 64}):
                Path(tmp, "release.json").write_text(json.dumps(release | edit))
                with self.assertRaises(prefetch.Rejected):
                    watch.compare(Path(tmp))

    def test_schema_and_license_drift_hold_before_compilation(self):
        for key, field in (
            ("opproto", "schemaChanges"),
            ("idproto", "schemaChanges"),
            ("bsd", "licenseChanges"),
            ("bp", "licenseChanges"),
            ("debian.copyright", "licenseChanges"),
        ):

            def change(folder, lock, inputs):
                inputs[key] += b"fixture-only"
                return []

            with (
                self.subTest(key=key),
                patch.object(watch, "fixture_sources", change),
                patch.object(generate, "build", side_effect=AssertionError),
            ):
                files = watch.compare(FIXTURE)
                self.assertEqual(
                    files.keys(), {"provenance.json", "sources.lock.json", "summary.md"}
                )
                result = json.loads(files["provenance.json"])
                self.assertEqual(result["status"], "hold")
                self.assertEqual(result[field], [key])
                self.assertNotIn(b"fixture-only", files["summary.md"])

    def test_xml_version_and_header_hold(self):
        for before, after in ((b'version="8"', b'version="9"'), (b"Apache", b"Other")):
            files = self.scheduled(self.inputs["apns"].replace(before, after))
            self.assertEqual(json.loads(files["provenance.json"])["status"], "hold")
            self.assertNotIn("v1.json", files)

    def test_debian_order_and_authenticated_hash_before_extraction(self):
        pin = self.lock["sources"]["debian"]
        with patch.object(prefetch, "download", return_value=self.inputs["debian"]) as get:
            watch.debian_source(pin, {}, self.metadata("20250613-2", "0" * 64))
            get.assert_not_called()
            with self.assertRaises(prefetch.Rejected):
                watch.debian_source(pin, {}, self.metadata("20261111-10", "0" * 64))
            with self.assertRaises(prefetch.Rejected):
                watch.debian_source(pin, {}, self.metadata("20261111-1", "0" * 64))
            with self.assertRaises(prefetch.Rejected):
                watch.debian_source(pin, {}, self.metadata("20261112-1~rc1", "0" * 64))
            inputs = {}
            pin["revision"] = "20261111-0"
            watch.debian_source(pin, inputs, self.metadata("20261111-1", pin["sha256"]))
            self.assertEqual(inputs["debian.xml"], self.inputs["debian.xml"])
            self.assertEqual(inputs["debian.copyright"], self.inputs["debian.copyright"])

    def test_failed_archive_authentication_never_uses_cached_metadata(self):
        def failed(tool, *options, timeout):
            self.assertEqual(tool, "apt-get")
            self.assertEqual(options[-1], "update")
            self.assertIn("-oDir::Etc::sourceparts=-", options)
            self.assertIn("-oAcquire::AllowInsecureRepositories=false", options)
            self.assertIn("-oAcquire::Check-Valid-Until=true", options)
            source = Path(options[0].split("=", 1)[1]).read_text()
            self.assertEqual(
                source,
                "deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] "
                "https://deb.debian.org/debian stable main\n",
            )
            raise OSError("signature rejected")

        with (
            patch.object(Path, "is_file", return_value=True),
            patch.object(watch, "command", failed),
            self.assertRaisesRegex(OSError, "signature rejected"),
        ):
            watch.stable_metadata()

    def test_gitiles_requires_complete_prefixed_metadata_and_common_channel(self):
        with patch("http.client.HTTPSConnection") as connect:
            response = connect.return_value.getresponse.return_value
            response.status = 200
            response.getheader.return_value = None
            url = "https://android.googlesource.com/device/sample"
            response.read.return_value = b"{}"
            with self.assertRaises(prefetch.Rejected):
                watch.heads(url)
            response.read.return_value = b")]}'\n" + b'{"refs/heads/test":{"value":"a"}}'
            self.assertEqual(watch.heads(url), {"test": "a"})
            response.getheader.return_value = "400"
            with self.assertRaises(prefetch.Rejected):
                watch.heads(url)
        with (
            patch.object(
                watch,
                "heads",
                side_effect=[
                    {self.lock["androidChannel"]: self.lock["sources"]["apns"]["revision"]},
                    {"android18-release": "b" * 40},
                    {"main": "c" * 40},
                ],
            ),
            self.assertRaises(KeyError),
        ):
            watch.git_sources(self.lock, self.inputs)

    def test_stale_commit_and_malformed_protobuf_fail(self):
        with self.assertRaises(prefetch.Rejected):
            watch.repin(self.lock["sources"], ["ids"], "a" * 40, "2001-01-01", self.inputs)

        def broken(folder, lock, inputs):
            inputs["operators"] = b"mno { invalid"
            lock["sources"]["operators"]["sha256"] = digest(inputs["operators"])
            return []

        with patch.object(watch, "fixture_sources", broken), self.assertRaises(ValueError):
            watch.compare(FIXTURE)

    def test_independent_faults_prevent_even_hold_publication(self):
        data = self.inputs
        faults = {
            "operators": data["operators"].partition(b"mno {")[0] + b"mno { invalid",
            "ids": b"carrier_id { invalid",
            "apns": b'<apns version="8"><broken/></apns>',
            "debian.xml": b'<serviceproviders format="2.0"><country/></serviceproviders>',
        }
        for schema, other in (
            ("idproto", "operators"),
            ("opproto", "ids"),
            ("opproto", "apns"),
            ("idproto", "debian.xml"),
            ("idproto", "ids"),
            ("opproto", "operators"),
            ("bsd", "ids"),
            ("bp", "operators"),
        ):
            with self.subTest(drift=schema, broken=other):
                self.check_failure({schema: data[schema] + b"\n", other: faults[other]})
        for key in ("ids", "operators", "debian.xml", "apns"):
            with self.subTest(xml_drift=key):
                version = "debian.xml" if key == "apns" else "apns"
                drift = data[version].replace(b'format="2.0"', b'format="3.0"')
                drift = drift.replace(b'version="8"', b'version="9"')
                self.check_failure({version: drift, key: faults[key]})
        # Structurally valid rows with no usable census are failures as well.
        with self.subTest(empty_census="apns"):
            xml = data["apns"].partition(b"<apns")[0]
            xml += b'<apns version="8"><apn mcc="204" mnc="21" type="ims"/></apns>'
            self.check_failure({"opproto": data["opproto"] + b"\n", "apns": xml})

    def check_failure(self, edits):
        def propose(lock, inputs):
            inputs.update(edits)
            for key, value in edits.items():
                if key == "debian.xml":
                    lock["sources"]["debian"]["xmlSha256"] = digest(value)
                else:
                    lock["sources"][key]["sha256"] = digest(value)
            return []

        out, err = io.StringIO(), io.StringIO()
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(watch, "OUTPUT", Path(tmp, "monthly")),
            patch.object(prefetch, "load_sources", return_value=self.inputs),
            patch.object(watch, "stable_metadata", return_value="offline"),
            patch.object(watch, "debian_source"),
            patch.object(watch, "git_sources", propose),
            redirect_stderr(err),
            redirect_stdout(out),
        ):
            status = watch.main(["--scheduled", "--output", str(watch.OUTPUT)])
            self.assertEqual(status, 1)
            self.assertEqual(err.getvalue(), watch.FAILURE + "\n")
            self.assertEqual(out.getvalue(), "")
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_failure_is_diagnostic_only_even_with_provider_markup(self):
        def missing(folder, lock, inputs):
            del inputs["operators"]
            return []

        def malformed(folder, lock, inputs):
            inputs["apns"] += b"<fixture-only>"
            return []

        for failure in (missing, malformed, TimeoutError("::error::fixture-only")):
            err, out = io.StringIO(), io.StringIO()
            with (
                patch.object(watch, "fixture_sources", side_effect=failure),
                patch.object(generate, "publish_candidate") as publish,
                redirect_stderr(err),
                redirect_stdout(out),
            ):
                status = watch.main(["--fixture", str(FIXTURE), "--output", str(watch.OUTPUT)])
                self.assertEqual(status, 1)
                publish.assert_not_called()
                self.assertEqual(out.getvalue(), "")
                self.assertEqual(err.getvalue(), watch.FAILURE + "\n")

    def test_dirty_and_interrupted_output_cannot_publish_a_partial_set(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp, "monthly")
            files = watch.compare(FIXTURE)
            for _ in range(2):
                with patch.object(Path, "rename", side_effect=KeyboardInterrupt):
                    with self.assertRaises(KeyboardInterrupt):
                        generate.publish_candidate(files, target)
                self.assertEqual(list(Path(tmp).iterdir()), [])
            generate.publish_candidate(files, target)
            generate.publish_candidate(files, target)
            (target / "v1.json").write_bytes(b"dirty")
            with self.assertRaises(prefetch.Rejected):
                generate.publish_candidate(files, target)
            self.assertEqual((target / "v1.json").read_bytes(), b"dirty")

    def test_tracked_output_is_refused(self):
        with redirect_stderr(io.StringIO()), patch.object(watch, "compare") as compare:
            self.assertEqual(watch.main(["--scheduled", "--output", "deployment/carriers"]), 1)
            compare.assert_not_called()

    def test_schedule_is_read_only_and_not_a_release(self):
        workflow = Path(".github/workflows/carrier-catalog-watch.yml").read_text()
        self.assertIn('on:\n  schedule:\n    - cron: "17 6 1 * *"\n\npermissions:', workflow)
        self.assertIn("permissions:\n  contents: read\n\nconcurrency:", workflow)
        self.assertIn("persist-credentials: false", workflow)
        self.assertIn("cancel-in-progress: true", workflow)
        self.assertIn("retention-days: 35", workflow)
        self.assertNotRegex(
            workflow, r"(: write|workflow_dispatch|secrets\.|git push|gh pr|gh issue)"
        )
