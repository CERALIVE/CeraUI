"""Offline catalog behavior, using the pinned cache and synthetic settings only."""

import io
import json
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from google.protobuf import text_format

import adapters
import generate
import prefetch
from adapters import Row
from selection import Snapshot, compare, digest, encode, resolve, select

WEB = ("web", "", "")
DEB = Row("debian", "23217", "internet", WEB, "postpaid")
ANDROID = Row("android", "23217", "default", WEB)
SHILL = Row("shill", "23217", "default", WEB)


class Decisions(unittest.TestCase):
    def test_only_full_absence_retires_non_debian_codes_across_prior_states(self):
        neutral = Row("android", "23217", "identity", ("", "", ""))
        other = Row("shill", "23217", "default", ("other", "", ""))
        restricted = Row("android", "23217", "default", WEB, reasons=("gid1",))
        for rows in ([neutral], [ANDROID], [restricted], [ANDROID, other], [SHILL, neutral]):
            with self.subTest(rows=rows):
                prior, _, _ = select({"23217": rows}, None)
                absent, changes, _ = select({"23217": []}, prior)
                self.assertEqual(absent.decisions["23217"]["state"], "held")
                self.assertEqual(changes["23217"]["network"], "removed")
                returned, _, _ = select({"23217": [ANDROID]}, absent)
                self.assertNotIn("23217", returned.entries)
                present, changes, _ = select({"23217": [neutral]}, prior)
                self.assertNotIn("network", changes["23217"])
                state = present.decisions["23217"]["state"]
                self.assertEqual(state, "held" if prior.entries else "no-data")

    def test_only_matching_profiles_combine_plan_metadata(self):
        other = Row("debian", "23217", "internet", WEB, "prepaid")
        unknown = Row("debian", "23217", "internet", WEB, "future-plan")
        for rows, expected in (
            ([ANDROID], "unspecified"),
            ([SHILL], "unspecified"),
            ([SHILL, DEB, ANDROID], "postpaid"),
            ([DEB, other], "both"),
            ([DEB, unknown], "unspecified"),
        ):
            self.assertEqual(resolve(rows)[0], (*WEB, expected))

    def test_no_majority_or_partial_login_and_no_leak_in_reports(self):
        for settings in (("Web", "", ""), ("web", "marker", ""), ("web", "", "marker")):
            other = Row("android", "23217", "default", settings)
            entry, decision = resolve([DEB, SHILL, other])
            self.assertIsNone(entry)
            self.assertIn("tuple-conflict", decision["reasons"])
            self.assertNotIn(b"marker", encode(decision))

    def test_restrictions_and_inexpressible_requirements_survive_equal_votes(self):
        for kwargs in (
            {"reasons": ("gid1",)},
            {"auth": "PAP"},
            {"auth": "CHAP"},
            {"auth": "PAP_OR_CHAP"},
            {"ip": "IPV6"},
            {"roaming": "IPV4"},
        ):
            conditional = Row("android", "23217", "default", WEB, **kwargs)
            self.assertIsNone(resolve([DEB, conditional])[0])
        none = Row("android", "23217", "default", WEB, auth="NONE", ip="IPV4V6")
        self.assertEqual(resolve([none, DEB])[0], (*WEB, "postpaid"))
        chap = Row("shill", "23217", "default", WEB, auth="CHAP")
        self.assertIn("auth-conflict", resolve([none, chap])[1]["reasons"])

    def test_lost_code_and_later_reappearance_require_review(self):
        first, _, _ = select({"23217": [DEB]}, None)
        retired, changes, _ = select({"23217": []}, first)
        self.assertEqual(changes["23217"]["change"], "removed")
        for rows in ([], [SHILL], [DEB, ANDROID]):
            pending, _, _ = select({"23217": rows}, retired)
            self.assertEqual(pending.entries, {})
            self.assertEqual(pending.decisions["23217"]["state"], "held")
        reviewed = {"23217": "provider-returned"}
        for rows in ([], [SHILL, Row("android", "23217", "default", ("other", "", ""))]):
            with self.assertRaises(adapters.InvalidSource):
                select({"23217": rows}, retired, reviewed)
        restored, _, _ = select({"23217": [DEB]}, retired, reviewed)
        self.assertEqual(restored.entries["23217"], (*WEB, "postpaid"))
        self.assertEqual(restored.decisions["23217"]["reinstatement"], "provider-returned")

    def test_current_disagreement_with_accepted_entry_is_explicit_not_a_vote(self):
        prior, _, _ = select({"23217": [DEB]}, None)
        other = Row("debian", "23217", "internet", ("web", "", "marker"), "postpaid")
        revised, changes, _ = select({"23217": [other]}, prior)
        self.assertEqual(revised.entries["23217"], (*other.settings, "postpaid"))
        self.assertEqual(changes["23217"]["fields"], ["password"])
        self.assertNotIn(b"marker", encode(changes))
        ambiguous, changes, _ = select({"23217": [other, SHILL]}, prior)
        self.assertEqual(ambiguous.entries, {})
        self.assertEqual(changes["23217"]["change"], "removed")
        self.assertIn("tuple-conflict", ambiguous.decisions["23217"]["reasons"])

    def test_qualifier_or_login_alone_triggers_review(self):
        for i, field in enumerate(("apn", "username", "password", "plan")):
            old = (*WEB, "both")
            new = (*old[:i], "prepaid", *old[i + 1 :])
            self.assertEqual(compare(old, new)["fields"], [field])


