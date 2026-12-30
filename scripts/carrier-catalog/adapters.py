"""Offline carrier evidence. Only 'data' votes; any current 'restricted' row vetoes a code.

Shill shares Debian ancestry. Global MVNOs without exact codes are audit-only;
unobserved MVNOs may exist. No identity condition is tested against a subscriber.
"""

import json
import re
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from collections import defaultdict
from collections.abc import Iterable, Iterator, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from google.protobuf import descriptor_pb2, descriptor_pool, message_factory, text_format
from google.protobuf.message import Message

import prefetch


class InvalidSource(ValueError):
    """Unsupported source structure, never an empty replacement."""


def code_of(mcc: str, mnc: str) -> str:
    return mcc + mnc if re.fullmatch("[0-9]{3}", mcc) and re.fullmatch("[0-9]{2,3}", mnc) else ""


def plan_of(labels: Iterable[str]) -> str:
    plans = set(labels)
    if not plans or plans - {"prepaid", "postpaid", "both"}:
        return "unspecified"
    return "both" if len(plans) > 1 else plans.pop()


@dataclass(frozen=True, slots=True, order=True)
class Row:
    source: str
    code: str
    purpose: str
    settings: tuple[str, str, str] = field(repr=False)
    plan: str = "unspecified"
    auth: str = ""
    ip: str = ""
    roaming: str = ""
    identity: str = ""
    reasons: tuple[str, ...] = ()
    types: tuple[str, ...] = ()
    parent: str = ""
    status: Literal["data", "restricted", "ignored", "unmapped"] = field(init=False)

    def __post_init__(self) -> None:
        apn, user, password = self.settings
        apn = apn.strip()
        object.__setattr__(self, "settings", (apn, user, password))
        reasons = set(self.reasons)
        if not re.fullmatch("[0-9]{5,6}", self.code):
            reasons.add("invalid-code" if self.code else "unmapped")
            object.__setattr__(self, "code", "")
            status = "unmapped"
        elif self.purpose in {"identity", "no-apn", "non-data", "not-applicable"}:
            status = "ignored"
        elif self.purpose == "override":
            status = "restricted"
        else:
            if self.code.startswith(("001", "999")):
                reasons.add("test-network")
            if not re.fullmatch("[A-Za-z0-9._-]{1,64}", apn):
                reasons.add("invalid-apn")
            if not any(c.isalnum() for c in apn) or apn.lower() in {"null", "none", "n/a", "default"}:
                reasons.add("opaque-apn")
            for value in (user, password):
                if len(value.encode("utf-16-le")) > 256 or re.search(
                    r"[\x00-\x1f\x7f-\x9f\u2028\u2029]", value
                ):
                    reasons.add("invalid-login")
            if self.purpose == "unknown":
                reasons.add("unknown-purpose")
            status = "restricted" if reasons else "data"
        object.__setattr__(self, "status", status)
        object.__setattr__(self, "reasons", tuple(sorted(reasons)))


def tuples(rows: Iterable[Row]) -> Mapping[tuple[str, str, str], str]:
    """Group data for one source/code. Check restricted rows and auth separately before use."""
    plans = defaultdict(set)
    for row in rows:
        if row.status == "data":
            plans[row.settings].add(row.plan)
    return {key: plan_of(labels) for key, labels in sorted(plans.items())}


def purpose(apn: str, types: set[str], data: str) -> str:
    parts = set(apn.strip().lower().split("."))
    if parts & {"ims", "vzwims", "sos", "emergency", "provisioning", "provision"}:
        return "non-data"
    other = {
        "mms", "wap", "ims", "ia", "dun", "emergency", "provisioning", "xcap",
        "fota", "supl", "cbs", "mcx", "hipri", "attach", "tether",
    }
    if data in types:
        if data == "default" and types - other - {data}:
            return "unknown"
        return data
    return "non-data" if types and types <= other else "unknown"


