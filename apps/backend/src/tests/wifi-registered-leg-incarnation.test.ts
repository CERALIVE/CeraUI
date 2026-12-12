import { expect, spyOn, test } from "bun:test";
import * as exec from "../helpers/exec.ts";
import {
	defaultNetworkIngestDeps,
	RTMP_GATEWAY_UNIT,
	refreshNetworkIngestInfo,
	resetNetworkIngestState,
	resolvePrimaryLanIp,
} from "../modules/network/network-ingest.ts";
import {
	getNetworkInterfaces,
	isBondCandidate,
	processIfconfigOutput,
	resetNetifSnapshotForTest,
} from "../modules/network/network-interfaces.ts";
import * as nm from "../modules/network/network-manager.ts";
import * as nmSecrets from "../modules/network/network-manager-secret.ts";
import {
	refreshUsbNetMarkers,
	resetUsbNetMarkers,
} from "../modules/network/router-cellular-scan.ts";
import * as routes from "../modules/network/uplink-steering/route-manager.ts";
import { readDesiredSteeringState } from "../modules/network/uplink-steering/state-builder.ts";
import { rememberHotspotCredentials } from "../modules/wifi/hotspot-credentials.ts";
import * as wifi from "../modules/wifi/wifi.ts";
import { setApStaCapabilityRunnerForTest } from "../modules/wifi/wifi-ap-sta-capability.ts";
import * as capabilities from "../modules/wifi/wifi-capabilities.ts";
import * as connections from "../modules/wifi/wifi-connections.ts";
import * as hotspotConfig from "../modules/wifi/wifi-hotspot-config.ts";
import { settlePending } from "../modules/wifi/wifi-hotspot-monitor.ts";
import {
	resetWifiConnectionModeCache,
	stopWifiUpdateLoopForTest,
	wifiUpdateDevices,
} from "../modules/wifi/wifi-interfaces.ts";
import { constructedTwinDeps } from "./helpers/constructed-usb-twins.ts";
import {
	nmcliFieldNames,
	nmcliFieldOutput,
} from "./helpers/nmcli-field-output.ts";
import { hybridFixture } from "./helpers/wifi-hybrid-start.ts";
import {
	type NetdevLink,
	type ReplacementKind,
	replacementKinds,
	replacementLink,
} from "./helpers/wifi-incarnation-replacements.ts";
import { mockWifiNameEvidence } from "./helpers/wifi-name-evidence.ts";

const leg = "clap-wlan0";
const parentLink: NetdevLink = { assignment: "2", phy: 0, ifindex: 3 };
const legLink: NetdevLink = { assignment: "3", phy: 0, ifindex: 4 };
const station =
	"wlan0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>\n        ether 02:00:00:00:00:15";
const wired =
	"eth0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>\n        inet 198.51.100.88  netmask 255.255.255.0\n        ether 02:00:00:00:00:01";
const owned = "test-ap";
const foreign = "foreign-ap";

let legRoster: readonly string[] = [];
// Planning needs one uplink; elsewhere a wired address would outrank the hotspot.
let wiredUplink = false;

function placeLeg(link: NetdevLink | undefined, active = owned) {
	mockWifiNameEvidence({ wlan0: parentLink, ...(link ? { [leg]: link } : {}) });
	const suffix = link?.ifindex.toString(16).padStart(2, "0");
	processIfconfigOutput(
		[
			station,
			...(link
				? [
						`${leg}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>\n        inet 192.0.2.44  netmask 255.255.255.0\n        ether 02:00:00:00:00:${suffix}`,
					]
				: []),
			...(wiredUplink ? [wired] : []),
		].join("\n\n"),
	);
	legRoster = [
		"wlan0:wifi:connected:station-uuid",
		...(link ? [`${leg}:wifi:connected:${active}`] : []),
	];
}

const replace = (kind: ReplacementKind) => () =>
	placeLeg(
		replacementLink(kind, legLink),
		kind === "foreign AP" ? foreign : owned,
	);

/** One await, held once: the leg is replaced while the operation waits there. */
function boundaryGate() {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let armed = true;
	return {
		reached: reached.promise,
		release: () => release.resolve(),
		async hold() {
			if (!armed) return;
			armed = false;
			reached.resolve();
			await release.promise;
		},
	};
}

async function crossBoundary<T>(
	run: () => Promise<T>,
	at: ReturnType<typeof boundaryGate>,
	replaceLeg: () => void,
): Promise<T> {
	const operation = run();
	const finished = operation.then(
		() => true,
		() => true,
	);
	if (await Promise.race([at.reached.then(() => false), finished]))
		throw new Error("operation finished before reaching the boundary");
	replaceLeg();
	at.release();
	return operation;
}

async function registeredLeg(uplink = false) {
	// The fixture stamps the parent when it registers the row.
	mockWifiNameEvidence({ wlan0: parentLink, [leg]: legLink });
	const f = await hybridFixture();
	wiredUplink = uplink;
	placeLeg(legLink);
	await refreshUsbNetMarkers(["wlan0", leg, "eth0"], constructedTwinDeps());
	rememberHotspotCredentials("02:00:00:00:00:99", {
		ssid: "Other AP",
		password: "other-synthetic",
		conn: foreign,
		channel: "ch_11",
	});
	return f;
}

