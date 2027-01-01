// @vitest-environment jsdom
import type { UsbDevicesWire, UsbDeviceWireNode } from "@ceraui/rpc/schemas";
import { render, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	getModems,
	getStatus,
	initSubscriptions,
	handleMessageForTest as push,
	resetState,
} from "$lib/rpc/subscriptions.svelte";
import DevicesPage from "./DevicesPage.svelte";

const listeners = vi.hoisted(() => new Set<typeof connect>());
function connect(state: "connected" | "disconnected") {
	for (const listener of listeners) listener(state);
}
vi.mock("$lib/rpc/client", () => ({
	rpc: {},
	rpcClient: {
		onMessage: () => undefined,
		onConnectionChange: (handler: typeof connect) => {
			listeners.add(handler);
			return () => listeners.delete(handler);
		},
		connect: () => undefined,
	},
}));

function device(controller: string, port = "1"): UsbDeviceWireNode {
	return {
		key: controller,
		parentKey: null,
		controller,
		portPath: port,
		socketKey: controller,
		speedClass: "usb2",
		side: null,
		rootSpeedClass: "usb2",
		path: `platform-${controller}-usb-0:${port}`,
		scope: "generic",
		nameKey: null,
		basicName: `USB 0-${port} (${controller})`,
		kind: "modem",
		product: "Twin",
		vendorId: null,
		productId: null,
		presence: "present",
		superspeedCapable: null,
	};
}
const first = device("fc400000.usb");
const second = device("fc800000.usb");
const wire = (...nodes: UsbDeviceWireNode[]): UsbDevicesWire => ({
	status: "ok",
	board: null,
	nodes,
});
const row = {
	stable_key: first.path,
	ifname: "wwan9",
	network_type: { supported: [], active: null },
	name: "Qualcomm 9024 · 2b16081",
	model: "Stick SN AB123456",
	sim_network: "Vodafone",
};
const show = (...nodes: UsbDeviceWireNode[]) =>
	render(DevicesPage, { props: { wire: wire(...nodes) } });

beforeEach(() => {
	initSubscriptions();
	connect("connected");
});
afterEach(() => {
	connect("disconnected");
	resetState();
});

