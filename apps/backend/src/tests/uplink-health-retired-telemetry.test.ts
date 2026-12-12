import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	resetNetdevLifetimesForTest,
	retireNetdev,
} from "../modules/network/netdev-lifetime.ts";
import type { NetworkInterface } from "../modules/network/network-interfaces.ts";
import { UplinkHealthEngine } from "../modules/network/uplink-health/model.ts";
import { UplinkHealthRuntime } from "../modules/network/uplink-health/runtime.ts";
import { setUplinkHealthEngineForTest } from "../modules/network/uplink-health/state.ts";
import type { LinkTelemetryMessage } from "../modules/streaming/link-telemetry.ts";

beforeEach(() => setUplinkHealthEngineForTest(new UplinkHealthEngine()));
afterEach(() => {
	setUplinkHealthEngineForTest(null);
	resetNetdevLifetimesForTest();
});

// Each row: the clock and sender ingestion around one retirement of the name.
// "after" ingests once the name returned; "repeat" re-ingests the same stamp.
const rows = {
	"read before the retirement": {
		readAt: 9_999,
		clock: 10_000,
		after: undefined,
	},
	"read in the retirement's millisecond": {
		readAt: 10_000,
		clock: 10_000,
		after: undefined,
	},
	"read, then the clock stepped back before the retirement": {
		readAt: 10_000,
		clock: 9_000,
		after: undefined,
	},
	"read, then the clock stepped forward before the retirement": {
		readAt: 10_000,
		clock: 50_000,
		after: undefined,
	},
	"read again after the retirement": {
		readAt: 10_000,
		clock: 10_000,
		after: 10_001,
	},
	"read again after a backward step, with an earlier stamp": {
		readAt: 10_000,
		clock: 9_000,
		after: 9_001,
	},
	"read again after the retirement with the same stamp": {
		readAt: 10_000,
		clock: 10_000,
		after: "repeat",
	},
} as const;

async function run(
	iface: string,
	{ readAt, clock, after }: (typeof rows)[keyof typeof rows],
	retire: boolean,
) {
	const entry: NetworkInterface = {
		ip: "192.0.2.42",
		netmask: "255.255.255.0",
		enabled: true,
		error: 0,
		tp: 0,
		txb: 0,
		rxb: 0,
	};
	let now = 10_000;
	let present = true;
	let lastReadMs: number = readAt;
	const probes: string[] = [];
	const runtime = new UplinkHealthRuntime({
		now: () => now,
		interfaces: (): Record<string, NetworkInterface> =>
			present ? { [iface]: entry } : {},
		streaming: () => true,
		telemetry: (): LinkTelemetryMessage => ({
			links: [
				{
					conn_id: "0",
					iface,
					rtt_ms: 13,
					nak_count: 0,
					weight_percent: 100,
					stale: false,
				},
			],
			lastReadMs,
		}),
		resolveTarget: async () => "203.0.113.1",
		probe: async (name) => {
			probes.push(name);
			return "failure";
		},
		publish: () => {},
	});
	try {
		await runtime.tick();
		now = clock;
		if (retire) {
			retireNetdev(iface);
			present = false;
			await runtime.tick();
			expect(runtime.records()).toEqual([]);
			present = true;
		}
		now++;
		if (after === "repeat") lastReadMs = readAt;
		else if (after !== undefined) lastReadMs = after;
		await runtime.tick();
		return probes;
	} finally {
		runtime.dispose();
	}
}

for (const iface of ["eth94", "wlan94"]) {
	for (const [row, input] of Object.entries(rows))
		test(`sender telemetry for ${iface} ${row}: passive only for a later ingestion`, async () => {
			// An ingestion is newer only when it differs from the one current at
			// the retirement; clock values are never compared. A repeated stamp
			// is treated as the old ingestion, so the link is probed (fail safe).
			const later = input.after !== undefined && input.after !== "repeat";
			expect(await run(iface, input, true)).toEqual(later ? [] : [iface]);
		});
	test(`sender telemetry for a stable ${iface} stays passive as on main`, async () => {
		expect(await run(iface, rows["read before the retirement"], false)).toEqual(
			[],
		);
	});
}
