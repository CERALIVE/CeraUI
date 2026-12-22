/*
  WPA3-SAE station join — the profile is BUILT with `key-mgmt sae`, and only
  when the AP leaves no other leg.

  Inspect the private D-Bus profile separately from the activation argv.
  A transition network must retain its WPA2 leg.
*/

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";

import {
	classifyWifiStationSecurity,
	requiresSaeKeyMgmt,
	wifiJoinRefusal,
} from "@ceraui/rpc";
import { call } from "@orpc/server";
import { logger } from "../helpers/logger.ts";
import type { MacAddress } from "../modules/network/network-manager.ts";
import * as networkManager from "../modules/network/network-manager.ts";
import type { MessageSocket } from "../modules/ui/message-socket.ts";
import * as websocket from "../modules/ui/websocket-server.ts";
import {
	handleWifi,
	type NmcliRun,
	setWifiJoinNmcliRunner,
	wifiSiblingConnections,
	wifiUpdateSavedConns,
} from "../modules/wifi/wifi.ts";
import {
	addWifiInterface,
	getWifiInterfacesByMacAddress,
	removeWifiInterface,
} from "../modules/wifi/wifi-connections.ts";
import {
	getWifiIdToMacAddress,
	type WifiInterface,
} from "../modules/wifi/wifi-interfaces.ts";
import {
	planWifiStationJoin,
	SAE_STATION_NM_FIELDS,
	stationSecurityFields,
} from "../modules/wifi/wifi-station-security.ts";
import { createContext } from "../rpc/context.ts";
import { wifiConnectNewProcedure } from "../rpc/procedures/wifi.procedure.ts";
import type { AppWebSocket } from "../rpc/types.ts";
import {
	STATION_BSSID,
	stationBus,
	stationScanRow,
} from "./helpers/wifi-station-bus.ts";

const ADAPTER: MacAddress = "aa:bb:cc:dd:ee:77";
const IFNAME = "wlan0";
const SSID = "CeraLive-WPA3";
const PASSWORD = "correct horse battery";
const NEW_UUID = "6f0c2f4a-9d2e-4b0f-9a11-0b6a1c9d5e33";

/** nmcli's own confirmation lines, verbatim in shape. */
const ACTIVATED =
	"Connection successfully activated (D-Bus active path: /org/freedesktop/NetworkManager/ActiveConnection/9)\n";
let bus: ReturnType<typeof stationBus>;

function makeInterface(): WifiInterface {
	return {
		id: 0,
		ifname: IFNAME,
		conn: null,
		hw: "Test Adapter",
		available: new Map(),
		saved: {},
		savedAll: {},
	};
}

let calls: string[][] = [];
let replies: NmcliRun[] = [];
/** What the selected radio hears when a join resolves its access point. */
let heard: string[] = [];
let restoreTransportMocks = () => {};

/** Drive the real `handleWifi` join path and return every nmcli argv it issued. */
async function join(
	security: string | undefined,
	ssid = SSID,
): Promise<string[][]> {
	const frames: string[] = [];
	const conn: MessageSocket = { send: (frame) => frames.push(frame) };
	await handleWifi(conn, {
		new: {
			device: 0,
			ssid,
			password: PASSWORD,
			...(security !== undefined ? { security } : {}),
		},
	});
	// Await the terminal frame so no post-activation read outlives its mocks.
	await waitFor(() => frames.length > 0);
	return calls;
}

beforeEach(() => {
	bus = stationBus(NEW_UUID, SSID);
	calls = [];
	replies = [];
	const binding = spyOn(
		networkManager,
		"nmConnSetWifiMacAddress",
	).mockResolvedValue(true);
	const profiles = spyOn(networkManager, "nmConnsGet").mockResolvedValue([""]);
	const usable = spyOn(
		networkManager,
		"nmAvailableConnections",
	).mockResolvedValue(new Set(["retained-uuid"]));
	heard = [stationScanRow(SSID, "WPA2")];
	const scan = spyOn(networkManager, "nmScanResults").mockImplementation(
		async (fields) => (fields.startsWith("BSSID,") ? heard : [""]),
	);
	const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
		throw new Error("Unexpected native command in injected station fixture");
	});
	restoreTransportMocks = () => {
		try {
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			binding.mockRestore();
			profiles.mockRestore();
			usable.mockRestore();
			scan.mockRestore();
			spawn.mockRestore();
		}
	};
	addWifiInterface(ADAPTER, makeInterface());
	getWifiIdToMacAddress()[0] = ADAPTER;
	setWifiJoinNmcliRunner(async (args) => {
		calls.push(args);
		// No-UUID replies exercise the existing ambiguous terminal path.
		return replies.shift() ?? { stdout: "", stderr: "", exitCode: 0 };
	});
});

afterEach(() => {
	bus.restore();
	setWifiJoinNmcliRunner(null);
	restoreTransportMocks();
	delete getWifiIdToMacAddress()[0];
	removeWifiInterface(ADAPTER);
	// `bun test` is ONE process: a leaked adapter joins every later file's
	// `status` snapshot (see the notepad's leaked-module-state note).
	expect(getWifiInterfacesByMacAddress()[ADAPTER]).toBeUndefined();
});

