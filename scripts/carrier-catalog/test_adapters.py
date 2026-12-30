"""Offline carrier fixtures, with the reviewed compiler schemas only."""

import json
import subprocess
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest.mock import patch

import adapters
import prefetch
from adapters import InvalidSource, android, debian, inventory, parse, shill, tuples


def gsm(code: str, content: str) -> str:
    return f'<gsm><network-id mcc="{code[:3]}" mnc="{code[3:]}"/>{content}</gsm>'


def providers(groups: str) -> bytes:
    return (
        '<serviceproviders format="2.0"><country><provider>'
        + groups
        + "</provider></country></serviceproviders>"
    ).encode()


WEB = '<apn value="web"><usage type="internet"/><plan type="postpaid"/></apn>'


class Debian(unittest.TestCase):
    def test_element_only_text_and_tails_cannot_imply_empty_login(self) -> None:
        clean = providers(gsm("23217", WEB))
        for token in (b"<country>", b"<provider>", b"<gsm>", b'mnc="17"/>',
                      b'<apn value="web">', b'<usage type="internet"/>',
                      b'<plan type="postpaid"/>', b"</apn>", b"</gsm>", b"</provider>",
                      b"</country>"):
            with self.subTest(token=token), self.assertRaises(InvalidSource):
                list(debian(clean.replace(token, token + b"password=synthetic")))
        for field in ('<authentication method="pap">CHAP</authentication>',
                      '<usage type="internet">mms</usage>', '<plan type="prepaid">other</plan>',
                      '<password>value</password>extra', '<username>value</username>&#160;'):
            with self.subTest(field=field), self.assertRaises(InvalidSource):
                list(debian(clean.replace(b"</apn>", field.encode() + b"</apn>")))

    def test_formatting_and_text_leaves_are_not_mixed_content(self) -> None:
        body = WEB.replace("</apn>", """
            <name>Service</name><username> Name </username>
            <password>  </password><authentication method="pap">  </authentication>
        </apn>""")
        row, = debian(providers(gsm("23217", body)))
        self.assertEqual((row.status, row.settings, row.auth), ("data", ("web", " Name ", "  "), "PAP"))

    def test_gid_restricts_even_an_identical_data_tuple(self) -> None:
        rows = debian(providers(gsm("45400", WEB) + gsm("45400", "<gid1>01</gid1>" + WEB)))
        self.assertEqual([(r.status, r.reasons) for r in rows], [
            ("data", ()), ("restricted", ("gid1",)),
        ])

    def test_case_login_auth_and_exact_operator_are_preserved(self) -> None:
        for code, user, password, method in (
            ("23208", " Name ", " Test ", "pap"),
            ("01203", "Name", "", "chap"),
            ("012003", "", "Pass", "pap"),
            ("23217", "", "", "chap"),
        ):
            with self.subTest(code=code):
                apn = (
                    '<apn value=" Web "><usage type="mms-internet-hipri"/>'
                    f'<authentication method="{method}"/><username>{user}</username>'
                    f'<password>{password}</password><plan type="postpaid"/></apn>'
                )
                row, = debian(providers(gsm(code, apn)))
                self.assertEqual((row.code, row.auth), (code, method.upper()))
                self.assertEqual(tuples([row]), {("Web", user, password): "postpaid"})

    def test_duplicates_merge_plans_without_joining_logins(self) -> None:
        for code, other, plan in (
            ("23877", WEB, "postpaid"),
            ("22803", WEB.replace("postpaid", "prepaid"), "both"),
            ("23217", WEB.replace("postpaid", "unknown"), "unspecified"),
        ):
            with self.subTest(code=code):
                groups = gsm(code, WEB) + "</provider><provider><name>Other</name>" + gsm(code, other)
                rows = list(debian(providers(groups)))
                self.assertEqual(len(rows), 2)
                self.assertEqual(tuples(rows), {("web", "", ""): plan})

    def test_distinct_settings_are_never_voted_away(self) -> None:
        for code, left, right in (
            ("23415", "one", "two"), ("310410", "one", "ONE"), ("312670", "phone", "broadband")
        ):
            with self.subTest(code=code):
                body = WEB.replace("web", left) + WEB.replace("web", right)
                rows = debian(providers(gsm(code, body)))
                self.assertEqual(set(tuples(rows)), {(left, "", ""), (right, "", "")})
        logins = [("", ""), ("a", ""), ("", "b"), ("a", "B"), ("a", "b")]
        body = "".join(WEB.replace("</apn>", f"<username>{u}</username><password>{p}</password></apn>")
                       for u, p in logins)
        self.assertEqual(set(tuples(debian(providers(gsm("23415", body))))),
                         {("web", u, p) for u, p in logins})

    def test_verizon_ims_and_other_purposes_do_not_vote(self) -> None:
        body = WEB * 2 + "".join(WEB.replace("web", x) for x in ("vzwims", "IMS", "a.ImS.b", "sos"))
        body += "".join(WEB.replace("internet", x) for x in ("mms", "ia", "dun", "provisioning"))
        rows = list(debian(providers(gsm("311480", body))))
        self.assertEqual([r.status for r in rows], ["data"] * 2 + ["ignored"] * 8)
        self.assertEqual(tuples(rows), {("web", "", ""): "postpaid"})

    def test_bad_data_is_evidence_not_absence(self) -> None:
        for apn in ("", "a" * 65, "bad/apn", "空", "*", "..."):
            with self.subTest(apn=apn):
                row, = debian(providers(gsm("23415", WEB.replace("web", apn))))
                self.assertEqual(row.status, "restricted")
        for value in ("x&#10;y", "x&#127;", "x&#8232;", "y" * 129):
            row, = debian(providers(gsm("23415", WEB.replace("</apn>", f"<password>{value}</password></apn>"))))
            self.assertEqual(row.reasons, ("invalid-login",))
        long = "z" * 64
        self.assertEqual(tuples(debian(providers(gsm("23217", WEB.replace("web", long))))),
                         {(long, "", ""): "postpaid"})

    def test_unknown_selectors_and_missing_usage_hold_the_code(self) -> None:
        for content in ("<spn/>" + WEB, WEB.replace("internet", "notinternet"),
                        WEB.replace("internet", ""), WEB.replace("value=", 'radio="5" value='),
                        WEB.replace("</apn>", "<username/><username/></apn>")):
            row, = debian(providers(gsm("23217", content)))
            self.assertEqual(row.status, "restricted")

    def test_malformed_and_injected_documents_fail_closed(self) -> None:
        for data in (b"<bad", b"<serviceproviders/>", providers("<gsm><network/><apn/></gsm>"),
                     b'<!DOCTYPE serviceproviders [<!ENTITY bad "text">]>' + providers(gsm("23217", WEB))):
            with self.assertRaises((InvalidSource, ET.ParseError)):
                list(debian(data))

    def test_test_and_malformed_operators_never_qualify(self) -> None:
        groups = "".join(gsm(code, WEB) for code in ("00101", "999123", "2341", "234０1", "2341234"))
        groups += '<gsm><network-id mcc="23" mnc="456"/>' + WEB + "</gsm>"
        rows = list(debian(providers(groups)))
        self.assertEqual([r.status for r in rows], ["restricted"] * 2 + ["unmapped"] * 4)
        self.assertEqual(tuples(rows), {})


