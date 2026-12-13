import { expect, jest, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as runner from "../helpers/run.ts";
import * as config from "../modules/config.ts";
import * as saveListeners from "../modules/config-save-listeners.ts";
import { resolveModemPhysicalIdentity } from "../modules/modems/physical-identity-source.ts";
import { onNetdevRetired } from "../modules/network/netdev-lifetime.ts";
import {
	getNetworkInterfaces,
	handleNetifMonitorEvent,
	netdevPresence,
	netIfBuildMsg,
	onNetworkInterfacesChange,
	resetNetifSnapshotForTest,
	updateNetif,
} from "../modules/network/network-interfaces.ts";
import {
	getUsbPhysicalDescriptor,
	invalidateUsbNetReading,
	onUsbNetReadingInvalidated,
	onUsbNetScanCommitted,
	refreshUsbNetMarkers,
	resetUsbNetMarkers,
	usbNetScanCovers,
} from "../modules/network/router-cellular-scan.ts";
import { onNetifChange } from "../modules/network/state/netif-state.ts";
import * as routes from "../modules/network/uplink-steering/route-manager.ts";
import { readDesiredSteeringState } from "../modules/network/uplink-steering/state-builder.ts";
import { setup } from "../modules/setup.ts";
import { resetBindMapWriter } from "../modules/streaming/bind-map-writer.ts";
import {
	genSrtlaBondEntries,
	publishSrtlaBond,
	resetPublishedBond,
} from "../modules/streaming/srtla.ts";
import { handleORPCMessage } from "../rpc/adapter.ts";
import { buildMsg } from "../rpc/compat.ts";
import { addClient, removeClient } from "../rpc/events.ts";
import type { AppWebSocket } from "../rpc/types.ts";
import { configStage, watchConfigWrite } from "./helpers/bond-config-faults.ts";
import {
	firstSightIfconfig,
	firstSightScan,
	FIRST_SIGHT_IP as IP,
	FIRST_SIGHT_IFACE as MODEM,
} from "./helpers/bond-first-sight-fixture.ts";
import { constructedTwinDeps } from "./helpers/constructed-usb-twins.ts";

const LAN = "ethfixture0";
const BACKUP = "ethfixture1";

// Run this same driver in each checkout. Only external observations are faked.
test("replay first publication and retire an in-flight reading for the same name", async () => {
	const directory = await mkdtemp(join(tmpdir(), "modem-admission-replay-"));
	const configPath = join(directory, "config.json");
	const ips = join(directory, "ips");
	const bindMap = join(directory, "bind-map.json");
	const oldSetup = {
		ips_file: setup.ips_file,
		bind_map_file: setup.bind_map_file,
	};
	const oldConfigPath = config.getConfigFilePath();
	const restartFrom = process.env.CERAUI_MODEM_REPLAY_RESTART_FROM;
	const saveForRestart = process.env.CERAUI_MODEM_REPLAY_SAVE_CONFIG;
	const initialConfig = restartFrom
		? await Bun.file(restartFrom).text()
		: JSON.stringify({ eth_roles: { [LAN]: "shared-lan" } });
	const trace: string[] = [];
	let checkpoint = "cold";
	let storage: ReturnType<typeof watchConfigWrite> | undefined;
	const note = (label: string, ...data: unknown[]) =>
		trace.push(JSON.stringify([checkpoint, label, ...data]));
	const socket = {
		data: { isAuthenticated: true, lastActive: 1_000 },
		send(data: string) {
			if (data.startsWith('{"netif":') || storage)
				note("wire", data, storage?.steps);
			return 0;
		},
	} as AppWebSocket;
	const bytes = async (path: string) =>
		(await Bun.file(path).exists()) ? Bun.file(path).text() : null;
	const fixture = constructedTwinDeps();
	const output = [
		firstSightIfconfig(LAN, "192.0.2.1"),
		firstSightIfconfig(MODEM, IP),
		firstSightIfconfig(BACKUP, "198.51.100.2"),
	].join("\n\n");
	const scan = firstSightScan(output, {
		buses: { [LAN]: "pci", [MODEM]: "usb", [BACKUP]: "pci" },
		usbReader: {
			...fixture,
			resolveLink: (path) => {
				note("resolveLink", path);
				return fixture.resolveLink(path);
			},
			readAttr: (path) => {
				note("readAttr", path);
				return fixture.readAttr(path);
			},
		},
	});
	scan.clock.now = 1_000;
	let modemPresent = true;
	let modemIndex = 42;
	spyOn(netdevPresence, "inSysfs").mockImplementation((name) =>
		name === MODEM ? modemPresent : name === LAN || name === BACKUP,
	);
	spyOn(netdevPresence, "ifindex").mockImplementation((name) =>
		name === MODEM && modemPresent
			? modemIndex
			: name === LAN
				? 41
				: name === BACKUP
					? 43
					: undefined,
	);
	const run: typeof runner.run = async (bin, args) => {
		note("command", bin, args);
		if (bin === "ifconfig") return output;
		if (args?.[0] === "rule") return "0: from all lookup local";
		if (args?.includes("default"))
			return args.includes(BACKUP)
				? `default via 198.51.100.1 dev ${BACKUP}`
				: `default via 100.64.1.1 dev ${MODEM}`;
		return "";
	};
	spyOn(runner, "run").mockImplementation(run);
	const plan = routes.planUplinkRoute;
	spyOn(routes, "planUplinkRoute").mockImplementation((candidate) =>
		plan(candidate, { run }),
	);
	const stops = [
		onUsbNetScanCommitted(() =>
			note(
				"scan-commit",
				usbNetScanCovers(MODEM),
				getUsbPhysicalDescriptor(MODEM),
			),
		),
		onUsbNetReadingInvalidated(() =>
			note("invalidated", usbNetScanCovers(MODEM)),
		),
		onNetdevRetired((name, epoch, fence) =>
			note("retired", name, epoch, fence),
		),
		onNetifChange(() =>
			note("netif-diff", Object.keys(getNetworkInterfaces()), storage?.steps),
		),
		onNetworkInterfacesChange(() => {
			const rows = getNetworkInterfaces();
			note(
				"published",
				usbNetScanCovers(MODEM),
				buildMsg("netif", netIfBuildMsg()),
				rows[MODEM] ? resolveModemPhysicalIdentity(MODEM) : null,
				genSrtlaBondEntries(),
				storage?.steps,
			);
		}),
	];
	const turn = async (label: string, settled?: () => boolean) => {
		for (let tick = 0; tick < (settled ? 100 : 20) && !settled?.(); tick++) {
			await Promise.resolve();
			note("microtask", label, tick);
		}
		if (settled) expect(settled()).toBe(true);
		await new Promise<void>((resolve) => setImmediate(resolve));
		note("immediate", label);
	};
	const snapshot = async (label: string) => {
		const steering = await readDesiredSteeringState(undefined, {
			zonesReadyBypass: true,
		});
		note("steering", label, steering);
		const entries = genSrtlaBondEntries();
		const result = await publishSrtlaBond(entries);
		note(
			"bond",
			label,
			entries,
			result,
			await bytes(ips),
			await bytes(bindMap),
			await bytes(configPath),
		);
		return { steering, entries };
	};
	const configureOff = async (fault: "ENOSPC" | "none") => {
		const before = await bytes(configPath);
		storage = watchConfigWrite(configPath, fault);
		const announce = saveListeners.announceConfigSave;
		const recording = spyOn(
			saveListeners,
			"announceConfigSave",
		).mockImplementation((saved) => {
			note("save-announced", saved.bond_opt_out, storage?.steps);
			announce(saved);
		});
		try {
			await handleORPCMessage(socket, {
				id: fault,
				path: ["network", "configure"],
				input: { name: MODEM, ip: IP, enabled: false },
			});
			const after = await bytes(configPath);
			note("rpc-settled", fault, storage.steps, after);
			expect(storage.steps).toContain("open");
			expect(storage.steps).toContain("close");
			if (fault === "none") {
				expect(storage.steps).toContain("rename");
				expect(after).not.toBe(before);
			} else {
				expect(storage.steps).not.toContain("rename");
				expect(after).toBe(before);
			}
		} finally {
			recording.mockRestore();
			storage.restore();
			storage = undefined;
		}
	};
	let first: Promise<void> | undefined;
	let stale: Promise<boolean> | undefined;
	let replacement: Promise<boolean> | undefined;
	try {
		// Drive admission by scan gates, not elapsed time. Bun leaves microtasks
		// and setImmediate native, so the ordering checkpoints still observe them.
		jest.useFakeTimers({ now: scan.clock.now });
		addClient(socket);
		setup.ips_file = ips;
		setup.bind_map_file = bindMap;
		config.setConfigFilePath(configPath);
		await Bun.write(configPath, initialConfig);
		await config.loadConfig();
		note(
			"initial",
			await bytes(configPath),
			await bytes(ips),
			await bytes(bindMap),
			getNetworkInterfaces(),
		);
		const writeTrace = async () => {
			const target = process.env.CERAUI_MODEM_REPLAY_TRACE;
			if (target) {
				// Only fixture-owned file paths (including the writer's PID) differ.
				await Bun.write(
					target,
					`${trace.join("\n").replaceAll(configStage(configPath), "<config-stage>").replaceAll(directory, "<fixture>")}\n`,
				);
			}
		};
		checkpoint = "first-sight";
		let pollSettled = false;
		first = Promise.resolve(updateNetif()).then(() => {
			note("poll-settled");
			pollSettled = true;
		});
		await scan.entered;
		await turn("held");
		expect(getNetworkInterfaces()[MODEM]).toBeUndefined();
		const covering = scan.settle();
		expect(scan.settle()).toBe(covering);
		scan.release();
		await Promise.all([
			first,
			covering.then((changed) => note("coverage-settled", changed)),
			turn("released", () => pollSettled),
		]);
		const commit = trace.findIndex((row) => row.includes('"scan-commit"'));
		const published = trace.findIndex((row) => row.includes('"published"'));
		expect(commit).toBeGreaterThanOrEqual(0);
		expect(published).toBeGreaterThan(commit);
		const admitted = await snapshot("covered");
		expect(admitted.entries.map(({ iface }) => iface)).toEqual(
			restartFrom ? [BACKUP] : [MODEM, BACKUP],
		);
		expect(admitted.steering).toMatchObject({
			uplinks: [{ ifname: BACKUP }, { ifname: MODEM }],
			routes: [{ ifname: BACKUP }, { ifname: MODEM }],
		});
		if (restartFrom) {
			await writeTrace();
			return;
		}

		checkpoint = "failed-opt-out";
		// Save the normalized starting bytes before arming the old-size write cap.
		config.saveConfig();
		await configureOff("ENOSPC");
		await config.loadConfig();
		checkpoint = "opt-out";
		await configureOff("none");
		await config.loadConfig();
		expect(
			(await snapshot("reloaded")).entries.map(({ iface }) => iface),
		).toEqual([BACKUP]);
		if (saveForRestart) await Bun.write(saveForRestart, Bun.file(configPath));

		checkpoint = "epoch-only";
		const expanded = [LAN, MODEM, BACKUP, "ethfixture2"];
		scan.block(MODEM);
		stale = refreshUsbNetMarkers(expanded);
		await scan.enteredFor(MODEM);
		let rearmed = false;
		const stopRearm = onUsbNetScanCommitted(() => {
			if (usbNetScanCovers(MODEM)) return;
			scan.block(MODEM);
			rearmed = true;
		});
		stops.push(stopRearm);
		// Keep the OS witness constant: only the removed epoch makes this read stale.
		invalidateUsbNetReading(MODEM, 1);
		scan.release();
		await stale;
		expect(usbNetScanCovers(MODEM)).toBe(false);
		expect(getUsbPhysicalDescriptor(MODEM)).toBeUndefined();
		expect(usbNetScanCovers(LAN)).toBe(true);
		expect(usbNetScanCovers(BACKUP)).toBe(true);
		expect(rearmed).toBe(true);
		stopRearm();
		await scan.enteredFor(MODEM); // The scanner, not the test, starts this retry.
		replacement = refreshUsbNetMarkers(expanded);
		scan.release();
		expect(await replacement).toBe(true);
		expect(getUsbPhysicalDescriptor(MODEM)).toBeDefined();
		note(
			"epoch-replacement-settled",
			usbNetScanCovers(LAN),
			usbNetScanCovers(MODEM),
		);

		checkpoint = "retire-and-reuse";
		scan.block(MODEM);
		stale = refreshUsbNetMarkers([LAN, MODEM], undefined, { resample: false });
		await scan.enteredFor(MODEM);
		modemPresent = false;
		handleNetifMonitorEvent({
			type: "device-state",
			device: MODEM,
			state: "down",
		});
		modemPresent = true;
		modemIndex++;
		handleNetifMonitorEvent({
			type: "device-state",
			device: MODEM,
			state: "up",
		});
		scan.release();
		await Promise.all([
			stale.then((changed) => note("old-scan-settled", changed)),
			turn("retired"),
		]);
		expect(usbNetScanCovers(MODEM)).toBe(false);
		expect(getUsbPhysicalDescriptor(MODEM)).toBeUndefined();
		await updateNetif();
		expect(usbNetScanCovers(MODEM)).toBe(true);
		expect(
			(await snapshot("replacement")).entries.map(({ iface }) => iface),
		).toEqual([BACKUP]);
		expect(trace.some((row) => row.includes('"wire"'))).toBe(true);
		await writeTrace();
	} finally {
		scan.release();
		await Promise.allSettled([first, stale, replacement]);
		removeClient(socket);
		for (const stop of stops) stop();
		jest.restoreAllMocks();
		jest.useRealTimers();
		resetNetifSnapshotForTest();
		resetUsbNetMarkers();
		resetBindMapWriter();
		resetPublishedBond();
		config.setConfigFilePath(oldConfigPath);
		Object.assign(setup, oldSetup);
		await rm(directory, { recursive: true, force: true });
	}
});