def xml(data: bytes, tag: str, attrs: dict[str, str]) -> ET.Element:
    text = data.decode("utf-8")
    if "<!ENTITY" in text or "\0" in text:
        raise InvalidSource("unsupported XML declaration")
    root = ET.fromstring(text)
    if root.tag != tag or root.attrib != attrs or not len(root):
        raise InvalidSource("unsupported or empty XML")
    # Both formats are element-only except for Debian's text leaves. A tail
    # belongs to the parent, even when it follows a legitimate login value.
    text_leaves = {
        "name", "username", "password", "dns", "mmsc", "mmsproxy", "mmsattachmentsize",
        "gateway", "gid1", "ussd", "ussd-response", "voicemail", "dtmf", "sms",
        "destination-number", "carrier-prefix",
    }
    for node in root.iter():
        leaf = tag == "serviceproviders" and node.tag in text_leaves and not len(node)
        if (node.tail or "").strip(" \t\r\n") or (not leaf and (node.text or "").strip(" \t\r\n")):
            raise InvalidSource("unexpected XML mixed content")
    return root


def simulated(name: str) -> bool:
    return bool(re.search(r"\b(test(ing)?|simulat(ed|or|ion)|fake)\b", name, re.I))


def debian(data: bytes, source: str = "debian") -> Iterator[Row]:
    root = xml(data, "serviceproviders", {"format": "2.0"})
    groups = root.findall("country/provider/gsm")
    if not groups or not root.findall("country/provider/gsm/network-id") or any(
        len(root.findall("country/provider/gsm" + path)) != len(list(root.iter(tag)))
        for path, tag in (("", "gsm"), ("/network-id", "network-id"), ("/apn", "apn"))
    ):
        raise InvalidSource("unexpected GSM structure")
    for country in root:
        if country.tag != "country" or any(
            x.tag not in {"provider", "name", "cbs", "emergency-numbers"} for x in country
        ):
            raise InvalidSource("unexpected country structure")
        for provider in country.findall("provider"):
            if any(x.tag not in {"name", "gsm", "cdma"} for x in provider):
                raise InvalidSource("unexpected provider structure")
            for gsm in provider.findall("gsm"):
                flags = []
                if gsm.find("gid1") is not None:
                    flags.append("gid1")
                if any(simulated(x.text or "") for x in provider.findall("name")):
                    flags.append("test-network")
                if gsm.attrib or provider.attrib.keys() - {"primary"} or country.attrib.keys() - {"code"}:
                    flags.append("unsupported-selector")
                for item in gsm:
                    if item.tag in {"spn", "gid2", "imsi", "iccid", "mvno", "selector"}:
                        flags.append("unsupported-selector")
                    elif item.tag not in {
                        "network-id", "apn", "gid1", "msisdn-query", "visual-voicemail",
                        "balance-top-up", "voicemail", "balance-check",
                    }:
                        raise InvalidSource("unexpected GSM field")
                for network in gsm.findall("network-id") or [ET.Element("network-id")]:
                    code = code_of(network.get("mcc", ""), network.get("mnc", ""))
                    reasons = flags.copy()
                    if not code and network.attrib:
                        reasons.append("invalid-code")
                    if len(network) or network.attrib.keys() - {"mcc", "mnc"}:
                        reasons.append("unsupported-selector")
                    if gsm.find("apn") is None:
                        yield Row(source, code, "no-apn", ("", "", ""), reasons=tuple(reasons))
                    for apn in gsm.findall("apn"):
                        yield debian_apn(apn, (source, code), reasons)


def debian_apn(node: ET.Element, origin: tuple[str, str], flags: list[str]) -> Row:
    attrs = {
        "usage": {"type"}, "plan": {"type"}, "authentication": {"method"},
        "username": set(), "password": set(), "name": {"{http://www.w3.org/XML/1998/namespace}lang"},
        "mmsattachmentsize": set(), "mmsc": set(), "mmsproxy": set(), "dns": set(),
    }
    reasons = flags.copy()
    if any(simulated(x.text or "") for x in node.findall("name")):
        reasons.append("test-network")
    if node.attrib.keys() - {"value"} or any(
        x.tag not in attrs or len(x) or x.attrib.keys() - attrs[x.tag] for x in node
    ):
        reasons.append("unsupported-setting")
    if any(len(node.findall(tag)) > 1 for tag in ("username", "password", "authentication", "usage")):
        reasons.append("duplicate-field")
    auth = node.find("authentication")
    method = auth.get("method", "").upper() if auth is not None else ""
    if auth is not None and method not in {"PAP", "CHAP"}:
        reasons.append("unsupported-auth")
    apn = node.get("value", "")
    types = {t for x in node.findall("usage") for t in x.get("type", "").split("-")}
    return Row(
        *origin, purpose(apn, types, "internet"),
        (apn, node.findtext("username", ""), node.findtext("password", "")),
        plan_of(x.get("type", "") for x in node.findall("plan")), method, reasons=tuple(reasons),
        types=tuple(sorted(types)),
    )


