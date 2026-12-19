import { expect, test } from "bun:test";
import { DUAL_STACK_FIXTURES as vectors } from "@ceralive/control-protocol/fixtures";
import { mintLinkId } from "../modems/physical-identity.ts";
import { globalIpv6Sources } from "../network/netif-admission.ts";
import { PairedBond } from "./paired-bond.ts";
import { classifyCapabilityDocument } from "./srtla-capabilities.ts";

test("pair negotiation requires the binary's explicit v1 bind map and endpoint pair", () => {
	const caps = {
		bind_map: true,
		bind_map_schema_version: 1,
		receiver_endpoint_pair: true,
		receiver_endpoint_pair_version: 1,
		stats_file: true,
		dry_run: true,
		control_socket_jsonrpc: true,
		conn_timeout_ms: true,
		modes: ["classic", "enhanced"],
	};
	const supports = (override: Record<string, unknown>) => {
		const result = classifyCapabilityDocument(
			0,
			JSON.stringify({
				schema_version: 1,
				binary: "srtla_send",
				version: "4.3.0",
				capabilities: { ...caps, ...override },
			}),
		);
		return result.bindMap && result.receiverPair === true;
	};
	expect(supports({})).toBe(true);
	for (const missing of [
		{ bind_map: false },
		{ bind_map_schema_version: undefined },
		{ receiver_endpoint_pair: false },
		{ receiver_endpoint_pair_version: "1" },
		{ receiver_endpoint_pair_version: 2 },
	])
		expect(supports(missing)).toBe(false);
});

test("only preferred global unicast addresses are eligible", () => {
	const rows = [
		"temporary",
		"dynamic",
		"tentative",
		"dadfailed",
		"deprecated",
		"preferred_lft 0sec",
		"valid_lft 0sec",
	].map(
		(flags, index) =>
			`3: eth0    inet6 2001:db8::${index}/64 scope global ${flags}`,
	);
	rows.push(
		"4: usb0 inet6 fe80::1/64 scope link",
		"5: wlan0 inet6 fd00::1/64 scope global",
	);
	expect([...globalIpv6Sources(rows.join("\n"))]).toEqual([
		["eth0", "2001:db8::1"],
	]);
});

function report(
	bond: PairedBond,
	link: { iface: string; linkId: string },
	birth_map: string,
	timed_out = true,
) {
	return bond.observe({
		mode: "enhanced",
		links: [
			{
				conn_id: 0,
				iface: link.iface,
				link_id: link.linkId,
				connected: !timed_out,
				timed_out,
				bind_observation: {
					generation: "1",
					dev: "1",
					inode: "2",
					ifindex: "3",
					birth_map,
				},
				window: 0,
				in_flight: 0,
				rtt_ms: 0,
				nak_count: 0,
				bitrate_bytes_per_sec: 0,
				base_score: 0,
				quality_multiplier: 1,
			},
		],
	});
}

test("one row per modem; prefer IPv4, keep a working IPv6 incumbent, retry only a timed-out current socket", async () => {
	const first = {
		iface: "eth0",
		linkId: mintLinkId("ifname:eth0"),
		ip: "10.0.0.1",
	};
	const alternate = { ...first, ip: "2001:db8::1" };
	const second = {
		iface: "eth1",
		linkId: mintLinkId("ifname:eth1"),
		ip: "2001:db8::2",
	};
	const bond = new PairedBond();
	const choose = (blocked = "") =>
		bond.choose(
			vectors.endpointPair,
			[first, alternate, second],
			async (entry, host) => {
				expect(host).toBe(
					entry.ip.includes(":")
						? vectors.endpointPair.hostIpv6
						: vectors.endpointPair.host,
				);
				return entry.ip !== blocked;
			},
		);
	expect(await choose()).toEqual([first, second]);
	expect(await choose(first.ip)).toEqual([alternate, second]);
	bond.published([first, second], 1);
	const observe = (birth_map: string) => report(bond, first, birth_map);
	expect(observe("2")).toBe(false);
	expect(observe("1")).toBe(true);
	expect(await choose()).toEqual([alternate, second]);
	bond.published([alternate, second], 2);
	expect(bond.family(first.linkId, "eth0", "1")).toBeUndefined();
	expect(bond.family(first.linkId, "eth0", "2")).toBe("IPv6");
	expect(bond.family(second.linkId, "eth1", "1")).toBe("IPv6");
	expect(observe("2")).toBe(false);
	expect(await choose()).toEqual([alternate, second]);
});

