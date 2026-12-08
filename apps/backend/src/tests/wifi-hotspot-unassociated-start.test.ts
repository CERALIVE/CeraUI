import { expect, spyOn, test } from "bun:test";
import type { WifiAdapterMode } from "@ceraui/rpc/schemas";
import * as config from "../modules/config.ts";
import * as nm from "../modules/network/network-manager.ts";
import { withWifiRequestBinding } from "../modules/wifi/wifi-binding.ts";
import {
	defaultHotspotDeps,
	startHotspotLocked,
	wifiHotspotStart,
} from "../modules/wifi/wifi-hotspot-activation.ts";
import { handleWifiMonitorEvent } from "../modules/wifi/wifi-hotspot-monitor.ts";
import * as profiles from "../modules/wifi/wifi-hotspot-profile-operation.ts";
import { bindingForRow } from "../modules/wifi/wifi-operation-binding.ts";
import { suspendWifiRadioRow } from "../modules/wifi/wifi-radio-publication.ts";
import { ACTIVE_PATH, RUN_ID } from "./helpers/wifi-active-observation.ts";
import { hybridFixture, MAC } from "./helpers/wifi-hybrid-start.ts";

async function idleStartFixture(
	saved: WifiAdapterMode | undefined,
	resolveUnspecifiedToLeg = false,
) {
	const f = await hybridFixture(false, true, true);
	f.target.parentLink("Not connected.\n");
	f.target.parentState("30 (disconnected)");
	f.target.station("");
	f.row.conn = null;
	delete f.row.activeConn;
	const parent = f.row.ifname;
	const leg = `clap-${parent}`;
	const existingLeg = f.target.objects.get(leg);
	if (!existingLeg) throw new Error("Missing idle virtual leg fixture");
	const originalLeg = { ...existingLeg };
	const modeBefore: Record<string, WifiAdapterMode> = saved
		? { [MAC]: saved }
		: {};
	const previous = config.getConfig().wifi_modes;
	config.getConfig().wifi_modes = modeBefore;
	const modeWrites: (typeof previous)[] = [];
	spyOn(config, "saveConfig").mockImplementation(() => {
		modeWrites.push({ ...config.getConfig().wifi_modes });
	});
	const instance = {
		path: "/org/freedesktop/NetworkManager/Settings/1",
		fingerprint: "test-ap",
		runId: RUN_ID,
		file: { filename: "test", device: "1", inode: "2", ctime: "3" },
	};
	spyOn(profiles, "runHotspotProfileOperation").mockImplementation(
		async (operation) => ({
			checked: true,
			success: Boolean(
				await (operation.kind === "modify"
					? operation.run(operation.fields)
					: operation.run(instance)),
			),
			instance,
		}),
	);
	let stationProfileIfname = "";
	let stationProfileState = "";
	let activeAp: { ifname: string; uuid: string } | undefined;
	spyOn(nm, "nmConnsGet").mockImplementation(async (fields) => {
		const columns: Record<string, string> = {
			type: "802-11-wireless",
			active: stationProfileState ? "yes" : "no",
			state: stationProfileState,
			device: stationProfileIfname,
		};
		return [
			fields
				.split(",")
				.map((field) => columns[field])
				.join(":"),
			"",
		];
	});
	spyOn(nm, "nmDevices").mockImplementation(async () =>
		activeAp ? [`${activeAp.ifname}:wifi:connected:${activeAp.uuid}`] : [],
	);
	const outcomes: unknown[] = [];
	const deps = {
		...f.activationDeps,
		recordIntent: defaultHotspotDeps.recordIntent,
		readProfileInstance: async () => instance,
		publishOutcome: (_kind: unknown, _device: unknown, result: unknown) => {
			outcomes.push(result);
		},
		pruneHotspotConns: async () => {
			f.effects.push("prune");
		},
		nmConnect: (async (uuid, _timeout, receipt, _onTimeout, requested) => {
			const fields = f.fields;
			const defaultDevice = resolveUnspecifiedToLeg ? leg : parent;
			const ifname =
				requested ??
				(fields["connection.interface-name"] ||
					(fields["802-11-wireless.mac-address"] === MAC
						? defaultDevice
						: undefined));
			const object = ifname && f.target.objects.get(ifname);
			if (uuid !== "test-ap" || !ifname || !object) return false;
			activeAp = { ifname, uuid };
			object.type = "AP";
			f.effects.push("up");
			if (ifname === parent) {
				f.target.parentState("100 (connected)");
				f.target.station(uuid);
			} else {
				f.target.state("100 (connected)");
				f.target.active(uuid);
			}
			receipt?.(ACTIVE_PATH);
			return true;
		}) satisfies typeof nm.nmConnect,
	};
	const binding = bindingForRow(MAC, f.row);
	if (!binding) throw new Error("Missing parent radio binding");
	const beginJoin = () => {
		f.target.parentState("50 (connecting (configuring))");
		f.target.station("station-uuid");
		stationProfileState = "activating";
		stationProfileIfname = parent;
	};
	return {
		...f,
		deps,
		modeBefore,
		modeWrites,
		activeAp: () => activeAp,
		outcomes,
		unreadableNm: () => spyOn(nm, "nmDeviceProp").mockResolvedValue(undefined),
		queueJoin: () => {
			stationProfileState = "activating";
			stationProfileIfname = parent;
		},
		otherActivation: (state: string, device = "") => {
			stationProfileState = state;
			stationProfileIfname = device;
		},
		alreadyRunning: (uuid = "test-ap") => {
			const radio = f.target.objects.get(parent);
			if (!radio) throw new Error("Missing idle parent fixture");
			radio.type = "AP";
			f.target.parentState("100 (connected)");
			f.target.station(uuid);
			activeAp = { ifname: parent, uuid };
			f.row.conn = "test-ap";
			f.row.activeConn = "test-ap";
			f.row.activeMode = "ap";
		},
		beginJoin,
		start: () =>
			withWifiRequestBinding(
				{ device: "0", expected: binding.token, kind: "config" },
				() => wifiHotspotStart({ device: 0 }, deps),
			),
		startLegacy: () => wifiHotspotStart({ device: 0 }, deps),
		restoreStart: () =>
			startHotspotLocked(MAC, f.row, deps, {
				binding: { ...binding, bootRestore: "verified" },
			}),
		confirm: () =>
			handleWifiMonitorEvent({
				type: "device-state",
				device: parent,
				state: "connected",
			}),
		expectUntouchedLeg: () => {
			expect(f.target.objects.get(leg)).toEqual(originalLeg);
			expect(f.target.autoconnect()).toBe("yes");
			expect(f.row.concurrentHotspot).toBeUndefined();
			expect(
				f.target.calls.some(
					(args) => args.includes("interface") && args.includes("add"),
				),
			).toBe(false);
		},
		restore: async () => {
			config.getConfig().wifi_modes = previous;
			await f.restore();
		},
	};
}

