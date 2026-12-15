import { beforeEach, expect, spyOn, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type SenderStats,
	senderStatsToTelemetry,
} from "@ceraui/srtla-send/control";
import { netdevPresence } from "../modules/network/netdev-lifetime.ts";
import { StatusSchema } from "../modules/remote-control/protocol.ts";
import {
	resetStatusRelay,
	setControlChannel,
} from "../modules/remote-control/status-relay.ts";
import {
	captureAdapterLeases,
	closeAdapterLeases,
	confirmAdapterLeases,
	setAdapterKindResolverForTest,
	setAdapterProcDirForTest,
} from "../modules/streaming/adapter-leases.ts";
import {
	broadcastLinkTelemetryIfChanged,
	buildLinkTelemetry,
	ingestTelemetryForTest,
	registerSrtlaBond,
	resetLinkTelemetryBroadcastState,
	setIfaceResolverForTest,
	startLinkTelemetry,
	stopLinkTelemetry,
} from "../modules/streaming/link-telemetry.ts";
import { probeLegacyWifiSender } from "../modules/streaming/srtla-capabilities.ts";
import { wifiBuildMsg } from "../modules/wifi/wifi.ts";
import { radioEquivalenceCases } from "./fixtures/wifi/radio-equivalence-cases.ts";
import { radioEquivalenceTranscript } from "./helpers/wifi-radio-equivalence.ts";

// These fixtures start a new sender's publication sequence at generation 1.
beforeEach(closeAdapterLeases);

