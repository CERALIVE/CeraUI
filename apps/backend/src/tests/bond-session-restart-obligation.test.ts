import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { logger } from "../helpers/logger.ts";
import { getConfig } from "../modules/config.ts";
import { resolvePhysicalDevice } from "../modules/modems/physical-identity.ts";
import {
	processIfconfigOutput,
	resetBondOptOut,
	resetNetifSnapshotForTest,
	triggerNetworkInterfacesChange,
	updateNetif,
} from "../modules/network/network-interfaces.ts";
import {
	refreshUsbNetMarkers,
	resetUsbNetMarkers,
} from "../modules/network/router-cellular-scan.ts";
import { setup } from "../modules/setup.ts";
import * as leases from "../modules/streaming/adapter-leases.ts";
import { resetBindMapWriter } from "../modules/streaming/bind-map-writer.ts";
import {
	identityForIface,
	resetBondIdentities,
} from "../modules/streaming/link-registry.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import { getStreamingBackend } from "../modules/streaming/streaming-engine.ts";
import * as session from "../modules/streaming/streamloop/session.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import * as launch from "../modules/streaming/streamloop/start-stream.ts";
import {
	firstSightIfconfig,
	firstSightPhysicalDevice,
	firstSightScan,
	FIRST_SIGHT_IP as IP,
	FIRST_SIGHT_IFACE as MODEM,
} from "./helpers/bond-first-sight-fixture.ts";

let directory = "";
let savedIps: typeof setup.ips_file;
let savedMap: typeof setup.bind_map_file;
let unhandled: unknown[] = [];
const onUnhandled = (error: unknown) => {
	unhandled.push(error);
};
const GENERATION = 183;

function resetOwners() {
	resetNetifSnapshotForTest();
	resetUsbNetMarkers();
	resetBondOptOut();
	resetBindMapWriter();
	resetBondIdentities();
	srtla.resetPublishedBond();
}

beforeEach(async () => {
	resetOwners();
	directory = await mkdtemp(join(tmpdir(), "bond-session-restart-"));
	savedIps = setup.ips_file;
	savedMap = setup.bind_map_file;
	setup.ips_file = join(directory, "ips");
	setup.bind_map_file = join(directory, "map.json");
	unhandled = [];
	process.on("unhandledRejection", onUnhandled);
});

afterEach(async () => {
	spyOn(getStreamingBackend(), "stop").mockImplementation((complete) => {
		complete();
		return true;
	});
	await session.stopGeneration(GENERATION);
	await new Promise<void>((resolve) => setImmediate(resolve));
	process.off("unhandledRejection", onUnhandled);
	console.log("SESSION_UNHANDLED", unhandled.length);
	expect(unhandled).toEqual([]);
	jest.restoreAllMocks();
	jest.useRealTimers();
	resetOwners();
	setup.ips_file = savedIps;
	setup.bind_map_file = savedMap;
	await rm(directory, { recursive: true, force: true });
});

function mockStreamLaunch() {
	let live = false;
	spyOn(streaming, "getIsStreaming").mockImplementation(() => live);
	spyOn(streaming, "updateConfig").mockResolvedValue({
		pipeline: {
			source: "hdmi",
			name: "Constructed",
			hardware: "generic",
			description: "Constructed",
			supportsAudio: false,
			supportsResolutionOverride: false,
			supportsFramerateOverride: false,
			audio_kind: "none",
		},
		srtlaAddr: "203.0.113.1",
		srtlaPort: 5000,
		streamid: "constructed",
	});
	spyOn(launch, "startStream").mockResolvedValue({ success: true });
	const restart = spyOn(srtla, "restartSrtla").mockImplementation(() => {});
	return {
		start: () => session.start(WebSocket.prototype, {}, GENERATION),
		setLive: () => {
			live = true;
		},
		restart,
	};
}

async function startLive() {
	const stream = mockStreamLaunch();
	expect(await stream.start()).toEqual({
		success: true,
	});
	stream.setLive();
	return stream.restart;
}