describe("local USB carrier labels", () => {
	it("distinguishes identical closed modems by their own port heading", async () => {
		push("modems", {
			1: row,
			2: { ...row, stable_key: second.path, ifname: "wwan1" },
		});
		const twins = [
			{ ...first, socketKey: "A 1/#" },
			{ ...second, socketKey: "A%201/#" },
		];
		const view = show(...twins);
		const name = "Details for \u2068Twin\u2069";
		expect(view.getAllByRole("button", { name })).toHaveLength(2);
		for (const twin of twins) {
			const toggle = view.getByRole("button", {
				name,
				description: `${twin.basicName} Modem Vodafone Twin`,
			});
			expect(toggle.getAttribute("aria-expanded")).toBe("false");
			const panel = document.getElementById(
				toggle.getAttribute("aria-controls") ?? "",
			);
			expect(panel?.hidden).toBe(true);
			expect(panel?.textContent).toContain(twin.controller);
		}

		// Insert a group before the twins and include the built-in disclosure.
		await view.rerender({
			wire: wire(
				...twins,
				{ ...device("third"), socketKey: "0:1>hub.2", kind: "wifi" },
				{ ...device("radio"), scope: "built-in", kind: "other" },
			),
		});
		const groups = view.getAllByTestId("device-port");
		expect(groups).toHaveLength(4);
		const ids = new Set<string>();
		for (const group of groups) {
			const scope = within(group);
			const heading = scope.getByRole("heading", { level: 3 });
			const title = scope.getByTestId("device-title");
			const toggle = scope.getByRole("button", { name });
			expect(toggle.getAttribute("aria-describedby")?.split(/\s+/)).toEqual([
				heading.id,
				title.id,
			]);
			for (const element of [heading, title]) {
				expect(document.getElementById(element.id)).toBe(element);
				ids.add(element.id);
			}
		}
		expect(ids.size).toBe(8);
	});

	it("uses full paths, not identical port text, row order, product or live telemetry", () => {
		const third = device("fc900000.usb", "1.2");
		push("status", {
			modems: {
				1: {
					...row,
					stable_key: second.path,
					ifname: "wwan1",
					sim_network: "26202",
				},
				2: row,
				3: {
					...row,
					stable_key: third.path,
					ifname: "wwan2",
					sim_network: "SN 12345",
				},
			},
		});
		const view = show(third, first, second);
		const rows = view.getAllByTestId("device-row");
		expect(rows).toHaveLength(3);
		for (const [i, carrier] of ["Vodafone", "26202", "SN 12345"].entries()) {
			const item = within(rows[i] as HTMLElement);
			expect(item.getByText(carrier).tagName).toBe("BDI");
			expect(item.getByTestId("device-title").textContent).toContain("Twin");
			expect(
				item.getByTestId("device-details").querySelector("dd")?.textContent,
			).toBe(i === 2 ? "USB 0-1.2" : "USB 0-1");
		}
		for (const hidden of [row.name, row.model, row.ifname, "wwan1", "wwan2"])
			expect(view.container.textContent).not.toContain(hidden);
	});

	it("labels an unmapped hub child with its own port before opening Details", () => {
		const hub = { ...first, kind: "hub" as const, product: null };
		const child = {
			...device("fc400000.usb", "1.2"),
			key: "child",
			parentKey: hub.key,
			socketKey: "child",
		};
		push("modems", { 2: { ...row, stable_key: child.path } });
		const view = show(hub, child);
		const title = view.getByText("Vodafone").closest("p");
		expect(title?.textContent).toContain("USB 0-1.2");
		expect(title?.textContent).toContain("Twin");
		expect(
			view.getByRole("button", { name: "Details for \u2068USB hub\u2069" }),
		).toBeTruthy();
	});

	it("never promotes a camera, Wi-Fi stick or unknown device on a modem path", () => {
		push("modems", { 2: row });
		const mixed = (["capture", "wifi", "other"] as const).map((kind) => ({
			...first,
			kind,
			key: kind,
		}));
		const view = show(first, ...mixed);
		expect(view.getAllByText("Vodafone")).toHaveLength(1);
		for (const kind of ["modem", "capture", "wifi", "other"]) {
			const item = view.container.querySelector(`[data-kind="${kind}"]`);
			expect(item).not.toBeNull();
			expect(item?.textContent?.includes("Vodafone")).toBe(kind === "modem");
		}
	});

	it("counts eligible rows and modem nodes before looking at SIM or carrier", async () => {
		push("modems", { 2: row, 3: { ...row, ifname: "  " } });
		const view = show(first);
		expect(view.getByText("Vodafone")).toBeTruthy();
		await view.rerender({ wire: wire(first, { ...second, path: first.path }) });
		expect(view.getAllByText("Twin")).toHaveLength(2);
		expect(view.queryByText("Vodafone")).toBeNull();
		await view.rerender({ wire: wire(first) });
		for (const other of [
			{ no_sim: true },
			{ sim_network: " " },
			{ sim_network: "Other carrier" },
		]) {
			push("modems", { 2: row, 3: { ...row, ...other, ifname: "wwan3" } });
			await tick();
			expect(view.queryByText("Vodafone")).toBeNull();
			expect(view.queryByText("Other carrier")).toBeNull();
		}
	});

	it("does not fall back on blank, inexact, missing or SIM-less matches", async () => {
		const view = show(first);
		for (const change of [
			{ ifname: " " },
			{ stable_key: undefined },
			{ stable_key: `${first.path} ` },
			{ stable_key: `${first.path}.1` },
			{ no_sim: true, status: { network: "No SIM" } },
		]) {
			push("modems", { 2: { ...row, ...change, name: "AA:BB:CC:DD:EE:FF" } });
			await tick();
			expect(view.container.textContent).not.toMatch(
				/Vodafone|No SIM|AA:BB:CC:DD:EE:FF|Stick SN AB123456|wwan9/,
			);
		}
		for (const path of [null, "   "]) {
			push("modems", { 2: { ...row, stable_key: path } });
			await view.rerender({ wire: wire({ ...first, path }) });
			expect(view.queryByText("Vodafone")).toBeNull();
		}
	});

	it("preserves literal local names while stripping controls and isolating direction", async () => {
		const product = "<b>Camera SN AB123456</b>";
		const view = show({ ...first, product });
		expect(view.getByText(product).tagName).toBe("BDI");
		for (const name of [
			"AA:BB:CC:DD:EE:FF",
			"SN 12345",
			"<b>26202</b>",
			"A".repeat(80),
		]) {
			push("modems", { 2: { ...row, sim_network: ` \u202e${name}\u0000 ` } });
			await tick();
			expect(view.getByText(name).textContent).toBe(name);
			expect(view.container.querySelector("b")).toBeNull();
		}
	});

	it("reacts to either feed, partial status, carrier replacement, retraction and an empty roster", async () => {
		const view = show(first);
		push("status", { modems: { 2: row } });
		await tick();
		expect(view.getByText("Vodafone")).toBeTruthy();
		push("modems", { 2: { status: { network: "Live" } } });
		await tick();
		expect(view.getByText("Live")).toBeTruthy();
		expect(view.queryByText("Vodafone")).toBeNull();
		push("status", { modems: { 2: { status: { network: "  " } } } });
		await tick();
		expect(view.queryByText("Live")).toBeNull();
		expect(view.getByText("Vodafone")).toBeTruthy();
		const { stable_key, ...withoutPath } = row;
		push("modems", { 2: withoutPath });
		await tick();
		expect(view.queryByText("Vodafone")).toBeNull();
		push("modems", { 2: { ...row, stable_key, sim_network: "Changed" } });
		await tick();
		expect(view.getByText("Changed")).toBeTruthy();
		push("modems", {});
		await tick();
		expect(view.queryByText("Changed")).toBeNull();
	});

	it("waits for each descriptor after USB-first reconnect without clearing other surfaces", async () => {
		const old = {
			2: row,
			3: {
				...row,
				ifname: "wwan3",
				stable_key: second.path,
				sim_network: "Second",
			},
		};
		push("status", { modems: old, usb_devices: wire(first, second) });
		const view = show(first, second);
		expect(view.getByText("Vodafone")).toBeTruthy();
		const global = getModems();
		connect("disconnected");
		await view.rerender({ wire: getStatus()?.usb_devices });
		expect(view.getByTestId("devices-checking")).toBeTruthy();
		connect("connected");
		push("status", { usb_devices: wire(first, second) });
		await view.rerender({ wire: getStatus()?.usb_devices });
		expect(getModems()).toBe(global);
		expect(view.getAllByText("Twin")).toHaveLength(2);
		expect(view.queryByText("Vodafone")).toBeNull();
		push("modems", { 2: { status: { network: "Stale path" } }, 3: old[3] });
		await tick();
		expect(getModems()?.[2]?.status?.network).toBe("Stale path");
		expect(view.queryByText("Stale path")).toBeNull();
		expect(view.getByText("Second")).toBeTruthy();
		push("status", { modems: old });
		await tick();
		expect(view.getByText("Vodafone")).toBeTruthy();
	});
});