def schemas(inputs: Mapping[str, bytes]) -> tuple[type[Message], type[Message]]:
    """Compile only reviewed schema bytes, never provider text or generated Python."""
    lock = Path(__file__).with_name("sources.lock.json")
    pins = json.loads(prefetch.checked_file(lock, prefetch.LOCK_SHA256))["sources"]
    pool = descriptor_pool.DescriptorPool()
    with tempfile.TemporaryDirectory() as directory:
        for key in ("idproto", "opproto"):
            schema = prefetch.verify(inputs[key], pins[key]["sha256"])
            Path(directory, key + ".proto").write_bytes(schema)
        subprocess.run(
            ["protoc", "--descriptor_set_out=schemas.pb", "idproto.proto", "opproto.proto"],
            cwd=directory, timeout=30, check=True,
        )
        descriptors = descriptor_pb2.FileDescriptorSet.FromString(
            Path(directory, "schemas.pb").read_bytes()
        )
    for descriptor in descriptors.file:
        if descriptor.syntax not in ("", "proto2"):
            raise InvalidSource("expected proto2")
        pool.Add(descriptor)
    return (
        message_factory.GetMessageClass(pool.FindMessageTypeByName("carrierIdentification.CarrierList")),
        message_factory.GetMessageClass(pool.FindMessageTypeByName("shill.mobile_operator_db.MobileOperatorDB")),
    )


def parse(kind: type[Message], data: bytes) -> Message:
    message = kind()
    try:
        text_format.Parse(data, message)
    except text_format.ParseError:
        raise InvalidSource("malformed carrier protobuf") from None
    if not message.IsInitialized():
        raise InvalidSource("missing required protobuf field")
    return message


def android(data: bytes, carriers: Message) -> Iterator[Row]:
    root = xml(data, "apns", {"version": "8"})
    by_code = defaultdict(dict)
    codes = defaultdict(set)
    parents = {}
    tests = set()
    if not carriers.carrier_id:
        raise InvalidSource("empty carrier list")
    for carrier in carriers.carrier_id:
        cid = str(carrier.canonical_id)
        if not carrier.HasField("canonical_id") or cid in parents:
            raise InvalidSource("missing or duplicate carrier ID")
        parents[cid] = str(carrier.parent_canonical_id) if carrier.HasField("parent_canonical_id") else ""
        if simulated(carrier.carrier_name):
            tests.add(cid)
        if not carrier.carrier_attribute:
            yield Row("android", "", "identity", ("", "", ""), identity=cid)
        for attr in carrier.carrier_attribute:
            conditions = tuple(f.name for f, _ in attr.ListFields() if f.name != "mccmnc_tuple")
            for code in attr.mccmnc_tuple or [""]:
                flags = conditions + (("parent-id",) if parents[cid] else ())
                yield Row("android", code, "identity", ("", "", ""), identity=cid,
                          parent=parents[cid], reasons=flags)
                if code:
                    codes[cid].add(code)
                    # Repeated attributes are alternatives, fields inside one are conjunctive.
                    by_code[code].setdefault(cid, []).append(conditions)

    family = defaultdict(set)
    for cid in parents:
        chain = set()
        ancestor = cid
        while ancestor:
            if ancestor in chain or ancestor not in parents:
                raise InvalidSource("invalid carrier parent chain")
            chain.add(ancestor)
            family[ancestor].update(codes[cid])
            ancestor = parents[ancestor]
    for node in root:
        if node.tag != "apn" or len(node):
            raise InvalidSource("unexpected Android structure")
        cid = node.get("carrier_id", "")
        code = code_of(node.get("mcc", ""), node.get("mnc", ""))
        flags = []
        targets = {code}
        if not code and {"mcc", "mnc"} & node.attrib.keys():
            flags.append("invalid-code")
        elif not code:
            flags.append("id-only")
            targets = family[cid].copy()
            ancestor = parents.get(cid)
            while ancestor:
                targets.update(codes[ancestor])
                ancestor = parents[ancestor]
        for target in sorted(targets or {""}):
            identities = by_code[target]
            reasons = flags.copy()
            if len(identities) != 1:
                reasons.append("competing-identities" if identities else "missing-identity")
            if "carrier_id" in node.attrib and cid not in identities:
                reasons.append("identity-mismatch")
            for key, alternatives in identities.items():
                if all(alternatives):
                    for conditions in alternatives:
                        reasons.extend(conditions)
                if parents[key]:
                    reasons.append("child-identity")
                if key in tests:
                    reasons.append("test-network")
            yield android_apn(node, target, reasons)