class Candidate(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.inputs = prefetch.load_sources(include_baseline=True)
        cls.lock = (generate.FOLDER / "sources.lock.json").read_bytes()
        cls.files = generate.build(cls.inputs, cls.lock, None)

    def test_monthly_withdrawal_of_conflict_and_mvno_needs_review_before_restoration(self):
        inputs = prefetch.load_sources()
        db = adapters.parse(adapters.schemas(inputs)[1], inputs["operators"])
        hosts = {c: next(m for m in db.mno if c in m.data.mccmnc) for c in ("52507", "312620")}
        for code, host in hosts.items():
            host.data.mccmnc.remove(code)

        def refresh(previous, reviewed=False):
            blob = text_format.MessageToString(db).encode()
            pins = json.loads(self.lock)
            pins["sources"]["operators"]["sha256"] = digest(blob)
            lock = encode(pins)
            reasons = dict.fromkeys(hosts, "provider-returned")
            review = generate.Review(digest(lock), reasons) if reviewed else None
            files = generate.build(inputs | {"operators": blob}, lock, previous, review=review)
            return snapshot(files), json.loads(files["review.json"])

        def snapshot(files):
            entries = json.loads(files["v1.json"])["entries"]
            ledger = json.loads(files["decisions.json"])
            return Snapshot({k: tuple(v) for k, v in entries.items()}, ledger)

        absent, report = refresh(snapshot(self.files))
        self.assertEqual(report["requiresReview"], sorted(hosts))
        again, report = refresh(absent)
        self.assertEqual(report["requiresReview"], [])
        for code, host in hosts.items():
            self.assertEqual(again.decisions[code]["state"], "held")
            self.assertIn(code, report["held"])
            single = db.mno.add(data={"uuid": "fixture-" + code, "mccmnc": [code]}).data
            single.mobile_apn.add().CopyFrom(host.data.mobile_apn[0])
        pending, report = refresh(again)
        self.assertEqual(report["requiresReview"], sorted(hosts))
        for code in hosts:
            self.assertIn(code, report["held"])
            self.assertNotIn(code, pending.entries)
            self.assertEqual(report["changes"][code]["network"], "returned")
        restored, _ = refresh(again, reviewed=True)
        replay, report = refresh(restored)
        self.assertEqual(report["requiresReview"], [])
        for code in hosts:
            self.assertIn(code, replay.entries)
            self.assertEqual(replay.decisions[code]["reinstatement"], "provider-returned")

    def test_real_debian_changes_are_reported_even_for_withheld_examples(self):
        report = json.loads(self.files["review.json"])
        diff = report["debian"]
        self.assertEqual(report["totals"]["baseline"]["codes"], 812)
        self.assertEqual(report["totals"]["debian"]["codes"], 833)
        self.assertEqual(
            {c for c, d in diff.items() if d.get("network") == "removed"},
            {"24204", "24207", "24208"},
        )
        self.assertEqual(
            {c: d["fields"] for c, d in diff.items() if d["change"] == "changed"},
            {
                "20815": ["username", "password"],
                "20825": ["username", "password"],
                "23208": ["username", "password"],
                "311480": ["plan"],
            },
        )
        for code in ("45400", "45412"):
            self.assertEqual(diff[code]["states"], ["example", "restricted"])

    def test_exact_payload_and_complete_census(self):
        catalog = self.files["v1.json"]
        entries = json.loads(catalog)["entries"]
        manifest = json.loads(self.files["catalog-manifest.json"])
        decisions = json.loads(self.files["decisions.json"])
        report = json.loads(self.files["review.json"])
        self.assertEqual(catalog, encode({"version": 1, "entries": entries}))
        self.assertEqual(manifest["catalogSha256"], digest(catalog))
        self.assertLessEqual(len(catalog), 131072)
        self.assertEqual(len(decisions), 2075)
        self.assertEqual(decisions.keys(), report["changes"].keys())
        self.assertEqual(
            entries.keys(), {k for k, d in decisions.items() if d["state"] == "example"}
        )
        self.assertEqual(entries["26221"], ["web", "", "", "unspecified"])
        for c in ("23217", "45400", "45412", "311588"):
            self.assertNotIn(c, entries)
            self.assertIn("restricted", decisions[c]["reasons"])
        for c in ("24204", "24207", "24208"):
            self.assertNotIn(c, entries)
            self.assertIn("debian-withdrawal", decisions[c]["reasons"])
        for code, change in report["changes"].items():
            self.assertEqual(
                code in report["requiresReview"], change["change"] in {"changed", "removed"}
            )
            if code not in entries:
                self.assertTrue(decisions[code]["reasons"])

    def test_reversed_input_and_evidence_order_are_identical(self):
        index = adapters.inventory(self.inputs)
        reverse = {c: tuple(reversed(v)) for c, v in reversed(index.items())}
        with patch.object(adapters, "inventory", return_value=reverse):
            files = generate.build(dict(reversed(self.inputs.items())), self.lock, None)
        for name, content in self.files.items():
            self.assertEqual(digest(files[name]), digest(content), name)

    def test_monthly_replay_without_baseline_preserves_accepted_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / generate.FOLDER).mkdir(parents=True)
            (root / generate.NOTICE).parent.mkdir(parents=True)
            (root / generate.NOTICE).write_bytes(generate.NOTICE.read_bytes())
            for name in ("decisions.json", "catalog-manifest.json"):
                (root / generate.FOLDER / name).write_bytes(self.files[name])
            target = root / "deployment/carriers/v1.json"
            target.write_bytes(self.files["v1.json"])
            previous = generate.accepted(root)
            target.write_bytes(b"{}")
            with self.assertRaises(prefetch.Rejected):
                generate.accepted(root)
        files = generate.build(prefetch.load_sources(), self.lock, previous)
        self.assertEqual(json.loads(files["review.json"])["requiresReview"], [])
        for name in ("v1.json", "decisions.json", "catalog-manifest.json"):
            self.assertEqual(digest(files[name]), digest(self.files[name]), name)

    def test_missing_or_modified_input_never_replaces_pending_review(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / ".cache/carriers/candidate"
            target.mkdir(parents=True)
            (target / "pending").write_bytes(b"prior")
            for inputs in (
                {k: v for k, v in self.inputs.items() if k != "ids"},
                self.inputs | {"apns": b"marker"},
            ):
                out, err = io.StringIO(), io.StringIO()
                with (
                    patch.object(prefetch, "load_sources", return_value=inputs),
                    patch.object(generate, "publish_candidate") as publish,
                    redirect_stdout(out),
                    redirect_stderr(err),
                ):
                    self.assertEqual(generate.main(["--offline", "--compare-baseline"]), 1)
                publish.assert_not_called()
                self.assertEqual(out.getvalue(), "")
                self.assertNotIn("marker", err.getvalue())
            with self.assertRaises(adapters.InvalidSource):
                generate.publish_candidate(self.files, target)
            self.assertEqual((target / "pending").read_bytes(), b"prior")

    def test_two_interruptions_expose_no_partial_candidate_then_clean_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "candidate"
            for _ in range(2):
                with patch.object(Path, "rename", side_effect=KeyboardInterrupt):
                    with self.assertRaises(KeyboardInterrupt):
                        generate.publish_candidate(self.files, target)
                self.assertEqual(list(Path(tmp).iterdir()), [])
            generate.publish_candidate(self.files, target)
            self.assertEqual({p.name: p.read_bytes() for p in target.iterdir()}, self.files)
