/**
 * Regression lock: the `netif` ingestion merge must carry the measured rate
 * fields (`tx_bps` / `rx_bps`) through to the store.
 *
 * The merge in `subscriptions.svelte.ts` rebuilds each interface entry from an
 * EXPLICIT field allowlist rather than spreading the incoming entry, so a field
 * added to `netifEntrySchema` is silently dropped unless it is also added there.
 * `tx_bps`/`rx_bps` were added to the schema, the backend, `buildLinks`, and
 * `BondedLinksSection` — but not to this allowlist, so the Bonded Links card and
 * TOTAL BANDWIDTH read `0 kbps` on a device genuinely carrying ~95 Mbit/s
 * (confirmed on a Rock 5B+ against the Device Stats widget as ground truth).
 */
import { flushSync } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { destroyHudStore, getHudState } from "$lib/stores/hud.svelte";

const handlers: { message?: (t: string, d: unknown, s?: number) => void } = {};

vi.mock("$lib/rpc/client", () => ({
	rpc: {},
	rpcClient: {
		onMessage: (fn: (t: string, d: unknown, s?: number) => void) => {
			handlers.message = fn;
		},
		onConnectionChange: () => undefined,
		connect: () => undefined,
		getSocket: () => undefined,
		sendLegacy: () => undefined,
	},
}));

import {
	getNetif,
	initSubscriptions,
	resetState,
} from "$lib/rpc/subscriptions.svelte";

describe("netif ingestion — measured rate fields", () => {
	beforeEach(() => {
		resetState();
		initSubscriptions();
	});

	it("expires only the frozen twin while idle, recovers and cancels pending wakes", () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const push = (a: number, b: number) => {
			const row = { tp: 0, enabled: true, ip: "192.168.8.100" };
			handlers.message?.("netif", {
				eth1: { ...row, sampledAt: a },
				enx0c5b8f279a64: { ...row, sampledAt: b },
			});
			flushSync();
		};
		try {
			getHudState();
			push(0, 0);
			vi.advanceTimersByTime(5000);
			push(5000, 0);
			vi.advanceTimersByTime(6000);
			expect(getHudState().staleInterfaces).toEqual(
				new Set(["enx0c5b8f279a64"]),
			);
			push(11000, 11000);
			expect(getHudState().staleInterfaces.size).toBe(0);
			expect(vi.getTimerCount()).toBeGreaterThan(0);
			destroyHudStore();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			destroyHudStore();
			vi.useRealTimers();
		}
	});

	it("carries tx_bps/rx_bps through the per-field merge", () => {
		handlers.message?.("netif", {
			eth0: {
				ip: "192.168.78.131",
				tp: 59376320,
				enabled: true,
				tx_bps: 94964126,
				sampledAt: 0,
				rx_bps: 1288584,
			},
		});

		const eth0 = getNetif()?.eth0;
		expect(eth0).toBeDefined();
		expect(eth0?.tx_bps).toBe(94964126);
		expect(eth0?.sampledAt).toBe(0);
		handlers.message?.("netif", { eth0: { tp: 0, enabled: true } });
		expect(getNetif()?.eth0?.sampledAt).toBeUndefined();
		expect(eth0?.rx_bps).toBe(1288584);
	});

	it("keeps the prior rate when a tick omits it (same rule as ip/error/mac)", () => {
		handlers.message?.("netif", {
			eth0: {
				ip: "10.0.0.2",
				tp: 100,
				enabled: true,
				tx_bps: 5000,
				rx_bps: 6000,
			},
		});
		handlers.message?.("netif", {
			eth0: { ip: "10.0.0.2", tp: 120, enabled: true },
		});

		expect(getNetif()?.eth0?.tx_bps).toBe(5000);
		expect(getNetif()?.eth0?.rx_bps).toBe(6000);
	});
});