def android_apn(node: ET.Element, code: str, reasons: list[str]) -> Row:
    a = node.attrib
    allowed = {
        "carrier", "carrier_id", "mcc", "mnc", "apn", "user", "password", "type",
        "mmsc", "mmsproxy", "mmsport", "authtype", "protocol", "roaming_protocol",
        "carrier_enabled", "user_visible", "user_editable", "proxy", "port", "server",
        "mvno_type", "mvno_match_data", "network_type_bitmask", "bearer_bitmask",
    }
    if a.keys() - allowed:
        reasons.append("unsupported-setting")
    for key in ("carrier_enabled", "user_visible", "user_editable"):
        if a.get(key, "true") != "true":
            reasons.append(key)
    for key in ("mvno_type", "mvno_match_data", "network_type_bitmask", "bearer_bitmask"):
        if key in a:
            reasons.append(key)
    if any(a.get(key) for key in ("proxy", "port", "server")):
        reasons.append("proxy")
    if simulated(a.get("carrier", "")):
        reasons.append("test-network")
    auth = {"0": "NONE", "1": "PAP", "2": "CHAP", "3": "PAP_OR_CHAP"}.get(a.get("authtype", ""), "")
    if "authtype" in a and not auth:
        reasons.append("unsupported-auth")
    ip, roaming = a.get("protocol", ""), a.get("roaming_protocol", "")
    if any(a[key] != "IPV4V6" for key in ("protocol", "roaming_protocol") if key in a):
        reasons.append("ip-restriction")
    apn = a.get("apn", "")
    types = set(a.get("type", "").split(","))
    return Row(
        "android", code, purpose(apn, types, "default"),
        (apn, a.get("user", ""), a.get("password", "")), auth=auth, ip=ip, roaming=roaming,
        identity=a.get("carrier_id", ""), reasons=tuple(reasons), types=tuple(sorted(types)),
    )


@dataclass(frozen=True, slots=True)
class CodeFilter:
    included: frozenset[str] | None
    excluded: frozenset[str]

    def rules_out(self, code: str) -> bool:
        return code in self.excluded or (self.included is not None and code not in self.included)


def literals(pattern: str) -> frozenset[str]:
    """An opaque alternative makes the entire expression unknown. Never run provider regexes."""
    codes = frozenset(pattern.split("|"))
    return codes if all(re.fullmatch("[0-9]{5,6}", code) for code in codes) else frozenset()


def exact_codes(filters: Iterable[Message]) -> CodeFilter:
    included = None
    excluded = set()
    for selector in filters:
        if selector.type != selector.MCCMNC:
            continue
        values = literals(selector.regex)
        if values and not selector.range:
            included = values if included is None else included & values
        excluded.update(literals(selector.exclude_regex))
    return CodeFilter(included, frozenset(excluded))


def shill(db: Message) -> Iterator[Row]:
    if not db.mno and not db.mvno:
        raise InvalidSource("empty operator database")
    for operator in db.mno:
        yield from operator_rows(operator.data, set(operator.data.mccmnc), ())
        for virtual in operator.mvno:
            yield from mvno_rows(virtual, operator.data)
    for virtual in db.mvno:
        yield from mvno_rows(virtual, None)