test("local telemetry joins only a confirmed socket and the current published netdev across replug", async () => {
	const original = radioEquivalenceCases[0]?.frames[0]?.[0];
	if (!original) throw new Error("Missing verified Wi-Fi fixture");
	const replacement = { ...original, ifindex: 25, phy: 2 };
	const iface = original.ifname;
	const linkId = "same-port";
	const pid = 42_424;
	const dir = mkdtempSync(join(tmpdir(), "live-wifi-proof-"));
	const entry = join(dir, iface);
	writeFileSync(entry, "");
	setAdapterProcDirForTest(dir);
	setAdapterKindResolverForTest(() => "other");
	setIfaceResolverForTest(() => iface);
	const index = spyOn(netdevPresence, "ifindex").mockReturnValue(
		original.ifindex,
	);
	const stats = (ifindex: number, generation: number): SenderStats => {
		const node = statSync(entry, { bigint: true });
		return {
			mode: "enhanced",
			sender_pid: pid,
			links: [
				{
					conn_id: 0,
					link_id: linkId,
					iface,
					connected: true,
					timed_out: false,
					window: 1,
					in_flight: 0,
					rtt_ms: 1,
					nak_count: 0,
					bitrate_bytes_per_sec: 0,
					base_score: 1,
					quality_multiplier: 1,
					bind_observation: {
						generation: String(generation),
						birth_map: "1",
						ifindex: String(ifindex),
						dev: String(node.dev),
						inode: String(node.ino),
					},
				},
			],
		};
	};
	const ingest = (report: SenderStats) => {
		const frame = senderStatsToTelemetry(report);
		if (!frame) throw new Error("Invalid sender fixture");
		ingestTelemetryForTest(frame);
		return frame.connections;
	};
	const wire = () => buildLinkTelemetry()?.links[0];
	let pass = 0;
	let originalToken: string | undefined;
	const relayed: unknown[] = [];
	resetLinkTelemetryBroadcastState();
	try {
		await radioEquivalenceTranscript({
			name: "Live socket and roster switch at different times",
			admitted: true,
			frames: [[original], [replacement]],
			publication: async () => {
				const token = Object.values(wifiBuildMsg())[0]?.incarnation;
				if (!token)
					throw new Error("Fixture did not publish a Wi-Fi incarnation");
				if (++pass === 1) {
					originalToken = token;
					const entries = [{ ip: "192.0.2.9", iface, linkId }];
					registerSrtlaBond(entries);
					await captureAdapterLeases(1, entries);
					startLinkTelemetry(join(dir, "stats"), ["192.0.2.9"], {
						senderPid: pid,
						watch: () => ({ stop() {} }),
					});
					const report = stats(original.ifindex, 1);
					const rows = ingest(report);
					expect(wire()).not.toHaveProperty("wifi_incarnation");
					await confirmAdapterLeases(rows, async () => ({
						...report,
						sender_pid: pid + 1,
					}));
					expect(wire()).not.toHaveProperty("wifi_incarnation");
					await confirmAdapterLeases(rows, async () => report);
					expect(buildLinkTelemetry()?.wifi_proof_required).toBe(true);
					expect(wire()).toHaveProperty("wifi_incarnation", token);
					expect(wire()?.verified_kind).toBe("wifi");

					const confirming = Promise.withResolvers<void>();
					const delayed = Promise.withResolvers<SenderStats>();
					ingest({ ...report, links: [] });
					const pending = confirmAdapterLeases(ingest(report), () => {
						confirming.resolve();
						return delayed.promise;
					});
					await confirming.promise;
					ingest({ ...report, links: [] });
					ingest(report);
					delayed.resolve(report);
					await pending;
					expect(wire()).not.toHaveProperty("wifi_incarnation");
					await confirmAdapterLeases(rows, async () => report);
					expect(wire()).toHaveProperty("wifi_incarnation", token);
					expect(wire()?.verified_kind).toBe("wifi");

					writeFileSync(`${entry}.new`, "");
					renameSync(`${entry}.new`, entry);
					index.mockReturnValue(replacement.ifindex);
					expect(wire()).not.toHaveProperty("wifi_incarnation");
					const rebuilt = stats(replacement.ifindex, 2);
					await confirmAdapterLeases(ingest(rebuilt), async () => rebuilt);
					expect(wire()).not.toHaveProperty("wifi_incarnation");
					setControlChannel({
						isConnected: () => true,
						sendFrame(frame) {
							const status = StatusSchema.parse(frame);
							if (status.payload?.linkTelemetry)
								relayed.push(status.payload.linkTelemetry);
						},
					});
					broadcastLinkTelemetryIfChanged();
				} else {
					expect(token).not.toBe(originalToken);
					expect(wire()).toHaveProperty("wifi_incarnation", token);
					expect(wire()).not.toHaveProperty("bind_observation");
					broadcastLinkTelemetryIfChanged();
					expect(relayed).toEqual([
						{
							links: [
								{
									conn_id: "0",
									link_id: linkId,
									iface,
									rtt_ms: 1,
									nak_count: 0,
									weight_percent: 100,
									bitrate_bps: 0,
									stale: false,
								},
							],
							measured_bps: 0,
							lastReadMs: 0,
						},
					]);
				}
			},
		});
		expect(pass).toBe(2);
	} finally {
		stopLinkTelemetry();
		await closeAdapterLeases();
		resetStatusRelay();
		resetLinkTelemetryBroadcastState();
		setAdapterProcDirForTest(null);
		setAdapterKindResolverForTest(null);
		setIfaceResolverForTest(null);
		index.mockRestore();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("only an identified pre-4.3 sender can use legacy Wi-Fi naming", async () => {
	const dir = mkdtempSync(join(tmpdir(), "live-wifi-version-"));
	const executable = join(dir, "sender-version");
	try {
		for (const [output, exit, legacy] of [
			["3.3.0 (main@abc1234) [srtla_send]", 0, true],
			["4.2.0 [srtla_send]", 0, true],
			["4.3.0 [srtla_send]", 0, false],
			["4.2.0 [srtla_send]", 1, false],
			["4.2.0 [other]", 0, false],
			["", 0, false],
		] as const) {
			writeFileSync(
				executable,
				`#!/bin/sh\n[ "$1" = -v ] || exit 2\nprintf '%s\\n' '${output}'\nexit ${exit}\n`,
				{
					mode: 0o700,
				},
			);
			expect(await probeLegacyWifiSender(executable)).toBe(legacy);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a confirmed Ethernet-shaped row needs positive live class evidence to replace its summary name", async () => {
	const dir = mkdtempSync(join(tmpdir(), "live-summary-kind-"));
	const iface = "eth9";
	const linkId = "same-port";
	const pid = 42_424;
	const ip = "192.0.2.9";
	const entry = join(dir, iface);
	const net = join(dir, "net");
	const nic = join(net, iface);
	const realKind = netdevPresence.physicalKind;
	using _index = spyOn(netdevPresence, "ifindex").mockReturnValue(39);
	using kind = spyOn(netdevPresence, "physicalKind").mockImplementation(
		(name) => realKind(name, net),
	);
	try {
		writeFileSync(entry, "");
		mkdirSync(nic, { recursive: true });
		writeFileSync(join(nic, "type"), "1\n"); // ARPHRD_ETHER, also used by Wi-Fi.
		setAdapterProcDirForTest(dir);
		const entries = [{ ip, iface, linkId }];
		registerSrtlaBond(entries);
		await captureAdapterLeases(1, entries);
		startLinkTelemetry(join(dir, "stats"), [ip], {
			senderPid: pid,
			watch: () => ({ stop() {} }),
		});
		const node = statSync(entry, { bigint: true });
		const report: SenderStats = {
			mode: "enhanced",
			sender_pid: pid,
			links: [
				{
					conn_id: 0,
					link_id: linkId,
					iface,
					connected: true,
					timed_out: false,
					window: 1,
					in_flight: 0,
					rtt_ms: 1,
					nak_count: 0,
					bitrate_bytes_per_sec: 0,
					base_score: 1,
					quality_multiplier: 1,
					bind_observation: {
						generation: "1",
						birth_map: "1",
						ifindex: "39",
						dev: String(node.dev),
						inode: String(node.ino),
					},
				},
			],
		};
		const frame = senderStatsToTelemetry(report);
		if (!frame) throw new Error("Invalid sender fixture");
		ingestTelemetryForTest(frame);
		await confirmAdapterLeases(frame.connections, async () => report);
		const wire = () => buildLinkTelemetry()?.links[0];
		expect(wire()).toHaveProperty("verified_kind", "ethernet");
		expect(wire()).not.toHaveProperty("summary_kind");

		mkdirSync(join(nic, "device"));
		symlinkSync("../../bus/pci", join(nic, "device", "subsystem"));
		const pciClass = join(nic, "device", "class");
		writeFileSync(pciClass, "0x028000\n"); // A generic network controller is not Ethernet.
		expect(wire()).not.toHaveProperty("summary_kind");
		writeFileSync(pciClass, "0x020000\n");
		expect(wire()).toHaveProperty("summary_kind", "ethernet");
		rmSync(join(nic, "device"), { recursive: true });

		mkdirSync(join(nic, "device"));
		const driver = join(nic, "device", "driver");
		symlinkSync("../../drivers/rndis_host", driver);
		expect(wire()).not.toHaveProperty("summary_kind");
		rmSync(driver);
		symlinkSync("../../drivers/r8152", driver);
		expect(wire()).toHaveProperty("summary_kind", "ethernet");
		rmSync(driver);
		symlinkSync("../../drivers/qmi_wwan", driver);
		expect(wire()).toHaveProperty("summary_kind", "cellular");
		rmSync(join(nic, "device"), { recursive: true });

		mkdirSync(join(nic, "phydev"));
		symlinkSync("../../bus/mdio_bus", join(nic, "phydev", "subsystem"));
		expect(wire()).toHaveProperty("summary_kind", "ethernet");

		kind.mockImplementationOnce((name) => {
			const result = realKind(name, net);
			renameSync(entry, `${entry}.retired`);
			writeFileSync(entry, "");
			return result;
		});
		const retired = wire();
		expect(retired).toHaveProperty("verified_kind", null);
		expect(retired).not.toHaveProperty("summary_kind");
	} finally {
		stopLinkTelemetry();
		await closeAdapterLeases();
		setAdapterProcDirForTest(null);
		rmSync(dir, { recursive: true, force: true });
	}
});
