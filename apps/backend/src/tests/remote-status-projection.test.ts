import { afterEach, expect, spyOn, test } from "bun:test";
import { projectRemoteStatus } from "../modules/remote/remote-status.ts";
import {
	PROTOCOL_VERSION,
	StatusSchema,
} from "../modules/remote-control/protocol.ts";
import {
	relayStatusToGateway,
	resetStatusRelay,
	setControlChannel,
} from "../modules/remote-control/status-relay.ts";
import {
	HOTSPOT_PASSWORD,
	OTHER_PASSWORD,
	remoteStatusCases,
} from "./helpers/remote-status-cases.ts";

afterEach(() => {
	resetStatusRelay();
});

for (const row of remoteStatusCases) {
	test(`projection preserves containers, undefined values and order: ${row.name}`, () => {
		const local = {
			first: "status-first",
			wifi: row.local,
			modems: { lte: { config: { password: OTHER_PASSWORD } } },
			last: undefined,
		};
		const expected = {
			...local,
			wifi: row.remote,
		};
		const original = structuredClone(local);

		const remote = projectRemoteStatus(local);

		expect(remote).toStrictEqual(expected);
		expect(JSON.stringify(remote)).toBe(JSON.stringify(expected));
		expect(JSON.stringify(remote)?.includes(HOTSPOT_PASSWORD) ?? false).toBe(
			JSON.stringify(row.local)?.includes(HOTSPOT_PASSWORD) ?? false,
		);
		expect(JSON.stringify(remote)).toContain(OTHER_PASSWORD);
		expect(local).toStrictEqual(original);
	});

	test(`v2 serialized frame preserves credentials and exact shape: ${row.name}`, async () => {
		const frames: unknown[] = [];
		const cid = "00000000-0000-4000-8000-000000000001";
		const uuid = spyOn(crypto, "randomUUID").mockReturnValue(cid);
		const local = {
			first: "status-first",
			wifi: row.local,
			modems: { lte: { config: { password: OTHER_PASSWORD } } },
			last: undefined,
		};
		const original = structuredClone(local);
		setControlChannel({
			isConnected: () => true,
			sendFrame: (frame) => frames.push(frame),
		});
		try {
			await relayStatusToGateway("status", local, 7);
		} finally {
			uuid.mockRestore();
		}

		expect(frames).toHaveLength(1);
		expect(JSON.stringify(frames[0])).toBe(
			JSON.stringify({
				v: PROTOCOL_VERSION,
				kind: "status",
				type: "status",
				cid,
				seq: 7,
				payload: {
					...local,
					wifi: row.remote,
				},
			}),
		);
		expect(JSON.stringify(frames[0]).includes(HOTSPOT_PASSWORD)).toBe(
			JSON.stringify(row.local)?.includes(HOTSPOT_PASSWORD) ?? false,
		);
		expect(StatusSchema.parse(frames[0]).payload).toStrictEqual({
			...local,
			wifi: row.remote,
		});
		expect(local).toStrictEqual(original);
	});
}

test("an undefined status payload stays undefined", () => {
	expect(projectRemoteStatus(undefined)).toBeUndefined();
});

test("radio readings and their USB history stay local on full and partial modem frames", async () => {
	const modems = { "1": { name: "Modem" }, "2": { status: { signal: 70 } } };
	const radio_health = { usb: { events: [{ at: 1000, kind: "reset" }] } };
	const local = {
		modems: {
			"1": { ...modems["1"], radio_health },
			"2": { ...modems["2"], radio_health },
		},
	};
	const original = structuredClone(local);
	const frames: unknown[] = [];
	setControlChannel({
		isConnected: () => true,
		sendFrame: (frame) => frames.push(frame),
	});
	await relayStatusToGateway("status", local, 7);
	expect(StatusSchema.parse(frames[0]).payload).toStrictEqual({ modems });
	expect(projectRemoteStatus(local)).toStrictEqual({ modems });
	expect(local).toStrictEqual(original);
});

test("the local display and summary classes never reach remote status, with or without Wi-Fi", () => {
	const link = { conn_id: "0", link_id: "lnk_a", iface: "wlan0", rtt_ms: 1 };
	const linkTelemetry = {
		links: [
			{ ...link, verified_kind: "wifi" },
			{ ...link, conn_id: "1", summary_kind: "ethernet" },
			{ ...link, conn_id: "2", verified_kind: null },
		],
		lastReadMs: 5,
	};
	const expected = {
		links: [link, { ...link, conn_id: "1" }, { ...link, conn_id: "2" }],
		lastReadMs: 5,
	};
	for (const local of [
		{ linkTelemetry },
		{ linkTelemetry, wifi: remoteStatusCases[0]?.local },
	]) {
		const original = structuredClone(local);
		const remote = projectRemoteStatus(local) as Record<string, unknown>;
		expect(remote.linkTelemetry).toStrictEqual(expected);
		expect(JSON.stringify(remote)).not.toContain("verified_kind");
		expect(JSON.stringify(remote)).not.toContain("summary_kind");
		expect(local).toStrictEqual(original);
	}
	const unlabelled = { linkTelemetry: expected };
	expect(projectRemoteStatus(unlabelled)).toBe(unlabelled);
});

test("Live Wi-Fi join evidence leaves remote telemetry byte-identical", () => {
	const link = { conn_id: "0", link_id: "lnk_a", iface: "wlan0", rtt_ms: 1 };
	const legacy = { links: [link, { ...link, conn_id: "1" }], lastReadMs: 5 };
	const local = {
		linkTelemetry: {
			...legacy,
			wifi_proof_required: true,
			links: [{ ...link, wifi_incarnation: "radio-a" }, legacy.links[1]],
		},
	};
	const original = structuredClone(local);
	expect(JSON.stringify(projectRemoteStatus(local))).toBe(
		JSON.stringify({ linkTelemetry: legacy }),
	);
	expect(local).toStrictEqual(original);
});

test("history alone never reaches the gateway or legacy socket", async () => {
	const local = { is_streaming: true, usb_events: { live: true, rows: [] } };
	const frames: unknown[] = [];
	setControlChannel({
		isConnected: () => true,
		sendFrame: (frame) => frames.push(frame),
	});
	await relayStatusToGateway("status", local, 4);
	expect(frames).toHaveLength(1);
	expect(StatusSchema.parse(frames[0]).payload).toStrictEqual({
		is_streaming: true,
	});
	expect(projectRemoteStatus(local)).toStrictEqual({ is_streaming: true });
	expect(local.usb_events.live).toBe(true);
});

test("the USB tree never reaches either remote path", async () => {
	const local = {
		usb_events: { live: false, rows: [] },
		usb_devices: {
			status: "ok",
			board: null,
			nodes: [{ controller: "fc000000.usb", product: "Modem", portPath: "1" }],
		},
		is_streaming: true,
	};
	const original = structuredClone(local);
	const frames: unknown[] = [];
	setControlChannel({
		isConnected: () => true,
		sendFrame: (frame) => frames.push(frame),
	});
	await relayStatusToGateway("status", local, 4);
	expect(frames).toHaveLength(1);
	const socket = JSON.stringify(projectRemoteStatus(local));
	for (const serialized of [JSON.stringify(frames[0]), socket]) {
		expect(serialized).not.toContain("usb_devices");
		expect(serialized).not.toContain("usb_events");
		expect(serialized).not.toContain("fc000000");
		expect(serialized).not.toContain("Modem");
		expect(serialized).toContain("is_streaming");
	}
	expect(local).toStrictEqual(original);
	const plain = { is_streaming: false };
	expect(projectRemoteStatus(plain)).toBe(plain);
});