const confirm = async (f: Awaited<ReturnType<typeof hybridFixture>>) => {
	expect(await f.start()).toEqual({ success: true });
	settlePending("wlan0", true);
};

async function restore(f: Awaited<ReturnType<typeof hybridFixture>>) {
	await f.restore();
	resetNetworkIngestState();
	processIfconfigOutput("");
	// Publishing the emptied device list schedules a real Wi-Fi rediscovery.
	stopWifiUpdateLoopForTest();
	resetNetifSnapshotForTest();
	resetUsbNetMarkers();
}

async function authority(
	plan?: Awaited<ReturnType<typeof readDesiredSteeringState>>,
) {
	const links = getNetworkInterfaces();
	const desired =
		plan ??
		(await readDesiredSteeringState(undefined, {
			zonesReadyBypass: true,
			hasAppliedState: true,
		}));
	const entry = links[leg];
	return {
		visible: Boolean(wifi.wifiBuildMsg()["0"]?.hotspot),
		registered: connections.getRegisteredHybridBinding(leg)?.activeConn ?? null,
		address:
			resolvePrimaryLanIp(links, defaultNetworkIngestDeps.isRadioInApMode) ??
			null,
		zones:
			"clientZones" in desired
				? desired.clientZones.map((zone) => zone.ifname)
				: "pending",
		bond: entry ? isBondCandidate(leg, entry) : false,
	};
}

const live = {
	visible: true,
	registered: owned,
	address: "192.0.2.44",
	zones: [leg],
	bond: false,
};
const none = {
	visible: false,
	registered: null,
	address: null,
	zones: [],
	bond: false,
};

const kinds = <B extends string>(boundaries: readonly B[]) =>
	boundaries.flatMap((boundary) =>
		replacementKinds.map((kind) => [boundary, kind] as const),
	);

// ─── Start registers the leg; no discovery runs before the consumers ─────────

test("control: a leg registered through Start keeps its authority", async () => {
	const f = await registeredLeg();
	try {
		await confirm(f);
		expect(await authority()).toEqual(live);
	} finally {
		await restore(f);
	}
});

test.each(kinds(["Start confirmation", "after confirmation"]))(
	"a leg replaced at %s (%s) loses every network authority",
	async (boundary, kind) => {
		const f = await registeredLeg();
		try {
			expect(await f.start()).toEqual({ success: true });
			if (boundary === "Start confirmation") replace(kind)();
			settlePending("wlan0", true);
			if (boundary === "after confirmation") replace(kind)();
			expect(await authority()).toEqual(none);
		} finally {
			await restore(f);
		}
	},
);

test.each(replacementKinds)(
	"a replaced leg that deactivates keeps its registration stamp (%s)",
	async (kind) => {
		const f = await registeredLeg();
		try {
			await confirm(f);
			replace(kind)();
			connections.handleWifiMonitorEvent({
				type: "device-state",
				device: leg,
				state: "disconnected",
			});
			expect(await authority()).toEqual(none);
		} finally {
			await restore(f);
		}
	},
);

// ─── Consumer awaits after registration ──────────────────────────────────────

function plannerAcross(at: ReturnType<typeof boundaryGate>) {
	spyOn(routes, "planUplinkRoute").mockImplementation(async (candidate) => {
		await at.hold();
		return { ...candidate, table: "eth0", managed: false };
	});
	return readDesiredSteeringState(undefined, {
		zonesReadyBypass: true,
		hasAppliedState: true,
	});
}

function ingestAcross(at: ReturnType<typeof boundaryGate>) {
	return refreshNetworkIngestInfo({
		...defaultNetworkIngestDeps,
		shouldUseMocks: () => false,
		isRealDevice: async () => true,
		getSourceKinds: () => new Set(["rtmp"]),
		probeMediamtxSrt: async () => false,
		probeServiceActive: async (unit) => {
			if (unit !== RTMP_GATEWAY_UNIT) return false;
			await at.hold();
			return true;
		},
	});
}

test("control: route planning and ingest probes keep a current registered leg", async () => {
	const f = await registeredLeg(true);
	try {
		await confirm(f);
		const plan = boundaryGate();
		const desired = await crossBoundary(
			() => plannerAcross(plan),
			plan,
			() => undefined,
		);
		expect("clientZones" in desired && desired.clientZones).toEqual([
			{ ifname: leg, ipv4Cidr: "192.0.2.0/24" },
		]);
		wiredUplink = false;
		placeLeg(legLink);
		const probe = boundaryGate();
		const info = await crossBoundary(
			() => ingestAcross(probe),
			probe,
			() => undefined,
		);
		expect(info.rtmp?.url).toBe("rtmp://192.0.2.44:1935/publish/live");
	} finally {
		await restore(f);
	}
});

test.each(replacementKinds)(
	"route planning cancels the stale plan for a leg replaced while planning (%s)",
	async (kind) => {
		const f = await registeredLeg(true);
		try {
			await confirm(f);
			const at = boundaryGate();
			const desired = await crossBoundary(
				() => plannerAcross(at),
				at,
				replace(kind),
			);
			expect(desired).toEqual({
				pending: true,
				netifReady: true,
				reason: "replaced",
			});
		} finally {
			await restore(f);
		}
	},
);