def mvno_rows(virtual: Message, host: Message | None) -> Iterator[Row]:
    data = virtual.data
    codes = set(data.mccmnc)
    if host is not None:
        # Replacement MCCMNCs are not a filter on the original host.
        codes.update(host.mccmnc)
    selected = exact_codes(virtual.mvno_filter)
    if selected.included is not None:
        codes.update(selected.included)
    flags = ["mvno"]
    if virtual.mvno_filter:
        flags.append("mvno-filter")
    if host is not None:
        # A supplied list replaces the host list wholesale, including a DUN-only list.
        if data.mobile_apn:
            flags.append("replacement")
        else:
            flags.append("inherited")
        merged = type(data)()
        merged.CopyFrom(host)
        for attr, _ in data.ListFields():
            merged.ClearField(attr.name)
        merged.MergeFrom(data)
        data = merged
    for code in sorted(codes or {""}):
        if selected.rules_out(code):
            yield Row("shill", code, "not-applicable", ("", "", ""), identity=data.uuid,
                      reasons=("excluded-by-mccmnc",))
            continue
        yield from operator_rows(data, {code}, tuple(flags))


def operator_rows(data: Message, codes: set[str], flags: tuple[str, ...]) -> Iterator[Row]:
    reasons = list(flags)
    if any(simulated(n.name) for n in data.localized_name):
        reasons.append("test-network")
    if data.requires_roaming or data.roaming_filter:
        reasons.append("roaming-filter")
    if data.HasField("mtu") or data.use_dun_apn_as_default or not data.use_fallback_apn:
        reasons.append("operator-setting")
    for code in sorted(codes or {""}):
        has_default = False
        if not data.mobile_apn:
            yield Row("shill", code, "no-apn", ("", "", ""), identity=data.uuid, reasons=tuple(reasons))
        for apn in data.mobile_apn:
            restrictions = reasons.copy()
            if any(simulated(n.name) for n in apn.localized_name):
                restrictions.append("test-network")
            if apn.apn_filter:
                restrictions.append("apn-filter")
            if apn.is_required_by_carrier_spec:
                restrictions.append("required")
            if any(f.name.startswith("OBSOLETE") for f, _ in apn.ListFields()):
                restrictions.append("obsolete-setting")
            ip = apn.IpType.Name(apn.ip_type) if apn.HasField("ip_type") else ""
            roaming = apn.IpType.Name(apn.roaming_ip_type) if apn.HasField("roaming_ip_type") else ""
            if {ip, roaming} - {"", "IPV4V6"}:
                restrictions.append("ip-restriction")
            auth = apn.Authentication.Name(apn.authentication) if apn.HasField("authentication") else ""
            kinds = {apn.ApnType.Name(t).lower() for t in apn.type}
            usage = purpose(apn.apn, kinds, "default")
            if exact_codes(apn.apn_filter).rules_out(code):
                usage = "not-applicable"
                restrictions.append("excluded-by-mccmnc")
            if usage == "default":
                has_default = True
            yield Row(
                "shill", code, usage,
                (apn.apn, apn.username, apn.password), auth=auth, ip=ip, roaming=roaming,
                identity=data.uuid, reasons=tuple(restrictions), types=tuple(sorted(kinds)),
            )
        if "replacement" in flags and not has_default:
            yield Row("shill", code, "override", ("", "", ""), identity=data.uuid,
                      reasons=tuple(reasons))


def inventory(inputs: Mapping[str, bytes], previous: Iterable[str] = ()) -> Mapping[str, tuple[Row, ...]]:
    """Union including retired keys. Empty key holds unmapped diagnostics; baseline never votes."""
    ids, operators = schemas(inputs)
    result: dict[str, list[Row]] = {code: [] for code in previous}
    if any(not re.fullmatch("[0-9]{5,6}", code) for code in result):
        raise InvalidSource("invalid previous code")
    if "baseline" in inputs and "baseline.xml" not in inputs:
        raise InvalidSource("missing baseline XML")
    sources = [
        debian(inputs["debian.xml"]),
        android(inputs["apns"], parse(ids, inputs["ids"])),
        shill(parse(operators, inputs["operators"])),
    ]
    if "baseline.xml" in inputs:
        sources.append(debian(inputs["baseline.xml"], "baseline"))
    for source in sources:
        for row in source:
            result.setdefault(row.code, []).append(row)
    return {key: tuple(sorted(result[key])) for key in sorted(result)}