const REFUSAL = {
	success: false,
	error: "activation-failed",
	reason: "hybrid-channel-not-permitted",
} as const;
const IDLE_REFUSAL = { ...REFUSAL, reason: "hotspot-radio-not-idle" } as const;

type IdleStartFixture = Awaited<ReturnType<typeof idleStartFixture>>;

function expectNoAp(f: IdleStartFixture) {
	expect(f.activeAp()).toBeUndefined();
	expect(f.target.objects.get(f.row.ifname)?.type).toBe("managed");
	f.expectUntouchedLeg();
	expect(config.getConfig().wifi_modes).toEqual(f.modeBefore);
}

test.each([undefined, "station"] as const)(
	"Enable Hotspot on an idle radio confirms a plain parent AP (saved mode: %s)",
	async (saved) => {
		const f = await idleStartFixture(saved);
		try {
			expect(await f.start()).toEqual({ success: true });
			expect(f.activeAp()).toEqual({ ifname: f.row.ifname, uuid: "test-ap" });
			await f.confirm();
			expect(f.outcomes).toEqual([{ success: true }]);
			expect(f.row.conn).toBe("test-ap");
			expect(f.target.objects.get(f.row.ifname)?.type).toBe("AP");
			f.expectUntouchedLeg();
			expect(config.getConfig().wifi_modes).toEqual({ [MAC]: "hotspot" });
			expect(f.modeWrites).toEqual([{ [MAC]: "hotspot" }]);
		} finally {
			await f.restore();
		}
	},
);

test.each([
	["deactivated", ""],
	["deactivating", ""],
	["activated", "wlan9"],
] as const)(
	"a %s Wi-Fi activation off the parent (%s) does not block Start",
	async (state, device) => {
		const f = await idleStartFixture("station");
		try {
			f.otherActivation(state, device);
			expect(await f.start()).toEqual({ success: true });
			await f.confirm();
			expect(f.outcomes).toEqual([{ success: true }]);
			expect(f.activeAp()).toEqual({ ifname: f.row.ifname, uuid: "test-ap" });
			f.expectUntouchedLeg();
			expect(config.getConfig().wifi_modes).toEqual({ [MAC]: "hotspot" });
		} finally {
			await f.restore();
		}
	},
);

