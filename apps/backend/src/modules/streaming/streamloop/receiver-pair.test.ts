import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DUAL_STACK_FIXTURES } from "@ceralive/control-protocol/fixtures";
import { getConfig } from "../../config.ts";
import * as network from "../../network/network-interfaces.ts";
import { getNetworkInterfaces } from "../../network/network-interfaces.ts";
import * as channel from "../../remote-control/channel.ts";
import { setup } from "../../setup.ts";
import { resetBindMapWriter } from "../bind-map-writer.ts";
import { PairedBond } from "../paired-bond.ts";
import { setPreviewEncodeReplayTransport } from "../preview-encode-replay.ts";
import * as srtla from "../srtla.ts";
import { publishSrtlaBond, resetPublishedBond } from "../srtla.ts";
import * as capabilities from "../srtla-capabilities.ts";
import { acceptStartAudio } from "../start-audio.ts";
import { withStreamLaunchOwnership } from "../stream-launch-ownership.ts";
import * as streaming from "../streaming.ts";
import {
	followNetworkChanges,
	stopFollowingNetworkChanges,
} from "./session.ts";
import * as preparation from "./srtla-ip-preparation.ts";
import { setStartStreamDepsForTest, startStream } from "./start-stream.ts";

const managed = {
	id: "slot",
	streamid: "fixture",
	current: () => true,
	endpoint: DUAL_STACK_FIXTURES.endpointPair,
	attemptId: "pair",
};