test("stream start refuses an unidentified USB-only bond when an exclusion is saved", async () => {
	const output = firstSightIfconfig(MODEM, IP);
	const scan = firstSightScan(output, {
		blocked: [],
		devices: [],
		buses: { [MODEM]: "usb" },
	});
	getConfig().bond_opt_out = { [firstSightPhysicalDevice().linkId]: true };
	await updateNetif();
	scan.clock.now = 15_000;
	const stream = mockStreamLaunch();
	await expect(stream.start()).rejects.toMatchObject({
		failure: expect.objectContaining({
			message: "no_available_network_connections",
		}),
	});
	expect(launch.startStream).not.toHaveBeenCalled();
});

for (const matches of [true, false]) {
	test(`live reload only adds a late USB identity when it does not match the saved exclusion (matches=${matches})`, async () => {
		jest.useFakeTimers();
		const onlyPeer = firstSightIfconfig("eth9", "192.0.2.2");
		const output = `${onlyPeer}\n\n${firstSightIfconfig(MODEM, IP)}`;
		const scan = firstSightScan(onlyPeer, {
			buses: { [MODEM]: "usb", eth9: "platform" },
		});
		const excluded = matches
			? firstSightPhysicalDevice()
			: resolvePhysicalDevice({ ifname: "old", idPath: "usb-0:99" });
		getConfig().bond_opt_out = { [excluded.linkId]: true };
		await updateNetif();
		const restart = await startLive();
		const realPrepare = preparation.prepareSrtlaIpAddresses;
		const pending: Promise<unknown>[] = [];
		spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementation(
			(address) => {
				const result = realPrepare(address);
				pending.push(result);
				return result;
			},
		);
		const drain = async () => {
			for (let seen = -1; seen !== pending.length; ) {
				seen = pending.length;
				await Promise.all(pending);
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
		};
		scan.setOutput(output);
		const publication = updateNetif();
		try {
			await scan.entered;
			jest.advanceTimersByTime(2000);
			await publication;
			scan.clock.now = 15_000;
			processIfconfigOutput(output);
			await drain();
			expect(restart).not.toHaveBeenCalled();
			expect(await Bun.file(setup.ips_file ?? "").text()).toBe("192.0.2.2");

			const preparationsBeforeScan = pending.length;
			scan.release();
			await scan.settle();
			await drain();
			expect(pending).toHaveLength(preparationsBeforeScan + 1);
			expect(restart).toHaveBeenCalledTimes(matches ? 0 : 1);
			expect(await Bun.file(setup.ips_file ?? "").text()).toBe(
				matches ? "192.0.2.2" : `192.0.2.2\n${IP}`,
			);
			expect(identityForIface(MODEM)?.linkId).toBe(
				matches ? undefined : firstSightPhysicalDevice().linkId,
			);
		} finally {
			scan.release();
			await publication;
			await scan.settle();
			await drain();
		}
	});
}

for (const refusal of ["returned", "thrown", "unprepared"] as const) {
	test(`a refused start (${refusal}) releases the adapter holders it opened`, async () => {
		const eth9 = firstSightIfconfig("eth9", "192.0.2.2");
		firstSightScan(eth9);
		await refreshUsbNetMarkers(["eth9"]);
		processIfconfigOutput(eth9);
		await startLive();
		await session.retireGenerationResources(GENERATION);
		spyOn(streaming, "getIsStreaming").mockReturnValue(false);
		const released = spyOn(leases, "closeAdapterLeases");
		if (refusal === "unprepared") {
			spyOn(preparation, "prepareSrtlaIpAddresses").mockRejectedValue(
				new Error("no address list"),
			);
		}
		spyOn(launch, "startStream").mockImplementation(async () => {
			expect(released).not.toHaveBeenCalled();
			if (refusal === "thrown") throw new Error("refused before spawn");
			return {
				success: false,
				error: "refused",
				reason: "refused",
				phase: "spawn-sender",
			};
		});

		const started = session.start(WebSocket.prototype, {}, GENERATION);
		if (refusal === "unprepared") await expect(started).rejects.toThrow();
		else await started;

		expect(released).toHaveBeenCalledTimes(1);
	});
}

test("local retirement detaches only the network refresh owned by its generation", async () => {
	const eth9 = firstSightIfconfig("eth9", "192.0.2.2");
	firstSightScan(eth9);
	await refreshUsbNetMarkers(["eth9"]);
	processIfconfigOutput(eth9);
	await startLive();
	const refreshed = Promise.withResolvers<void>();
	const realPrepare = preparation.prepareSrtlaIpAddresses;
	const prepare = spyOn(
		preparation,
		"prepareSrtlaIpAddresses",
	).mockImplementation((address) => {
		const publication = realPrepare(address);
		void publication.then(() => refreshed.resolve(), refreshed.reject);
		return publication;
	});
	const backendStop = spyOn(getStreamingBackend(), "stop").mockImplementation(
		(complete) => {
			complete();
			return true;
		},
	);
	const retirement: {
		retireGenerationResources?: (generation: number) => Promise<void>;
		stopGeneration: (generation: number) => Promise<void>;
	} = session;
	// Pinned main can release this listener only through remote Stop.
	const retire =
		retirement.retireGenerationResources ?? retirement.stopGeneration;

	await retire(GENERATION + 1);
	triggerNetworkInterfacesChange();
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(prepare).toHaveBeenCalledTimes(1);
	await refreshed.promise;

	await retire(GENERATION);
	triggerNetworkInterfacesChange();
	// Once the earlier refresh has settled, the event's queued callback can run
	// before the next event-loop turn.
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(prepare).toHaveBeenCalledTimes(1);
	expect(backendStop).not.toHaveBeenCalled();
});

for (const mode of ["normal", "thrown", "ips_write_failed"] as const) {
	test(`A1 overlapping refreshes restart once after ${mode} preparation`, async () => {
		const eth9 = firstSightIfconfig("eth9", "192.0.2.2");
		const both = `${eth9}\n\n${firstSightIfconfig("eth10", "198.51.100.2")}`;
		firstSightScan(both);
		await refreshUsbNetMarkers(["eth9", "eth10"]);
		processIfconfigOutput(eth9);
		const restart = await startLive();
		restart.mockClear();
		const warn = spyOn(logger, "warn").mockImplementation(() => logger);
		const realPrepare = preparation.prepareSrtlaIpAddresses;
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const done = Promise.withResolvers<void>();
		const pending: Promise<unknown>[] = [];
		let calls = 0;
		let completions = 0;
		spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementation(
			(address) => {
				const ordinal = ++calls;
				let result: ReturnType<typeof realPrepare>;
				if (ordinal === 1) {
					entered.resolve();
					result = gate.promise.then(() => {
						if (mode === "thrown") throw new Error("first preparation failure");
						if (mode !== "ips_write_failed") return realPrepare(address);
						const good = setup.ips_file;
						setup.ips_file = join(directory, "missing", "ips");
						try {
							return realPrepare(address);
						} finally {
							setup.ips_file = good;
						}
					});
				} else result = realPrepare(address);
				pending.push(result);
				void result.then(
					() => {
						if (++completions === 3) done.resolve();
					},
					() => {
						if (++completions === 3) done.resolve();
					},
				);
				return result;
			},
		);
		try {
			processIfconfigOutput(both);
			await entered.promise;
			triggerNetworkInterfacesChange();
			triggerNetworkInterfacesChange();
			gate.resolve();
			await done.promise;
			await Promise.allSettled(pending);
			await new Promise<void>((resolve) => setImmediate(resolve));
			console.log(
				"A1",
				JSON.stringify({
					mode,
					calls,
					completions,
					restarts: restart.mock.calls.length,
					warns: warn.mock.calls.length,
					unhandled: unhandled.length,
				}),
			);
			expect(calls).toBe(3);
			expect(warn).toHaveBeenCalledTimes(mode === "thrown" ? 1 : 0);
			expect(unhandled).toEqual([]);
			expect(restart).toHaveBeenCalledTimes(1);
		} finally {
			gate.resolve();
			await Promise.allSettled(pending);
		}
	});
}

test("A2 a scan commit alone publishes the physical identity and restarts once", async () => {
	jest.useFakeTimers();
	const eth9 = firstSightIfconfig("eth9", "192.0.2.2");
	const scan = firstSightScan(`${eth9}\n\n${firstSightIfconfig(MODEM, IP)}`);
	await refreshUsbNetMarkers(["eth9"]);
	processIfconfigOutput(eth9);
	const restart = await startLive();
	const realPrepare = preparation.prepareSrtlaIpAddresses;
	const pending: ReturnType<typeof realPrepare>[] = [];
	spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementation(
		(address) => {
			const result = realPrepare(address);
			pending.push(result);
			return result;
		},
	);
	const publication = updateNetif();
	try {
		await scan.entered;
		jest.advanceTimersByTime(2_000);
		await publication;
		await Promise.allSettled(pending);
		expect(restart).toHaveBeenCalledTimes(1);
		restart.mockClear();
		scan.release();
		await scan.settle();
		await new Promise<void>((resolve) => setImmediate(resolve));
		await Promise.allSettled(pending);
		await new Promise<void>((resolve) => setImmediate(resolve));
		console.log(
			"A2",
			JSON.stringify({
				restarts: restart.mock.calls.length,
				identity: identityForIface(MODEM)?.linkId,
				unhandled: unhandled.length,
			}),
		);
		expect(identityForIface(MODEM)?.linkId).toBe(
			firstSightPhysicalDevice().linkId,
		);
		expect(restart).toHaveBeenCalledTimes(1);
	} finally {
		scan.release();
		await publication;
		await scan.settle();
		await Promise.allSettled(pending);
	}
});

test("A3 unchanged Ethernet identity owes no restart after scan and netif refreshes", async () => {
	const eth9 = firstSightIfconfig("eth9", "192.0.2.2");
	firstSightScan(eth9);
	await refreshUsbNetMarkers(["eth9"]);
	processIfconfigOutput(eth9);
	const restart = await startLive();
	const original = identityForIface("eth9");
	const realPrepare = preparation.prepareSrtlaIpAddresses;
	const pending: ReturnType<typeof realPrepare>[] = [];
	spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementation(
		(address) => {
			const result = realPrepare(address);
			pending.push(result);
			return result;
		},
	);
	await refreshUsbNetMarkers(["eth9", "eth10"]);
	triggerNetworkInterfacesChange();
	triggerNetworkInterfacesChange();
	let seen = -1;
	while (seen !== pending.length) {
		seen = pending.length;
		await Promise.allSettled(pending);
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	console.log(
		"A3",
		JSON.stringify({
			refreshes: pending.length,
			restarts: restart.mock.calls.length,
			identity: identityForIface("eth9"),
			unhandled: unhandled.length,
		}),
	);
	expect(restart).toHaveBeenCalledTimes(0);
	expect(identityForIface("eth9")).toEqual(original);
});

for (const release of ["coverage", "deadline"] as const) {
	test(`B13 USB ${release} admission restarts only for applied changes`, async () => {
		jest.useFakeTimers();
		const eth9 = firstSightIfconfig("eth9", "192.0.2.2");
		const output = `${eth9}\n\n${firstSightIfconfig(MODEM, IP)}`;
		const scan = firstSightScan(output, {
			buses: { [MODEM]: "usb", eth9: "platform" },
		});
		await refreshUsbNetMarkers(["eth9"]);
		processIfconfigOutput(eth9);
		const restart = await startLive();
		const realPrepare = preparation.prepareSrtlaIpAddresses;
		const pending: Promise<unknown>[] = [];
		spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementation(
			(address) => {
				const result = realPrepare(address);
				pending.push(result);
				return result;
			},
		);
		const drain = async () => {
			let seen = -1;
			while (seen !== pending.length) {
				seen = pending.length;
				await Promise.allSettled(pending);
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
		};
		const publication = updateNetif();
		try {
			await scan.entered;
			jest.advanceTimersByTime(2_000);
			await publication;
			await drain();
			expect(restart).toHaveBeenCalledTimes(0);
			expect(identityForIface(MODEM)).toBeUndefined();
			if (release === "deadline") {
				scan.clock.now = 15_000;
				processIfconfigOutput(output);
				await drain();
				expect(restart).toHaveBeenCalledTimes(1);
			}
			scan.release();
			await scan.settle();
			await drain();
			expect(identityForIface(MODEM)?.linkId).toBe(
				firstSightPhysicalDevice().linkId,
			);
			expect(restart).toHaveBeenCalledTimes(release === "deadline" ? 2 : 1);
			await updateNetif();
			await drain();
			expect(restart).toHaveBeenCalledTimes(release === "deadline" ? 2 : 1);
		} finally {
			scan.release();
			await publication;
			await scan.settle();
			await drain();
		}
	});
}