IDS = b"""carrier_id { canonical_id: 2680
 carrier_attribute {mccmnc_tuple:"26221"}
 carrier_attribute {mccmnc_tuple:"24007" gid1:"A" spn:"A" spn:"B"} }"""
APN = '<apn carrier_id="2680" mcc="262" mnc="21" apn="web" type="default"/>'
HOST = 'data {uuid:"host" mccmnc:"26221" mobile_apn {apn:"web" type:DEFAULT}}'


def apns(body: str) -> bytes:
    return ('<apns version="8">' + body + "</apns>").encode()


class Protobuf(unittest.TestCase):
    def test_android_mixed_content_cannot_hide_a_restriction(self) -> None:
        ids = parse(self.ids, IDS)
        for body in (APN.replace("/>", ">user_visible=false</apn>"), "bad" + APN, APN + "bad"):
            with self.subTest(body=body), self.assertRaises(InvalidSource):
                list(android(apns(body), ids))
        pretty = "\n" + APN.replace("/>", "> \t\n</apn>") + "\n"
        self.assertEqual(tuples(android(apns(pretty), ids)), {("web", "", ""): "unspecified"})

    def test_literal_exclusions_apply_to_both_filter_sites_without_guessing_regexes(self) -> None:
        for pattern, expected in (
            ("23217", "ignored"), ("23219|23217", "ignored"),
            ("232170", "restricted"), ("23218|23219", "restricted"),
            ("232.*", "restricted"), ("23217|.*", "restricted"),
        ):
            selector = f'{{type:MCCMNC exclude_regex:"{pattern}"}}'
            host = HOST.replace("26221", "23217")
            for site, raw in (
                ("apn", 'mno {' + host[:-1] + ' mobile_apn {apn:"other" type:DEFAULT apn_filter '
                 + selector + '}}}'),
                ("mvno", 'mno {' + host + ' mvno {mvno_filter ' + selector +
                 ' data {uuid:"v" mobile_apn {apn:"other" type:DEFAULT}}}}'),
            ):
                with self.subTest(site=site, pattern=pattern):
                    rows = list(shill(parse(self.db, raw.encode())))
                    self.assertEqual([(r.code, r.status) for r in rows],
                                     [("23217", "data"), ("23217", expected)])
                    if expected == "ignored":
                        self.assertEqual(rows[1].purpose, "not-applicable")
                        self.assertIn("excluded-by-mccmnc", rows[1].reasons)

    def test_negative_filter_cannot_introduce_global_codes_or_cancel_other_predicates(self) -> None:
        raw = b'''mvno {mvno_filter {type:MCCMNC exclude_regex:"23217"}
          data {uuid:"global" mobile_apn {apn:"x" type:DEFAULT}}}
          mvno {mvno_filter {type:MCCMNC regex:"23217|23218"}
            mvno_filter {type:MCCMNC exclude_regex:"23217"}
            mvno_filter {type:GID1 exclude_regex:"23218"}
            data {uuid:"local" mobile_apn {apn:"y" type:DEFAULT}}}'''
        self.assertEqual([(r.code, r.status) for r in shill(parse(self.db, raw))],
                         [("", "unmapped"), ("23217", "ignored"), ("23218", "restricted")])

    @classmethod
    def setUpClass(cls) -> None:
        pins = json.loads(Path(__file__).with_name("sources.lock.json").read_bytes())["sources"]
        cache = prefetch.ROOT / ".cache/carriers/sha256"
        cls.schemas = {k: (cache / pins[k]["sha256"]).read_bytes() for k in ("idproto", "opproto")}
        cls.ids, cls.db = adapters.schemas(cls.schemas)

    def test_only_the_attribute_for_this_code_applies(self) -> None:
        body = APN + APN.replace("web", "ims").replace("default", "ims")
        body += APN.replace("262", "240").replace('"21"', '"07"')
        rows = list(android(apns(body), parse(self.ids, IDS)))
        self.assertEqual(len(rows), 5)
        self.assertEqual(tuples(rows), {("web", "", ""): "unspecified"})
        self.assertEqual([(r.code, r.status, r.reasons) for r in rows[-3:]], [
            ("26221", "data", ()), ("26221", "ignored", ()),
            ("24007", "restricted", ("gid1", "spn")),
        ])

    def test_alternatives_do_not_turn_into_conjunctions(self) -> None:
        ids = IDS.replace(b"24007", b"26221")
        self.assertEqual(tuples(android(apns(APN), parse(self.ids, ids))), {("web", "", ""): "unspecified"})

    def test_condition_evidence_is_independent_of_attribute_order(self) -> None:
        left = b'carrier_attribute {mccmnc_tuple:"26221" spn:"X"}'
        right = b'carrier_attribute {mccmnc_tuple:"26221" gid1:"01"}'
        for attrs in (left + right, right + left):
            ids = b"carrier_id {canonical_id:2680 " + attrs + b"}"
            row = list(android(apns(APN), parse(self.ids, ids)))[-1]
            self.assertEqual((row.status, row.reasons), ("restricted", ("gid1", "spn")))

    def test_missing_mismatched_and_invalid_codes_cannot_be_inferred(self) -> None:
        for doc, status, reason in (
            (APN.replace("2680", "234"), "restricted", "identity-mismatch"),
            (APN.replace("262", "263"), "restricted", "missing-identity"),
            (APN.replace("262", "26"), "unmapped", "invalid-code"),
            (APN.replace("2680", ""), "restricted", "identity-mismatch"),
            (APN.replace("default", "default,unknown"), "restricted", "unknown-purpose"),
        ):
            row = list(android(apns(doc), parse(self.ids, IDS)))[-1]
            self.assertEqual(row.status, status)
            self.assertIn(reason, row.reasons)

    def test_android_explicit_constraints_and_complete_login(self) -> None:
        body = APN.replace("/>", ' authtype="1" user="Name " password="P" protocol="IPV4V6"/>')
        row = list(android(apns(body), parse(self.ids, IDS)))[-1]
        self.assertEqual((row.status, row.settings, row.auth, row.ip),
                         ("data", ("web", "Name ", "P"), "PAP", "IPV4V6"))

    def test_competing_parent_and_id_only_records_are_not_host_votes(self) -> None:
        ids = IDS + b"""carrier_id {canonical_id:42 parent_canonical_id:2680
          carrier_attribute {mccmnc_tuple:"26221" preferred_apn:"x" iccid_prefix:"00"
            imsi_prefix_xpattern:"00" privilege_access_rule:"01"} }"""
        body = APN + '<apn carrier_id="42" type="default" apn="other"/>'
        rows = [r for r in android(apns(body), parse(self.ids, ids)) if r.purpose != "identity"]
        self.assertEqual([(r.code, r.status) for r in rows], [
            ("26221", "restricted"), ("24007", "restricted"), ("26221", "restricted"),
        ])
        self.assertEqual(set(rows[2].reasons), {
            "id-only", "competing-identities", "child-identity", "preferred_apn",
            "iccid_prefix", "imsi_prefix_xpattern", "privilege_access_rule",
        })

    def test_hidden_conditioned_and_unsupported_defaults_veto(self) -> None:
        for extra in ('carrier_enabled="false"', 'user_visible="false"', 'proxy="x"',
                      'user_editable="false"', 'mvno_type="spn"', 'network_type_bitmask="13"',
                      'carrier="Simulated Operator"', 'extra="unknown"', 'protocol="IPV6"',
                      'roaming_protocol="IP"', 'authtype="9"'):
            with self.subTest(extra=extra):
                rows = android(apns(APN.replace("/>", f" {extra}/>")), parse(self.ids, IDS))
                self.assertEqual(list(rows)[-1].status, "restricted")

    def test_replacement_and_global_mvnos_never_become_host_defaults(self) -> None:
        raw = f'''mno {{ {HOST}
          mvno {{ mvno_filter {{type:GID1 regex:"a"}} data {{uuid:"child"
            mobile_apn {{apn:"other" type:DEFAULT authentication:PAP}} }} }}
          mvno {{data {{uuid:"attach" mobile_apn {{apn:"ia" type:IA}} }} }} }}
          mvno {{mvno_filter {{type:ICCID regex:".*"}} data {{uuid:"global"
            mobile_apn {{apn:"anything" type:DEFAULT}} }} }}'''.encode()
        rows = list(shill(parse(self.db, raw)))
        self.assertEqual([(r.code, r.status) for r in rows], [
            ("26221", "data"), ("26221", "restricted"), ("26221", "ignored"),
            ("26221", "restricted"), ("", "unmapped"),
        ])
        self.assertEqual((rows[1].settings, rows[1].auth), (("other", "", ""), "PAP"))
        override, = [r for r in rows if r.purpose == "override"]
        self.assertEqual((override.identity, override.reasons), ("attach", ("mvno", "replacement")))

    def test_mvno_inheritance_and_standalone_exact_filter_are_restricted(self) -> None:
        raw = f'''mno {{ {HOST} mvno {{data {{uuid:"child" requires_roaming:true}} }} }}
          mvno {{mvno_filter {{type:MCCMNC regex:"01203|012003"}} data {{uuid:"global"
            mobile_apn {{apn:"other" type:DEFAULT}} }} }}'''.encode()
        host, child, first, second = shill(parse(self.db, raw))
        self.assertEqual((child.settings, child.status, child.reasons),
                         (host.settings, "restricted", ("inherited", "mvno", "roaming-filter")))
        self.assertEqual([(r.code, r.status) for r in (first, second)],
                         [("012003", "restricted"), ("01203", "restricted")])

    def test_relevant_shill_filters_requirements_and_protocols_survive(self) -> None:
        raw = b'''mno {data {uuid:"x" mccmnc:"01203" mccmnc:"012003"
          mobile_apn {apn:"x" type:DEFAULT apn_filter {type:MCCMNC regex:"01203"}
            authentication:CHAP ip_type:IPV6 roaming_ip_type:IPV4 is_required_by_carrier_spec:true}
          mobile_apn {apn:"dun" type:DUN} }}'''
        result = {r.code: r for r in shill(parse(self.db, raw)) if r.settings[0] == "x"}
        self.assertEqual(result["012003"].status, "ignored")
        row = result["01203"]
        self.assertEqual((row.auth, row.ip, row.roaming), ("CHAP", "IPV6", "IPV4"))
        self.assertEqual(row.reasons, ("apn-filter", "ip-restriction", "required"))

    def test_schema_drift_malformed_text_and_missing_required_fields_fail(self) -> None:
        with self.assertRaises(prefetch.Rejected):
            adapters.schemas(self.schemas | {"opproto": b"bad"})
        for raw in (b"mno {", b"mno {data {}}", b'new_field:"x"', b""):
            with self.assertRaises(InvalidSource):
                list(shill(parse(self.db, raw)))
        with self.assertRaises(InvalidSource):
            list(android(b'<apns version="8"><unknown/></apns>', parse(self.ids, IDS)))

    def test_full_union_includes_retired_unmapped_and_ignored_only_codes(self) -> None:
        source = self.schemas | {
            "ids": IDS, "apns": apns(APN), "operators": f"mno {{{HOST}}}".encode(),
            "debian.xml": providers(gsm("23217", WEB) + gsm("23", WEB)),
            "baseline.xml": providers(gsm("24204", WEB)),
        }
        result = inventory(source, ["24207"])
        self.assertEqual({code: len(rows) for code, rows in result.items()},
                         {"": 1, "23217": 1, "24007": 1, "24204": 1, "24207": 0, "26221": 3})
        self.assertEqual(result["24204"][0].source, "baseline")
        with self.assertRaises(KeyError):
            inventory({k: v for k, v in source.items() if k != "ids"})

    def test_compiler_interruption_never_reuses_partial_descriptors(self) -> None:
        with patch("subprocess.run", side_effect=subprocess.TimeoutExpired("protoc", 30)):
            for _ in range(2):
                with self.assertRaises(subprocess.TimeoutExpired):
                    adapters.schemas(self.schemas)
        ids, _ = adapters.schemas(self.schemas)
        self.assertEqual(parse(ids, IDS).carrier_id[0].canonical_id, 2680)