test("the app spawns with a pinned pair and current map, never a mixed list after a sender downgrade", async () => {
	const dir = await mkdtemp(join(tmpdir(), "paired-start-"));
	const ips = setup.ips_file;
	const sidecar = setup.bind_map_file;
	const preview = getConfig().previewEncode;
	const probe = spyOn(capabilities, "probeSrtlaSenderCapabilities");
	const withdrawn = spyOn(channel, "withdrawPair");
	const endpoint = DUAL_STACK_FIXTURES.endpointPair;
	const args: string[][] = [];
	const interfaces = getNetworkInterfaces();
	const saved = { ...interfaces };
	try {
		for (const key of Object.keys(interfaces))
			Reflect.deleteProperty(interfaces, key);
		setup.ips_file = join(dir, "ips");
		setup.bind_map_file = join(dir, "map");
		getConfig().previewEncode = undefined;
		setPreviewEncodeReplayTransport(async () => undefined);
		resetBindMapWriter();
		const published = await publishSrtlaBond(
			[
				{ linkId: "wired", iface: "eth0", ip: "192.0.2.77" },
				{ linkId: "mobile", iface: "wwan0", ip: "2001:db8::77" },
			],
			() => true,
		);
		expect(published.ok).toBe(true);
		setStartStreamDepsForTest({
			spawnStreamingLoop: (_command, argv) => {
				args.push(argv);
				throw new Error("captured spawn");
			},
		});
		const launch = (
			bond: PairedBond | null = new PairedBond(),
			prepared = true,
		) =>
			withStreamLaunchOwnership(
				{
					origin: "ui",
					attemptId: "pair",
					generation: 1,
					cancelled: () => false,
					...(prepared && {
						managed: {
							id: "slot",
							streamid: "fixture",
							current: () => true,
							endpoint,
							attemptId: "pair",
							...(bond && { bond }),
						},
					}),
				},
				async () => {
					await startStream(
						{
							source: "hdmi",
							name: "Host",
							hardware: "generic",
							description: "Host",
							supportsAudio: false,
							supportsResolutionOverride: false,
							supportsFramerateOverride: false,
							audio_kind: "none",
						},
						endpoint.host,
						endpoint.srtlaPort,
						"fixture",
						{},
						"pair",
						{
							pipeline: "hdmi",
							max_br: 8000,
							balancer: "adaptive",
							srt_latency: 2000,
						},
						acceptStartAudio(),
					);
				},
			);
		probe.mockResolvedValue({
			bindMap: true,
			bindMapSchemaVersion: 1,
			receiverPair: true,
		});
		await expect(launch()).rejects.toThrow("captured spawn");
		expect(args[0]?.slice(1, 6)).toEqual([
			endpoint.host,
			"5000",
			setup.ips_file,
			"--conn-timeout-ms",
			"15000",
		]);
		expect(args[0]?.slice(-4)).toEqual([
			"--receiver-ipv6",
			endpoint.hostIpv6,
			"--bind-map",
			setup.bind_map_file,
		]);
		expect(withdrawn).not.toHaveBeenCalled();
		probe.mockResolvedValue({ bindMap: true, bindMapSchemaVersion: 1 });
		await expect(launch()).rejects.toMatchObject({
			failure: { code: "relay_family_unavailable" },
		});
		expect(withdrawn).toHaveBeenCalled();
		expect(args).toHaveLength(1);
		interfaces.eth0 = {
			ip: "192.0.2.88",
			ipv6: "2001:db8::88",
			enabled: true,
			error: 0,
			tp: 0,
			txb: 0,
			rxb: 0,
		};
		await expect(launch()).rejects.toThrow("captured spawn");
		expect(args).toHaveLength(2);
		expect(args[1]?.slice(1, 6)).toEqual([
			endpoint.host,
			"5000",
			setup.ips_file,
			"--conn-timeout-ms",
			"15000",
		]);
		expect(args[1]).not.toContain("--receiver-ipv6");
		expect(await Bun.file(setup.ips_file).text()).toBe("192.0.2.88");
		probe.mockResolvedValue({ bindMap: false, reason: "timeout" });
		await expect(launch()).rejects.toThrow("captured spawn");
		expect(args).toHaveLength(3);
		expect(args[2]).not.toContain("--receiver-ipv6");
		expect(args[2]).not.toContain("--bind-map");
		expect(await Bun.file(setup.ips_file).text()).toBe("192.0.2.88");

		// The hub confirmed IPv4 only: a lost capability is withdrawn all the same.
		withdrawn.mockClear();
		probe.mockResolvedValue({ bindMap: true, bindMapSchemaVersion: 1 });
		await expect(launch(null)).rejects.toThrow("captured spawn");
		expect(withdrawn).toHaveBeenCalledTimes(1);

		// A retried launch: the links were first published for an earlier sender.
		probe.mockResolvedValue({
			bindMap: true,
			bindMapSchemaVersion: 1,
			receiverPair: true,
		});
		const rows = [{ linkId: "wired", iface: "eth0", ip: "192.0.2.77" }];
		const again = await publishSrtlaBond(rows, () => true);
		if (!again.ok) throw new Error("The bond was not published");
		const retried = new PairedBond();
		retried.published(rows, again.generation - 1);
		retried.published(rows, again.generation);
		let family: string | undefined;
		setStartStreamDepsForTest({
			spawnStreamingLoop: () => ({ proc: { pid: 1 } }) as never,
			stopProcessAndWait: (async () => {}) as never,
			startLinkTelemetry: (_file, _ips, options) => {
				family = options?.receiverBond?.family(
					"wired",
					"eth0",
					String(again.generation),
				);
				throw new Error("captured telemetry");
			},
		});
		await expect(launch(retried)).rejects.toThrow("captured telemetry");
		expect(family).toBe("IPv4");

		// An ordinary start whose map could not be saved has nothing to ask the
		// sender. Asking would leave time for a network change to refuse it.
		setup.bind_map_file = join(dir, "missing", "map");
		expect((await publishSrtlaBond(rows, () => true)).ok).toBe(false);
		probe.mockClear();
		setStartStreamDepsForTest({
			spawnStreamingLoop: (_command, argv) => {
				args.push(argv);
				throw new Error("captured spawn");
			},
		});
		await expect(launch(null, false)).rejects.toThrow("captured spawn");
		expect(probe).not.toHaveBeenCalled();
		expect(args.at(-1)).not.toContain("--bind-map");
	} finally {
		for (const key of Object.keys(interfaces))
			Reflect.deleteProperty(interfaces, key);
		Object.assign(interfaces, saved);
		probe.mockRestore();
		withdrawn.mockRestore();
		setStartStreamDepsForTest(null);
		setPreviewEncodeReplayTransport(null);
		getConfig().previewEncode = preview;
		setup.ips_file = ips;
		setup.bind_map_file = sidecar;
		resetPublishedBond();
		resetBindMapWriter();
		await rm(dir, { recursive: true, force: true });
	}
});

