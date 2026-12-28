// @vitest-environment jsdom
import { render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import type { LinkSignal } from "../../types/hud";
import BondConstellation from "./BondConstellation.svelte";

const loading = vi.hoisted(() => ({ eager: false }));
vi.mock("gsap", (original) => {
	loading.eager = true;
	return original();
});

const link: LinkSignal = {
	id: "usb0",
	type: "modem",
	linkIndex: 0,
	signal: 70,
	label: "usb0",
	isConnected: true,
	isStale: false,
	throughputKbps: 5000,
	rateTxKbps: null,
	rateRxKbps: null,
	enabled: true,
	connectionState: "connected",
};

function motion(matches: boolean) {
	const query = Object.assign(new EventTarget(), { matches });
	vi.stubGlobal("matchMedia", () => query);
	return (allowed: boolean) => {
		query.matches = allowed;
		query.dispatchEvent(new Event("change"));
		flushSync();
	};
}

afterEach(() => {
	vi.doUnmock("gsap");
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("#996 loads GSAP only when a live topology can animate", async () => {
	expect(loading.eager).toBe(false);
	const library = await vi.importActual<typeof import("gsap")>("gsap");
	const load = vi.fn(() => library);
	vi.doMock("gsap", load);
	const allowMotion = motion(true);
	const { getByTestId, rerender } = render(BondConstellation, {
		props: { links: [link], live: false },
	});
	await vi.dynamicImportSettled();
	expect(load).not.toHaveBeenCalled();
	await rerender({ live: true, frozen: true });
	await vi.dynamicImportSettled();
	expect(load).not.toHaveBeenCalled();
	await rerender({ links: [], frozen: false });
	await vi.dynamicImportSettled();
	expect(load).not.toHaveBeenCalled();
	allowMotion(false);
	await rerender({ links: [link] });
	await vi.dynamicImportSettled();
	expect(load).not.toHaveBeenCalled();
	expect(getByTestId("bond-packet").getAttribute("opacity")).toBe("0.9");

	allowMotion(true);
	await vi.dynamicImportSettled();
	flushSync();
	expect(load).toHaveBeenCalledOnce();
	expect(getByTestId("bond-constellation").dataset.animated).toBe("true");
	const packet = getByTestId("bond-packet");
	expect(library.gsap.getTweensOf(packet)).toHaveLength(1);
	allowMotion(false);
	expect(getByTestId("bond-constellation").dataset.animated).toBe("false");
	expect(library.gsap.getTweensOf(packet)).toHaveLength(0);
});

it.each(["stop", "freeze", "reduce", "unmount", "restart", "replace"])(
	"ignores stale GSAP work when a pending load crosses %s",
	async (change) => {
		const library = await vi.importActual<typeof import("gsap")>("gsap");
		const fromTo = vi.spyOn(library.gsap, "fromTo");
		const pending = Promise.withResolvers<typeof library>();
		const started = Promise.withResolvers<void>();
		vi.doMock("gsap", () => {
			started.resolve();
			return pending.promise;
		});
		const allowMotion = motion(true);
		const { getByTestId, rerender, unmount } = render(BondConstellation, {
			props: { links: [link], live: true },
		});
		await started.promise;
		const packet = getByTestId("bond-packet");
		expect(packet.getAttribute("opacity")).toBe("0.9");
		switch (change) {
			case "stop":
				await rerender({ live: false });
				expect(packet.getAttribute("opacity")).toBe("0");
				break;
			case "freeze":
				await rerender({ frozen: true });
				break;
			case "reduce":
				allowMotion(false);
				break;
			case "unmount":
				unmount();
				break;
			case "restart":
				await rerender({ live: false });
				await rerender({ live: true });
				break;
			case "replace":
				await rerender({ links: [{ ...link, id: "usb1" }] });
				break;
		}
		pending.resolve(library);
		await vi.dynamicImportSettled();
		flushSync();
		if (change === "restart" || change === "replace") {
			const current = getByTestId("bond-packet");
			expect(fromTo).toHaveBeenCalledTimes(3);
			expect(fromTo.mock.calls[0]?.[0]).toBe(current);
			unmount();
			expect(library.gsap.getTweensOf(current)).toHaveLength(0);
		} else {
			expect(fromTo).not.toHaveBeenCalled();
		}
	},
);

it("keeps static link status and Stop working after a rejected import", async () => {
	const load = vi.fn(() => Promise.reject(new Error("offline")));
	vi.doMock("gsap", load);
	motion(true);
	const { getByTestId, rerender } = render(BondConstellation, {
		props: { links: [link], live: true },
	});
	await vi.dynamicImportSettled();
	expect(load).toHaveBeenCalledOnce();
	expect(getByTestId("bond-constellation").dataset.animated).toBe("false");
	expect(getByTestId("bond-packet").getAttribute("opacity")).toBe("0.9");
	await rerender({ live: false });
	expect(getByTestId("bond-packet").getAttribute("opacity")).toBe("0");
});

it("reverts a started packet if pulse setup fails", async () => {
	const library = await vi.importActual<typeof import("gsap")>("gsap");
	vi.doMock("gsap", () => library);
	const { gsap } = library;
	const start = gsap.fromTo.bind(gsap);
	const fromTo = vi
		.spyOn(gsap, "fromTo")
		.mockImplementationOnce(start)
		.mockImplementationOnce(() => {
			throw new Error("pulse setup failed");
		});
	motion(true);
	const { getByTestId } = render(BondConstellation, {
		props: { links: [link], live: true },
	});
	await vi.dynamicImportSettled();
	expect(fromTo).toHaveBeenCalledTimes(2);
	expect(gsap.getTweensOf(getByTestId("bond-packet"))).toHaveLength(0);
	expect(getByTestId("bond-constellation").dataset.animated).toBe("false");
});