test.each(replacementKinds)(
	"ingest advertises no hotspot for a leg replaced during the service probe (%s)",
	async (kind) => {
		const f = await registeredLeg();
		try {
			await confirm(f);
			const at = boundaryGate();
			const info = await crossBoundary(
				() => ingestAcross(at),
				at,
				replace(kind),
			);
			expect(info.rtmp).toEqual({
				service_active: true,
				url: null,
				unavailable_reason: "no_lan_or_hotspot_address",
			});
		} finally {
			await restore(f);
		}
	},
);

// ─── Discovery after Start: the registered binding is re-proven, not trusted ─

const discoveryBoundaries = [
	"NM roster",
	"leg AP mode",
	"profile details",
	"channel reconcile",
] as const;

function discoveryAcross(
	boundary: (typeof discoveryBoundaries)[number] | undefined,
	at: ReturnType<typeof boundaryGate>,
) {
	resetWifiConnectionModeCache();
	spyOn(nm, "nmDevices").mockImplementation(async () => {
		if (boundary === "NM roster") await at.hold();
		return [...legRoster];
	});
	spyOn(exec, "execFileP").mockImplementation(async (bin, argv = []) => {
		if (bin !== "nmcli" || !argv.includes("show"))
			throw new Error("Unexpected discovery command");
		const uuid = argv.at(-1);
		const ap = uuid === owned || uuid === foreign;
		const fields = nmcliFieldNames(argv);
		if (
			ap &&
			boundary === "leg AP mode" &&
			fields.length === 1 &&
			fields[0] === "802-11-wireless.mode"
		)
			await at.hold();
		if (
			ap &&
			boundary === "profile details" &&
			fields.includes("802-11-wireless.ssid")
		)
			await at.hold();
		return {
			stdout: nmcliFieldOutput(argv, (field) => {
				if (field === "802-11-wireless.mode")
					return ap ? "ap" : "infrastructure";
				if (field === "connection.interface-name") return leg;
				if (field === "802-11-wireless.ssid") return "Synthetic AP";
				if (field === "802-11-wireless-security.psk") return "synthetic-only";
				if (field === "802-11-wireless.band") return "bg";
				if (field === "802-11-wireless.channel") return "1";
				if (field === "802-11-wireless-security.key-mgmt") return "wpa-psk";
				return "";
			}),
			stderr: "",
		};
	});
	spyOn(nmSecrets, "readVerifiedNmWifiSecret").mockResolvedValue(
		"synthetic-only",
	);
	spyOn(wifi, "wifiUpdateSavedConns").mockResolvedValue(undefined);
	spyOn(connections, "wifiUpdateScanResult").mockResolvedValue(true);
	spyOn(connections, "wifiScheduleScanRefresh").mockImplementation(
		() => undefined,
	);
	spyOn(capabilities, "refreshWifiCapabilities").mockResolvedValue(undefined);
	setApStaCapabilityRunnerForTest(async (_bin, args) =>
		args[0] === "dev"
			? "wiphy 0"
			: "valid interface combinations:\n * #{ managed, P2P-client } <= 2, #{ AP } <= 1, #{ P2P-device } <= 1, total <= 3, #channels <= 1",
	);
	const reconcile = hotspotConfig.reconcileHybridStationChannel;
	spyOn(hotspotConfig, "reconcileHybridStationChannel").mockImplementation(
		async (macAddress, row) => {
			if (boundary === "channel reconcile") await at.hold();
			return reconcile(macAddress, row);
		},
	);
	return wifiUpdateDevices();
}

test.each(discoveryBoundaries)(
	"control: discovery keeps a registered leg that stays the same netdev across %s",
	async (boundary) => {
		const f = await registeredLeg();
		try {
			await confirm(f);
			const at = boundaryGate();
			await crossBoundary(
				() => discoveryAcross(boundary, at),
				at,
				() => undefined,
			);
			expect(await authority()).toEqual(live);
		} finally {
			await restore(f);
		}
	},
);

test.each(replacementKinds)(
	"after a replacement (%s) only the parent's own profile on its PHY regains authority",
	async (kind) => {
		const f = await registeredLeg();
		try {
			await confirm(f);
			replace(kind)();
			expect(await authority()).toEqual(none);
			await discoveryAcross(undefined, boundaryGate());
			expect(await authority()).toEqual(
				kind === "same netdev again" || kind === "tool-created" ? live : none,
			);
		} finally {
			await restore(f);
		}
	},
);

test.each(kinds(discoveryBoundaries))(
	"discovery drops a registered leg replaced at %s (%s)",
	async (boundary, kind) => {
		const f = await registeredLeg();
		try {
			await confirm(f);
			const at = boundaryGate();
			await crossBoundary(
				() => discoveryAcross(boundary, at),
				at,
				replace(kind),
			);
			expect(await authority()).toEqual(none);
		} finally {
			await restore(f);
		}
	},
);