test.each(["WPA2", "WPA3", "WEP", "WPA2 WPA3"])(
	"%s never puts station credentials in process arguments",
	async (security) => {
		heard = [stationScanRow(SSID, security)];
		const issued = await join(security);
		expect(issued.flat()).not.toContain(PASSWORD);
		expect(issued.flat()).not.toContain(SSID);
		expect(bus.writes).toHaveLength(1);
		expect(
			bus.writes[0]?.[
				`802-11-wireless-security.${security === "WEP" ? "wep-key0" : "psk"}`
			],
		).toBe(PASSWORD);
		expect(bus.writes[0]?.["802-11-wireless.ssid"]).toEqual(
			new TextEncoder().encode(SSID),
		);
		expect(bus.closed).toBe(1);
	},
);

test.each(["success", "refused", "interrupt"])(
	"station profile %s delivers exact credentials without staging a password file",
	async (outcome) => {
		const previous = process.env.TMPDIR;
		const directory = await mkdtemp(pathJoin(tmpdir(), "station-handoff-"));
		const password = " private\\key\t; café ";
		const ssid = "café:65;66;";
		const during: string[][] = [];
		heard = [stationScanRow(ssid, "WPA2")];
		const logs = (["warn", "error", "info", "debug"] as const).map((level) =>
			spyOn(logger, level).mockImplementation(() => logger),
		);
		try {
			process.env.TMPDIR = directory;
			bus.written = async () => {
				during.push(await readdir(directory));
			};
			if (outcome === "interrupt") bus.failure = "interrupt";
			replies = [
				outcome === "refused"
					? { stdout: "", stderr: "Activation failed", exitCode: 4 }
					: { stdout: ACTIVATED, stderr: "", exitCode: 0 },
			];
			const terminal = Promise.withResolvers<string>();
			await handleWifi(
				{ send: (frame) => terminal.resolve(frame) },
				{ new: { device: 0, ssid, password, security: "WPA2" } },
			);
			const answer = JSON.parse(await terminal.promise).wifi.new;
			expect(answer).toEqual(
				outcome === "success"
					? { device: 0, success: true }
					: { device: 0, error: "generic" },
			);
			expect(bus.writes[0]?.["802-11-wireless.ssid"]).toEqual(
				new TextEncoder().encode(ssid),
			);
			expect(bus.writes[0]?.["802-11-wireless-security.psk"]).toBe(password);
			expect(bus.closed).toBe(1);
			expect(calls.flat()).not.toContain(password);
			expect(calls.flat()).not.toContain(ssid);
			expect(during).toEqual([[]]);
			expect(await readdir(directory)).toEqual([]);
			const logged = JSON.stringify(logs.map((level) => level.mock.calls));
			expect(logged).not.toContain(JSON.stringify(password).slice(1, -1));
			expect(logged).not.toContain(ssid);
		} finally {
			for (const level of logs) level.mockRestore();
			if (previous === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previous;
			await rm(directory, { recursive: true, force: true });
		}
	},
);

describe("the shared SAE rule", () => {
	test.each([
		["", "open"],
		["WPA2", "psk"],
		["WPA1 WPA2", "psk"],
		["WPA2-Personal", "psk"],
		["WPA2 802.1X", "enterprise"],
		["WPA3", "sae-only"],
		["SAE", "sae-only"],
		["WPA3-Personal", "sae-only"],
		["WPA2 WPA3", "sae-transition"],
		["WPA1 WPA2 WPA3", "sae-transition"],
		["WPA3-Enterprise", "other"],
		["WPA3 802.1X", "enterprise"],
		["OWE", "other"],
	] as const)("classifies %p as %p", (security, expected) => {
		expect(classifyWifiStationSecurity(security)).toBe(expected);
	});

	test("only a SAE-ONLY network pins key-mgmt", () => {
		expect(requiresSaeKeyMgmt("WPA3")).toBe(true);
		// A transition AP accepts a plain WPA2 association — pinning `sae` there
		// would refuse the leg a SAE-incapable adapter actually uses.
		expect(requiresSaeKeyMgmt("WPA2 WPA3")).toBe(false);
		expect(requiresSaeKeyMgmt("WPA2")).toBe(false);
		expect(requiresSaeKeyMgmt(undefined)).toBe(false);
	});

	test("the nmcli field set carries key-mgmt AND pmf, together", () => {
		// SAE mandates protected management frames; a `sae` profile left on
		// `pmf: disable` is refused by NetworkManager at activation.
		expect(stationSecurityFields("WPA3")).toEqual({
			"802-11-wireless-security.key-mgmt": "sae",
			"802-11-wireless-security.pmf": "required",
		});
		expect(stationSecurityFields("WPA2")).toEqual({});
		expect(stationSecurityFields("WPA2 WPA3")).toEqual({});
	});

	test("a join refusal needs POSITIVE disproof — `unknown` fails open", () => {
		expect(wifiJoinRefusal("WPA3", "unsupported")).toBe("sae-unsupported");
		// The shipped fleet's answer under NM 1.42.4.
		expect(wifiJoinRefusal("WPA3", "unknown")).toBeUndefined();
		expect(wifiJoinRefusal("WPA3", "supported")).toBeUndefined();
		expect(wifiJoinRefusal("WPA3", undefined)).toBeUndefined();
		// A transition network has a WPA2 leg, so it is never withheld.
		expect(wifiJoinRefusal("WPA2 WPA3", "unsupported")).toBeUndefined();
		expect(wifiJoinRefusal("WPA2", "unsupported")).toBeUndefined();
	});
});

describe("a SAE-only network is BUILT with key-mgmt sae", () => {
	test("the profile field set includes sae, with pmf beside it", async () => {
		replies = [{ stdout: ACTIVATED, stderr: "", exitCode: 0 }];

		const issued = await join("WPA3");

		expect(issued).toHaveLength(1);
		const fields = bus.writes[0];
		if (!fields) throw new Error("Missing station profile");
		expect(fields["802-11-wireless-security.key-mgmt"]).toBe("sae");
		expect(fields["802-11-wireless-security.pmf"]).toBe(3);
		expect(fields["802-11-wireless-security.psk"]).toBe(PASSWORD);
		expect(fields["connection.type"]).toBe("802-11-wireless");
		expect(fields["connection.interface-name"]).toBe(IFNAME);
		expect(fields["802-11-wireless.ssid"]).toEqual(
			new TextEncoder().encode(SSID),
		);
		expect(fields["connection.uuid"]).toBe(NEW_UUID);

		// …and it is the profile just built that gets activated.
		expect(issued[0]).toEqual(["-w", "15", "conn", "up", NEW_UUID]);
	});

	test("the join plan carries no credential", () => {
		const plan = planWifiStationJoin({
			ifname: IFNAME,
			password: PASSWORD,
			security: "WPA3",
		});
		expect(plan).toEqual({ mode: "sae", ifname: IFNAME });
	});

	test("a passwordless SAE request is refused before any join command", () => {
		const plan = planWifiStationJoin({
			ifname: IFNAME,
			security: "WPA3",
		});
		expect(plan.mode).toBe("refused");
	});

	test("a failed activation reports the typed auth refusal, not a generic one", async () => {
		replies = [
			{
				stdout: "",
				stderr: "Error: Secrets were required, but not provided.",
				exitCode: 4,
			},
		];
		const sent: { wifi?: { new?: { error?: string } } }[] = [];

		await handleWifi(
			{ send: (message: string) => sent.push(JSON.parse(message)) },
			{ new: { device: 0, ssid: SSID, password: PASSWORD, security: "WPA3" } },
		);
		// Wait for the asynchronous attempt's terminal frame.
		await waitFor(() => sent.length > 0);

		expect(sent.at(-1)?.wifi?.new?.error).toBe("auth");
	});
});

test.each([
	["SAE", false],
	["SAE", true],
	["ambiguous", false],
] as const)(
	"%s join reconciles retained profiles after replying (existing=%p)",
	async (mode, existing) => {
		const oldUuid = "existing-profile";
		const adapter = getWifiInterfacesByMacAddress()[ADAPTER];
		if (!adapter) throw new Error("Missing test adapter");
		if (existing) {
			adapter.saved[SSID] = oldUuid;
			adapter.savedAll[SSID] = [oldUuid];
		}
		const listing = Promise.withResolvers<string[] | undefined>();
		const profiles = spyOn(networkManager, "nmConnsGet").mockReturnValue(
			listing.promise,
		);
		const fields = spyOn(networkManager, "nmConnGetFields").mockResolvedValue([
			"infrastructure",
			SSID,
			ADAPTER,
		]);
		const broadcast = spyOn(websocket, "broadcastMsg").mockImplementation(
			() => {},
		);
		replies =
			mode === "SAE"
				? [
						{
							stdout: "",
							stderr: "Secrets were required, but not provided",
							exitCode: 4,
						},
					]
				: [{ stdout: "Unconfirmed", stderr: "", exitCode: 0 }];
		try {
			const frames: string[] = [];
			await handleWifi(
				{ send: (frame) => frames.push(frame) },
				{
					new: {
						device: 0,
						ssid: SSID,
						password: PASSWORD,
						security: mode === "SAE" ? "WPA3" : "WPA2",
					},
				},
			);
			await waitFor(() => frames.length > 0);
			expect(JSON.parse(frames[0] ?? "null").wifi.new).toEqual({
				error: mode === "SAE" ? "auth" : "ambiguous",
				device: 0,
			});
			expect(broadcast).not.toHaveBeenCalled();
			listing.resolve([
				...(existing ? [`${oldUuid}:802-11-wireless`] : []),
				`${NEW_UUID}:802-11-wireless`,
			]);
			await waitFor(() => broadcast.mock.calls.length > 0);
			expect(adapter.saved[SSID]).toBe(NEW_UUID);
			expect(wifiSiblingConnections(NEW_UUID)).toEqual(
				existing ? [NEW_UUID, oldUuid] : [NEW_UUID],
			);
			expect(broadcast.mock.calls[0]?.[0]).toBe("status");
			expect(broadcast.mock.calls[0]?.[1]).toMatchObject({
				wifi: { 0: { saved: { [SSID]: NEW_UUID } } },
			});
		} finally {
			listing.resolve(undefined);
			profiles.mockRestore();
			fields.mockRestore();
			broadcast.mockRestore();
		}
	},
);

test("a successful join skips malformed scan rows without logging their SSID", async () => {
	const malformed = `*:00\\:11\\:22\\:33\\:44\\:55:${SSID}:Infra:bad:100:90:****:WPA2`;
	spyOn(networkManager, "nmScanResults").mockResolvedValue([malformed]);
	replies = [
		{
			stdout: ACTIVATED,
			stderr: "",
			exitCode: 0,
		},
	];
	const warn = spyOn(logger, "warn").mockImplementation(() => logger);
	try {
		await join("WPA3");
		expect(
			warn.mock.calls.some(([line]) =>
				String(line).includes("unparseable nmcli scan row"),
			),
		).toBe(true);
		expect(JSON.stringify(warn.mock.calls)).not.toContain(SSID);
		expect(JSON.stringify(warn.mock.calls)).not.toContain(PASSWORD);
	} finally {
		warn.mockRestore();
	}
});

test.each([
	["WPA2", "ambiguous"],
	["WPA3", "generic"],
] as const)(
	"an unrecognized %s success logs no subprocess transcript",
	async (security, error) => {
		const stdout = `Unrecognized success with password ${PASSWORD}`;
		const otherPsk = "another-synthetic-psk";
		const stderr = `Synthetic diagnostic containing ${otherPsk}`;
		replies = [{ stdout, stderr, exitCode: 0 }];
		if (security === "WPA3") bus.failure = stdout;
		const warning = spyOn(logger, "warn").mockImplementation(() => logger);
		try {
			const frames: string[] = [];
			void handleWifi(
				{ send: (frame) => frames.push(frame) },
				{ new: { device: 0, ssid: SSID, password: PASSWORD, security } },
			);
			await waitFor(() => frames.length > 0);
			expect(JSON.parse(frames[0] ?? "null").wifi.new).toEqual({
				error,
				device: 0,
			});
			const log = JSON.stringify(warning.mock.calls);
			expect(warning).toHaveBeenCalled();
			expect(
				[PASSWORD, otherPsk, stdout, stderr].map((value) =>
					log.includes(value),
				),
			).toEqual([false, false, false, false]);
		} finally {
			warning.mockRestore();
		}
	},
);

test("a rejected retained-profile refresh cannot change or delay the refusal", async () => {
	const listing = Promise.withResolvers<string[] | undefined>();
	const profiles = spyOn(networkManager, "nmConnsGet").mockReturnValue(
		listing.promise,
	);
	const broadcast = spyOn(websocket, "broadcastMsg").mockImplementation(
		() => {},
	);
	replies = [{ stdout: "", stderr: "Activation failed", exitCode: 4 }];
	const adapter = getWifiInterfacesByMacAddress()[ADAPTER];
	if (!adapter) throw new Error("Missing test adapter");
	adapter.saved[SSID] = "existing-profile";
	adapter.savedAll[SSID] = ["existing-profile"];
	const frames: string[] = [];
	try {
		await handleWifi(
			{ send: (frame) => frames.push(frame) },
			{
				new: { device: 0, ssid: SSID, password: PASSWORD, security: "WPA3" },
			},
		);
		await waitFor(() => frames.length > 0);
		expect(JSON.parse(frames[0] ?? "null").wifi.new).toEqual({
			error: "generic",
			device: 0,
		});
		listing.reject(new Error("Profile transport unavailable"));
		await waitFor(() => profiles.mock.calls.length === 3);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(broadcast).not.toHaveBeenCalled();
		expect(frames).toHaveLength(1);
		expect(adapter.saved[SSID]).toBe("existing-profile");
		expect(adapter.savedAll[SSID]).toEqual(["existing-profile"]);
	} finally {
		listing.resolve(undefined);
		profiles.mockRestore();
		broadcast.mockRestore();
	}
});

test.each(["missing", "throws"] as const)(
	"a %s detail read preserves the complete cached snapshot",
	async (failure) => {
		const adapter = getWifiInterfacesByMacAddress()[ADAPTER];
		if (!adapter) throw new Error("Missing test adapter");
		adapter.saved[SSID] = "cached";
		adapter.savedAll[SSID] = ["cached", "cached-sibling"];
		const profiles = spyOn(networkManager, "nmConnsGet").mockResolvedValue([
			`${NEW_UUID}:802-11-wireless`,
			"unreadable:802-11-wireless",
		]);
		const fields = spyOn(networkManager, "nmConnGetFields").mockImplementation(
			async (uuid) => {
				if (uuid === NEW_UUID)
					return ["infrastructure", SSID, ADAPTER] as never;
				if (failure === "throws") throw new Error("Unavailable detail read");
				return undefined;
			},
		);
		try {
			const publications: string[] = [];
			await wifiUpdateSavedConns(undefined, () => {
				publications.push("incomplete");
			});
			expect(publications).toEqual([]);
			expect(adapter.saved).toEqual({ [SSID]: "cached" });
			expect(adapter.savedAll).toEqual({
				[SSID]: ["cached", "cached-sibling"],
			});
		} finally {
			profiles.mockRestore();
			fields.mockRestore();
		}
	},
);

test.each(["listing", "details"] as const)(
	"a stale %s refresh cannot replace a newer complete snapshot",
	async (delayed) => {
		const oldListing = Promise.withResolvers<string[] | undefined>();
		const oldDetails = Promise.withResolvers<undefined>();
		const profiles = spyOn(networkManager, "nmConnsGet")
			.mockImplementationOnce(async () =>
				delayed === "listing" ? oldListing.promise : ["older:802-11-wireless"],
			)
			.mockResolvedValue([
				"older:802-11-wireless",
				`${NEW_UUID}:802-11-wireless`,
			]);
		let firstDetail = true;
		const fields = spyOn(networkManager, "nmConnGetFields").mockImplementation(
			async () => {
				if (delayed === "details" && firstDetail) {
					firstDetail = false;
					await oldDetails.promise;
				}
				return ["infrastructure", SSID, ADAPTER] as never;
			},
		);
		try {
			const publications: string[] = [];
			const older = wifiUpdateSavedConns(undefined, () => {
				publications.push("older");
			});
			if (delayed === "details")
				await waitFor(() => fields.mock.calls.length > 0);
			await wifiUpdateSavedConns(undefined, () => {
				publications.push("newer");
			});
			oldListing.resolve(["older:802-11-wireless"]);
			oldDetails.resolve(undefined);
			await older;
			expect(publications).toEqual(["newer"]);
			const adapter = getWifiInterfacesByMacAddress()[ADAPTER];
			expect(adapter?.saved[SSID]).toBe(NEW_UUID);
			expect(adapter?.savedAll[SSID]).toEqual(["older", NEW_UUID]);
		} finally {
			oldListing.resolve([]);
			oldDetails.resolve(undefined);
			profiles.mockRestore();
			fields.mockRestore();
		}
	},
);

test.each([
	[
		"NM-auto generic failure",
		"WPA2",
		[{ stdout: "", stderr: "Activation failed", exitCode: 1 }],
		"generic",
	],
	[
		"NM-auto auth failure",
		"WPA2",
		[
			{
				stdout: "Secrets were required, but not provided",
				stderr: "",
				exitCode: 4,
			},
		],
		"auth",
	],
	[
		"SAE add failure",
		"WPA3",
		[{ stdout: "", stderr: "Add failed", exitCode: 1 }],
		"generic",
	],
	[
		"SAE unconfirmed add",
		"WPA3",
		[{ stdout: "Unconfirmed", stderr: "", exitCode: 0 }],
		"generic",
	],
] satisfies [string, string, NmcliRun[], string][])(
	"%s retains its existing refusal",
	async (_name, security, scripted, error) => {
		replies = scripted;
		if (security === "WPA3")
			bus.failure = scripted[0]?.exitCode ? "interrupt" : "unconfirmed";
		const sent: { wifi?: { new?: { error?: string; device?: number } } }[] = [];
		await handleWifi(
			{ send: (message) => sent.push(JSON.parse(message)) },
			{ new: { device: 0, ssid: SSID, password: PASSWORD, security } },
		);
		await waitFor(() => sent.length > 0);
		expect(sent.at(-1)?.wifi?.new).toEqual({ error, device: 0 });
		if (security === "WPA3") {
			expect(calls).toEqual([]);
			expect(bus.closed).toBe(1);
		}
	},
);

describe("non-SAE requests never pin SAE", () => {
	test.each([
		["a WPA2 network", "WPA2"],
		["a WPA2/WPA3 transition network", "WPA2 WPA3"],
		["an enterprise network", "WPA2 802.1X"],
		["an open network", ""],
		["a client that states no security at all", undefined],
	])(
		"%s keeps credentials out of activation and never pins `sae`",
		async (_, sec) => {
			heard = [stationScanRow(SSID, sec ?? "WPA2")];
			const issued = await join(sec as string | undefined);
			if (sec === "") {
				// A password for an open network is refused, not dropped.
				expect(issued).toEqual([]);
				expect(bus.writes).toEqual([]);
				return;
			}
			if (sec === "WPA2 802.1X") {
				expect(issued).toEqual([
					[
						"-w",
						"15",
						"device",
						"wifi",
						"connect",
						STATION_BSSID,
						"ifname",
						IFNAME,
					],
				]);
				expect(bus.writes).toEqual([]);
				return;
			}
			expect(bus.writes[0]?.["802-11-wireless-security.key-mgmt"]).toBe(
				"wpa-psk",
			);
			expect(issued).toHaveLength(1);
			expect(issued[0]).toEqual([
				"-w",
				"15",
				"conn",
				"up",
				NEW_UUID,
				"ifname",
				IFNAME,
			]);
			expect(JSON.stringify(issued)).not.toContain("sae");
			expect(JSON.stringify(issued)).not.toContain("connection");
		},
	);

	test("a WPA2 join still reports success off nmcli's own activation line", async () => {
		replies = [{ stdout: ACTIVATED, stderr: "", exitCode: 0 }];
		const sent: { wifi?: { new?: { success?: boolean } } }[] = [];

		await handleWifi(
			{ send: (message: string) => sent.push(JSON.parse(message)) },
			{ new: { device: 0, ssid: SSID, password: PASSWORD, security: "WPA2" } },
		);
		await waitFor(() => sent.length > 0);

		expect(sent.at(-1)?.wifi?.new?.success).toBe(true);
	});
});

describe("a password join follows the access point, as nmcli did", () => {
	test("a name the router encodes as Latin-1 keeps its own bytes", async () => {
		const bytes = Buffer.from("Café", "latin1");
		heard = [stationScanRow("Café", "WPA2", { bytes })];
		await join("WPA2", "Café");
		expect(bus.writes[0]?.["802-11-wireless.ssid"]).toEqual(bytes);
	});

	test("the security on the air wins over a stale request", async () => {
		heard = [stationScanRow(SSID, "WPA3", { rsn: "pair_ccmp sae" })];
		await join("WPA2");
		expect(bus.writes[0]?.["802-11-wireless-security.key-mgmt"]).toBe("sae");
	});

	test("a network offering both a password and 802.1X uses the password", async () => {
		heard = [
			stationScanRow(SSID, "WPA2 802.1X", { rsn: "pair_ccmp psk 802.1X" }),
		];
		await join("WPA2 802.1X");
		expect(bus.writes[0]).toMatchObject({
			"802-11-wireless-security.key-mgmt": "wpa-psk",
			"802-11-wireless-security.psk": PASSWORD,
		});
	});

	const TWIN_BSSID = "AA:BC:DE:F0:12:4E";
	const open = stationScanRow(SSID, "");
	const mixed = { bssid: TWIN_BSSID, rsn: "pair_ccmp psk 802.1X" };

	test.each([
		["WPA2", open, stationScanRow(SSID, "WPA2", { bssid: TWIN_BSSID }), "psk"],
		[
			undefined,
			open,
			stationScanRow(SSID, "WPA2", { bssid: TWIN_BSSID }),
			"psk",
		],
		[
			"WEP",
			stationScanRow(SSID, "WPA2"),
			stationScanRow(SSID, "WEP", { bssid: TWIN_BSSID }),
			"wep-key0",
		],
		[
			"WPA2 802.1X",
			stationScanRow(SSID, "WPA2 802.1X", { rsn: "pair_ccmp 802.1X" }),
			stationScanRow(SSID, "WPA2 802.1X", mixed),
			"psk",
		],
	] as const)(
		"a %s request skips a stronger same-name access point it was not meant for",
		async (security, stronger, meant, secret) => {
			heard = [stronger, meant];
			const issued = await join(security);
			expect(bus.writes).toHaveLength(1);
			expect(bus.writes[0]?.[`802-11-wireless-security.${secret}`]).toBe(
				PASSWORD,
			);
			expect(issued.map((args) => args[2])).toEqual(["conn"]);
		},
	);

	test.each([
		["alone", [open]],
		[
			"beside a secured twin",
			[stationScanRow(SSID, "WPA2"), stationScanRow(SSID, "")],
		],
	])("a password for an open network %s joins nothing", async (_, rows) => {
		heard = rows;
		expect(await join("")).toEqual([]);
		expect(bus.writes).toEqual([]);
	});

	test.each([
		["WPA2", []],
		[undefined, [STATION_BSSID]],
		["OWE", [STATION_BSSID]],
	])(
		"a %s request reaches a passwordless OWE network by its own label or none",
		async (security, joined) => {
			heard = [stationScanRow(SSID, "OWE", { rsn: "pair_ccmp owe" })];
			const issued = await join(security);
			expect(issued.map((args) => args[5])).toEqual(joined);
			expect(bus.writes).toEqual([]);
		},
	);

	test.each([
		["NETGEAR", "WPA2", STATION_BSSID],
		["linksys", "WEP", STATION_BSSID],
		["NETGEAR-Home", "WPA2", undefined],
		["netgear", "WPA2", undefined],
		// The WPA3 path never went through `device wifi connect`.
		["NETGEAR", "WPA3", undefined],
	])(
		"a new %s %s profile is tied to %s, as nmcli tied it",
		async (ssid, security, bssid) => {
			heard = [stationScanRow(ssid, security)];
			await join(security, ssid);
			expect(bus.writes).toHaveLength(1);
			expect(bus.writes[0]?.["802-11-wireless.bssid"]).toEqual(
				bssid && Buffer.from(bssid.replaceAll(":", ""), "hex"),
			);
		},
	);

	test("a saved network named constructor reaches the saved list", async () => {
		const names = new Map([
			["first", "constructor"],
			["second", SSID],
		]);
		const listing = spyOn(networkManager, "nmConnsGet").mockResolvedValue(
			[...names.keys()].map((uuid) => `${uuid}:802-11-wireless`),
		);
		const fields = spyOn(networkManager, "nmConnGetFields").mockImplementation(
			async (uuid) =>
				["infrastructure", names.get(uuid) ?? "", ADAPTER, "wpa-psk"] as never,
		);
		try {
			await wifiUpdateSavedConns();
			const adapter = getWifiInterfacesByMacAddress()[ADAPTER];
			expect(Object.entries(adapter?.saved ?? {})).toEqual([
				["constructor", "first"],
				[SSID, "second"],
			]);
			expect(Object.entries(adapter?.savedAll ?? {})).toEqual([
				["constructor", ["first"]],
				[SSID, ["second"]],
			]);
		} finally {
			listing.mockRestore();
			fields.mockRestore();
		}
	});

	test.each(["constructor", "toString", "__proto__"])(
		"a first join to a network named %s adds its profile",
		async (ssid) => {
			for (const security of ["WPA2", "WPA3"]) {
				heard = [stationScanRow(ssid, security)];
				await join(security, ssid);
			}
			expect(bus.writes.map((fields) => fields["connection.id"])).toEqual([
				ssid,
				ssid,
			]);
		},
	);

	test.each(["WPA2", "WEP", undefined])(
		"a %s request never falls back to an open access point",
		async (security) => {
			heard = [open];
			expect(await join(security)).toEqual([]);
			expect(bus.writes).toEqual([]);
		},
	);

	test.each([
		["WPA2", "open"],
		["WPA2 WPA3", "open"],
		["WEP", undefined],
	])("a new %s profile carries nmcli's auth-alg %s", async (security, alg) => {
		heard = [stationScanRow(SSID, security)];
		await join(security);
		expect(bus.writes[0]?.["802-11-wireless-security.auth-alg"]).toBe(alg);
	});

	test("a network out of range fails before any profile is saved", async () => {
		heard = [stationScanRow("Another-Network", "WPA2")];
		const frames: string[] = [];
		await handleWifi(
			{ send: (frame) => frames.push(frame) },
			{ new: { device: 0, ssid: SSID, password: PASSWORD, security: "WPA2" } },
		);
		await waitFor(() => frames.length > 0);
		expect(JSON.parse(frames[0] ?? "null").wifi.new).toEqual({
			error: "generic",
			device: 0,
		});
		expect(calls).toEqual([]);
		expect(bus.writes).toEqual([]);
	});
});

describe("connectNew over RPC keeps passwords and open networks apart", () => {
	const OPEN = "AA:BC:DE:F0:12:5D";
	type Row = Parameters<typeof stationScanRow>[2] & { security: string };
	const openRow: Row = { security: "", bssid: OPEN };
	const wpa2Row: Row = { security: "WPA2", rsn: "pair_ccmp psk" };
	const oweRow: Row = { security: "OWE", rsn: "pair_ccmp owe" };
	// nmcli prints the same "owe" flag for the half that takes no encryption.
	const oweOpenHalf: Row = { security: "OWE-TM", bssid: OPEN, rsn: "owe" };

	/** Answer both scans a join can make from one list of access points. */
	function hear(rows: readonly Row[]) {
		spyOn(networkManager, "nmScanResults").mockImplementation(
			async (fields) => {
				if (!fields.startsWith("BSSID,")) return [""];
				return rows.map(({ security, ...row }) => {
					const cells = stationScanRow(SSID, security, row);
					if (!fields.includes(",MODE,")) return cells;
					const hex = Buffer.from(SSID).toString("hex").toUpperCase();
					return cells.replace(`:${hex}:`, ":Infra:");
				});
			},
		);
	}

	async function connectNew(input: {
		password: string;
		security?: string;
		bssid?: string;
	}) {
		const terminal = Promise.withResolvers<unknown>();
		const ws = {
			data: { isAuthenticated: true, lastActive: Date.now() },
			send: (frame: string) => {
				const answer = JSON.parse(frame).wifi?.new;
				if (answer) terminal.resolve(answer);
			},
		} as unknown as AppWebSocket;
		const reply = await call(
			wifiConnectNewProcedure,
			{ device: "0", ssid: SSID, ...input },
			{ context: createContext(ws) },
		);
		expect(reply).toEqual({ success: true });
		return terminal.promise;
	}

	test.each([
		["a lone open network", [openRow]],
		["an open network beside a WPA2 twin", [openRow, wpa2Row]],
	])(
		"%s refuses a request that calls it open and sends a password",
		async (_, rows) => {
			hear(rows);
			for (const bssid of [undefined, OPEN])
				await expect(
					connectNew({
						password: PASSWORD,
						security: "",
						...(bssid ? { bssid } : {}),
					}),
				).rejects.toThrow("Input validation failed");
			expect(calls).toEqual([]);
			expect(bus.writes).toEqual([]);
		},
	);

	test.each(["WPA2", "WEP", undefined])(
		"a %s password never lands on a lone open network",
		async (security) => {
			hear([openRow]);
			expect(
				await connectNew({
					password: PASSWORD,
					...(security ? { security } : {}),
				}),
			).toEqual({ error: "generic", device: 0 });
			expect(calls).toEqual([]);
			expect(bus.writes).toEqual([]);
		},
	);

	test.each([
		["a lone OWE network", [oweRow], true],
		["an OWE network beside a stronger open one", [openRow, oweRow], true],
		["only the open half of an OWE network", [oweOpenHalf], false],
	] as const)(
		"an older client's password without a label meets %s",
		async (_, rows, joins) => {
			hear(rows);
			replies = [
				{
					stdout: `Device '${IFNAME}' successfully activated with '${NEW_UUID}'.\n`,
					stderr: "",
					exitCode: 0,
				},
			];
			expect(await connectNew({ password: PASSWORD })).toEqual(
				joins ? { success: true, device: 0 } : { error: "generic", device: 0 },
			);
			expect(calls.map((args) => args[5])).toEqual(
				joins ? [STATION_BSSID] : [],
			);
			expect(calls.flat()).not.toContain(PASSWORD);
			expect(bus.writes).toEqual([]);
		},
	);

	test("a WPA2 password goes to the WPA2 twin of a stronger open network", async () => {
		hear([openRow, wpa2Row]);
		replies = [{ stdout: ACTIVATED, stderr: "", exitCode: 0 }];
		expect(await connectNew({ password: PASSWORD, security: "WPA2" })).toEqual({
			success: true,
			device: 0,
		});
		expect(bus.writes).toHaveLength(1);
		expect(bus.writes[0]?.["802-11-wireless-security.psk"]).toBe(PASSWORD);
		expect(calls).toEqual([
			["-w", "15", "conn", "up", NEW_UUID, "ifname", IFNAME],
		]);
	});

	test("a blank-password join still reaches the open network it verified", async () => {
		hear([wpa2Row, openRow]);
		replies = [{ stdout: ACTIVATED, stderr: "", exitCode: 0 }];
		expect(
			await connectNew({ password: "", security: "", bssid: OPEN }),
		).toEqual({ success: true, device: 0 });
		expect(bus.writes).toHaveLength(1);
		expect(
			bus.writes[0]?.["802-11-wireless-security.key-mgmt"],
		).toBeUndefined();
		expect(calls[0]?.slice(-2)).toEqual(["ap", OPEN.toLowerCase()]);
	});
});

test("adapter id 0 is a real adapter, not an absent one", async () => {
	// `wifiIfId` starts at 0, so a truthiness guard on `device` drops the FIRST
	// adapter of every single-radio board — and the procedure's mock branch
	// fabricates success regardless, which is how it stayed invisible.
	expect(await join("WPA2")).toHaveLength(1);
});

test("the SAE field record is the one both halves share", () => {
	// A second spelling of these two fields is how the AP and station sides
	// drift; `stationSecurityFields` returns a copy of exactly this record.
	expect(stationSecurityFields("WPA3")).toEqual({ ...SAE_STATION_NM_FIELDS });
});

async function waitFor(done: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!done()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for a frame");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

test("an available retained profile updates and activates even with an empty scan", async () => {
	heard = [];
	const security = spyOn(networkManager, "nmConnGetFields").mockResolvedValue([
		"wpa-psk",
	]);
	const iface = getWifiInterfacesByMacAddress()[ADAPTER];
	if (!iface) throw new Error("missing fixture");
	iface.saved[SSID] = "retained-uuid";
	replies = [
		{
			stdout: "Connection successfully activated (D-Bus active path)",
			stderr: "",
			exitCode: 0,
		},
	];
	try {
		const argv = await join("WPA2");
		expect(argv.flat()).not.toContain(PASSWORD);
		expect(bus.writes).toHaveLength(1);
		expect(bus.writes[0]).toMatchObject({
			"connection.uuid": "retained-uuid",
			"connection.autoconnect-priority": 9,
			"802-11-wireless-security.psk": PASSWORD,
		});
		expect(argv).toEqual([
			[
				"-w",
				"15",
				"connection",
				"up",
				"uuid",
				"retained-uuid",
				"ifname",
				"wlan0",
			],
		]);
	} finally {
		security.mockRestore();
	}
});

test("a WPA2 retry never writes or activates an unavailable profile without a scan match", async () => {
	spyOn(networkManager, "nmAvailableConnections").mockResolvedValue(new Set());
	const saved: Readonly<Record<string, string>> = {
		"802-11-wireless-security.key-mgmt": "wpa-psk",
		"802-11-wireless.mac-address": "02:11:22:33:44:55",
		"match.path": "*",
	};
	const fields = spyOn(networkManager, "nmConnGetFields").mockImplementation(
		async (_uuid, names) => names.map((name) => saved[name] ?? "") as never,
	);
	const iface = getWifiInterfacesByMacAddress()[ADAPTER];
	if (!iface) throw new Error("missing fixture");
	iface.saved[SSID] = "retained-uuid";
	heard = [];
	const frames: string[] = [];
	try {
		await handleWifi(
			{ send: (frame) => frames.push(frame) },
			{ new: { device: 0, ssid: SSID, password: PASSWORD, security: "WPA2" } },
		);
		await waitFor(() => frames.length > 0);
		expect(JSON.parse(frames[0] ?? "{}").wifi.new).toEqual({
			error: "generic",
			device: 0,
		});
		expect(calls).toEqual([]);
		expect(bus.writes).toEqual([]);
	} finally {
		fields.mockRestore();
	}
});

test("a retry nmcli accepts in other words still names the saved profile", async () => {
	const security = spyOn(networkManager, "nmConnGetFields").mockResolvedValue([
		"wpa-psk",
	]);
	const iface = getWifiInterfacesByMacAddress()[ADAPTER];
	if (!iface) throw new Error("missing fixture");
	iface.saved[SSID] = "retained-uuid";
	replies = [{ stdout: "Unrecognized success", stderr: "", exitCode: 0 }];
	const frames: string[] = [];
	try {
		await handleWifi(
			{ send: (frame) => frames.push(frame) },
			{ new: { device: 0, ssid: SSID, password: PASSWORD, security: "WPA2" } },
		);
		await waitFor(() => frames.length > 0);
		expect(JSON.parse(frames[0] ?? "null").wifi.new).toEqual({
			success: true,
			device: 0,
		});
	} finally {
		security.mockRestore();
	}
});

test("a failed saved secret update never activates or deletes the profile", async () => {
	const security = spyOn(networkManager, "nmConnGetFields").mockResolvedValue([
		"wpa-psk",
	]);
	const iface = getWifiInterfacesByMacAddress()[ADAPTER];
	if (!iface) throw new Error("missing fixture");
	iface.saved[SSID] = "retained-uuid";
	replies = [{ stdout: "", stderr: "transport unavailable", exitCode: 1 }];
	bus.failure = "interrupt";
	try {
		const argv = await join("WPA2");
		expect(argv).toEqual([]);
		expect(bus.writes).toHaveLength(1);
		expect(bus.writes[0]?.["connection.uuid"]).toBe("retained-uuid");
		expect(bus.closed).toBe(1);
	} finally {
		security.mockRestore();
	}
});

test("authentication refusal on stderr resolves the join as an auth error", async () => {
	replies = [
		{
			stdout: "",
			stderr: "Error: Secrets were required, but not provided.",
			exitCode: 4,
		},
	];
	const frames: string[] = [];
	await handleWifi(
		{ send: (frame) => frames.push(frame) },
		{
			new: { device: 0, ssid: SSID, password: PASSWORD, security: "WPA2" },
		},
	);
	await waitFor(() => frames.length > 0);
	expect(JSON.parse(frames[0] ?? "{}").wifi.new.error).toBe("auth");
});