test("the one retry waits for another address, and a new sender starts over", async () => {
	const ipv4 = {
		iface: "eth0",
		linkId: mintLinkId("ifname:eth0"),
		ip: "10.0.0.1",
	};
	const ipv6 = { ...ipv4, ip: "2001:db8::1" };
	const bond = new PairedBond();
	const choose = (...rows: (typeof ipv4)[]) =>
		bond.choose(vectors.endpointPair, rows, async () => true);
	bond.published([ipv4], 1);
	expect(report(bond, ipv4, "1")).toBe(true);
	bond.published(await choose(ipv4), 2);
	expect(report(bond, ipv4, "1")).toBe(false);
	expect(await choose(ipv4, ipv6)).toEqual([ipv6]);
	bond.published([ipv6], 3);
	expect(report(bond, ipv6, "3")).toBe(false);

	// A renewed IPv4 lease is a new socket, not the switch.
	const renewed = { ...ipv4, ip: "10.0.0.2" };
	const leased = new PairedBond();
	leased.published([ipv4], 1);
	expect(report(leased, ipv4, "1")).toBe(true);
	leased.published([renewed], 2);
	expect(report(leased, renewed, "2")).toBe(true);

	// A renewed address of the family that failed does not beat the other one.
	const roaming = new PairedBond();
	roaming.published([ipv6], 1);
	expect(report(roaming, ipv6, "1")).toBe(true);
	expect(
		await roaming.choose(
			vectors.endpointPair,
			[ipv4, { ...ipv6, ip: "2001:db8::9" }],
			async () => true,
		),
	).toEqual([ipv4]);

	bond.published([ipv6], 4);
	bond.spawned();
	expect(bond.family(ipv6.linkId, "eth0", "4")).toBe("IPv6");
	expect(report(bond, ipv6, "4")).toBe(true);
	// Back before any switch: the link keeps its address.
	expect(report(bond, ipv6, "4", false)).toBe(false);
	expect(await choose(ipv4, ipv6)).toEqual([ipv6]);
});

test("a socket proves its link from any map that held the same row", () => {
	const wired = {
		iface: "eth0",
		linkId: mintLinkId("ifname:eth0"),
		ip: "10.0.0.1",
	};
	const modem = {
		iface: "usb0",
		linkId: mintLinkId("ifname:usb0"),
		ip: "2001:db8::1",
	};
	const bond = new PairedBond();
	const family = (link: typeof wired, birth: string) =>
		bond.family(link.linkId, link.iface, birth);
	bond.published([wired], 1);
	// Two refreshes before the sender reads either: it may open the modem from both.
	bond.published([wired, modem], 2);
	bond.published([wired, modem], 3);
	expect(["1", "2", "3"].map((birth) => family(wired, birth))).toEqual([
		"IPv4",
		"IPv4",
		"IPv4",
	]);
	expect(["1", "2", "3", "4", ""].map((birth) => family(modem, birth))).toEqual(
		[undefined, "IPv6", "IPv6", undefined, undefined],
	);

	// The address changed: a socket from an older map is the old one.
	bond.published([wired, { ...modem, ip: "2001:db8::2" }], 4);
	expect(["3", "4"].map((birth) => family(modem, birth))).toEqual([
		undefined,
		"IPv6",
	]);

	// It changed back, then left and returned, all before the sender read a map:
	// its first sockets still stand, and only maps that said the same count.
	bond.published([wired, modem], 5);
	bond.published([wired], 6);
	expect(family(modem, "5")).toBeUndefined();
	bond.published([wired, modem], 7);
	expect(
		["1", "2", "3", "4", "5", "6", "7"].map((birth) => family(modem, birth)),
	).toEqual([undefined, "IPv6", "IPv6", undefined, "IPv6", undefined, "IPv6"]);
});

test("a map that was never confirmed proves nothing", () => {
	const wired = {
		iface: "eth0",
		linkId: mintLinkId("ifname:eth0"),
		ip: "10.0.0.1",
	};
	const bond = new PairedBond();
	bond.published([wired], 1);
	// Map 2 failed on its way to disk; what it said is unknown.
	bond.published([wired], 3);
	expect(
		["1", "2", "3"].map((birth) => bond.family(wired.linkId, "eth0", birth)),
	).toEqual(["IPv4", undefined, "IPv4"]);
});

test("a socket counts exactly when its own map said what the newest one says", () => {
	const linkId = mintLinkId("ifname:usb0");
	const rows = [undefined, "10.0.0.1", "10.0.0.2", "2001:db8::1"].map(
		(ip) => ip && { iface: "usb0", linkId, ip },
	);
	// Every order of four publications, each saying one of those or nothing.
	for (let order = 0; order < rows.length ** 4; order += 1) {
		const maps = [0, 1, 2, 3].map(
			(step) => rows[Math.floor(order / rows.length ** step) % rows.length],
		);
		const bond = new PairedBond();
		maps.forEach((row, index) => {
			bond.published(row ? [row] : [], index + 1);
		});
		const now = maps.at(-1);
		maps.forEach((row, index) => {
			const proven = bond.family(linkId, "usb0", String(index + 1));
			expect(proven !== undefined).toBe(now !== undefined && row === now);
		});
	}
});