test("a reload skipped for a failed map is made up once a map is saved", async () => {
	const bond = new PairedBond();
	const prepare = spyOn(preparation, "prepareSrtlaIpAddresses");
	const reload = spyOn(srtla, "restartSrtla").mockImplementation(() => {});
	const live = spyOn(streaming, "getIsStreaming").mockReturnValue(true);
	const saved = {
		ok: true,
		changed: false,
		generation: 2,
		sidecarPath: "map",
	} as const;
	try {
		await withStreamLaunchOwnership(
			{
				origin: "ui",
				attemptId: "pair",
				generation: 7,
				cancelled: () => false,
				managed: { ...managed, bond },
			},
			async () => followNetworkChanges(managed.endpoint.host, 7),
		);
		prepare.mockResolvedValueOnce({
			ok: false,
			changed: true,
			reason: "sidecar_write_failed",
		});
		await bond.refresh?.();
		expect(reload).toHaveBeenCalledTimes(0);
		prepare.mockResolvedValue(saved);
		await bond.refresh?.();
		expect(reload).toHaveBeenCalledTimes(1);
		await bond.refresh?.();
		expect(reload).toHaveBeenCalledTimes(1);
	} finally {
		stopFollowingNetworkChanges(7);
		prepare.mockRestore();
		reload.mockRestore();
		live.mockRestore();
	}
});

test("after a sender downgrade a new IPv6 address leaves the IPv4 bond alone", async () => {
	const bond = new PairedBond();
	const launch: typeof managed & { bond?: PairedBond } = { ...managed, bond };
	const prepare = spyOn(
		preparation,
		"prepareSrtlaIpAddresses",
	).mockResolvedValue({
		ok: true,
		changed: false,
		generation: 2,
		sidecarPath: "map",
	});
	const listen = spyOn(network, "onIpv6AddressChange");
	try {
		await withStreamLaunchOwnership(
			{
				origin: "ui",
				attemptId: "pair",
				generation: 8,
				cancelled: () => false,
				managed: launch,
			},
			async () => followNetworkChanges(managed.endpoint.host, 8),
		);
		const addressChanged = listen.mock.calls[0]?.[0];
		addressChanged?.();
		await bond.refresh?.();
		expect(prepare).toHaveBeenCalledTimes(2);
		// Already queued when the downgrade lands.
		addressChanged?.();
		delete launch.bond;
		addressChanged?.();
		// Refreshes run in order, so one more means the address added none.
		await bond.refresh?.();
		expect(prepare).toHaveBeenCalledTimes(3);
	} finally {
		stopFollowingNetworkChanges(8);
		prepare.mockRestore();
		listen.mockRestore();
	}
});

test("a managed launch refuses to run on a link list it could not replace", async () => {
	await expect(
		preparation.prepareSrtlaIpAddresses(
			managed.endpoint.host,
			{
				isLocal: () => false,
				localList: () => [],
				bondedList: () => [
					{ linkId: "wired", iface: "eth0", ip: "192.0.2.77" },
				],
				writeList: async () => ({
					ok: false,
					reason: "ips_write_failed",
					changed: false,
				}),
			},
			managed,
			() => true,
		),
	).rejects.toMatchObject({ failure: { code: "relay_family_unavailable" } });
});
