import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DUAL_STACK_FIXTURES } from "@ceralive/control-protocol/fixtures";
import { getConfig } from "../../config.ts";
import { getNetworkInterfaces } from "../../network/network-interfaces.ts";
import { setup } from "../../setup.ts";
import { resetBindMapWriter } from "../bind-map-writer.ts";
import { PairedBond } from "../paired-bond.ts";
import { setPreviewEncodeReplayTransport } from "../preview-encode-replay.ts";
import { publishSrtlaBond, resetPublishedBond } from "../srtla.ts";
import * as capabilities from "../srtla-capabilities.ts";
import { acceptStartAudio } from "../start-audio.ts";
import { withStreamLaunchOwnership } from "../stream-launch-ownership.ts";
import { setStartStreamDepsForTest, startStream } from "./start-stream.ts";

test("the app spawns with a pinned pair and current map, never a mixed list after a sender downgrade", async () => {
	const dir = await mkdtemp(join(tmpdir(), "paired-start-"));
	const ips = setup.ips_file;
	const sidecar = setup.bind_map_file;
	const preview = getConfig().previewEncode;
	const probe = spyOn(capabilities, "probeSrtlaSenderCapabilities");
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
		const launch = () =>
			withStreamLaunchOwnership(
				{
					origin: "ui",
					attemptId: "pair",
					generation: 1,
					cancelled: () => false,
					managed: {
						id: "slot",
						streamid: "fixture",
						current: () => true,
						endpoint,
						attemptId: "pair",
						bond: new PairedBond(),
					},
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
		probe.mockResolvedValue({ bindMap: true, bindMapSchemaVersion: 1 });
		await expect(launch()).rejects.toMatchObject({
			failure: { code: "relay_family_unavailable" },
		});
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
	} finally {
		for (const key of Object.keys(interfaces))
			Reflect.deleteProperty(interfaces, key);
		Object.assign(interfaces, saved);
		probe.mockRestore();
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