test.each([undefined, "station"] as const)(
	"repeat Start repairs reboot intent without restarting an owned parent AP (%s)",
	async (saved) => {
		const f = await idleStartFixture(saved);
		try {
			f.alreadyRunning();
			expect(await f.start()).toEqual({ success: true });
			expect(f.outcomes).toEqual([{ success: true }]);
			expect(f.activeAp()).toEqual({ ifname: f.row.ifname, uuid: "test-ap" });
			f.expectUntouchedLeg();
			expect(f.effects).toEqual([]);
			expect(config.getConfig().wifi_modes).toEqual({ [MAC]: "hotspot" });
		} finally {
			await f.restore();
		}
	},
);

test("a cached parent AP cannot make Start succeed for a different live UUID", async () => {
	const f = await idleStartFixture("station");
	try {
		f.alreadyRunning("foreign-ap");
		expect(await f.start()).toEqual(IDLE_REFUSAL);
		expect(f.activeAp()).toEqual({ ifname: f.row.ifname, uuid: "foreign-ap" });
		f.expectUntouchedLeg();
		expect(f.effects).toEqual([]);
		expect(f.modeWrites).toEqual([]);
		expect(config.getConfig().wifi_modes).toEqual(f.modeBefore);
	} finally {
		await f.restore();
	}
});

test("a legacy idle fallback still activates the sampled parent, not NM's default candidate", async () => {
	const f = await idleStartFixture(undefined, true);
	const resumePublication = suspendWifiRadioRow(f.row);
	try {
		expect(await f.startLegacy()).toEqual({ success: true });
		expect(f.activeAp()).toEqual({ ifname: f.row.ifname, uuid: "test-ap" });
		await f.confirm();
		expect(f.outcomes).toEqual([{ success: true }]);
		f.expectUntouchedLeg();
		expect(config.getConfig().wifi_modes).toEqual({ [MAC]: "hotspot" });
	} finally {
		resumePublication();
		await f.restore();
	}
});

test.each([
	["empty iw reply", (f: IdleStartFixture) => f.target.parentLink("")],
	["unknown iw reply", (f: IdleStartFixture) => f.target.parentLink("busy?")],
	["missing NM reply", (f: IdleStartFixture) => f.unreadableNm()],
	[
		"mismatched iw parent",
		(f: IdleStartFixture) => f.target.reportParentIndex(99),
	],
	["activating station profile", (f: IdleStartFixture) => f.beginJoin()],
	["queued station profile", (f: IdleStartFixture) => f.queueJoin()],
	[
		"unattributed activating Wi-Fi profile",
		(f: IdleStartFixture) => f.otherActivation("activating"),
	],
] as const)("Enable Hotspot refuses with %s", async (_name, arrange) => {
	const f = await idleStartFixture("station");
	try {
		arrange(f);
		expect(await f.start()).toEqual(IDLE_REFUSAL);
		expectNoAp(f);
		expect(f.effects).toEqual([]);
		expect(f.modeWrites).toEqual([]);
	} finally {
		await f.restore();
	}
});

test.each(["profile write", "Up"] as const)(
	"an NM autojoin before the %s permit refuses and restores absent intent",
	async (boundary) => {
		const f = await idleStartFixture(undefined);
		try {
			const reached = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			const pause = async () => {
				reached.resolve();
				await proceed.promise;
			};
			const read = f.deps.readProfilePins;
			const write = f.deps.nmConnSetFields;
			if (boundary === "profile write") {
				spyOn(f.deps, "readProfilePins").mockImplementation(async () => {
					await pause();
					return read();
				});
			} else {
				spyOn(f.deps, "nmConnSetFields").mockImplementation(async (...args) => {
					const written = await write(...args);
					await pause();
					return written;
				});
			}
			const start = f.start();
			await Promise.race([reached.promise, start]);
			f.beginJoin();
			proceed.resolve();
			expect(await start).toEqual(IDLE_REFUSAL);
			expectNoAp(f);
			expect(f.effects).toEqual(boundary === "Up" ? ["write"] : []);
		} finally {
			await f.restore();
		}
	},
);

test("an explicit Hybrid choice still refuses without a Wi-Fi link", async () => {
	const f = await idleStartFixture("hybrid");
	try {
		expect(await f.start()).toEqual(REFUSAL);
		expectNoAp(f);
		expect(f.effects).toEqual([]);
		expect(f.modeWrites).toEqual([]);
	} finally {
		await f.restore();
	}
});

test("a Hybrid-preferred boot restore still refuses without a Wi-Fi link", async () => {
	const f = await idleStartFixture(undefined);
	try {
		expect(await f.restoreStart()).toEqual(REFUSAL);
		expectNoAp(f);
		expect(f.effects).toEqual([]);
		expect(f.modeWrites).toEqual([]);
	} finally {
		await f.restore();
	}
});
