// @vitest-environment jsdom
import type { UsbDevicesWire } from "@ceraui/rpc/schemas";
import { fireEvent, render } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";

import DevicesPage from "./DevicesPage.svelte";

const WIRE: UsbDevicesWire = {
	status: "ok",
	board: "rock-5b-plus",
	nodes: [
		{
			key: "c",
			parentKey: null,
			controller: "fc000000.usb",
			portPath: "1",
			socketKey: "C",
			speedClass: "unknown",
			portClass: "usb3",
			scope: "socket",
			label: "C",
			name: "USB-C data port",
			kind: "other",
			product: null,
			vendorId: null,
			productId: null,
			presence: "nothing-detected",
			superspeedCapable: false,
			linkId: null,
		},
		{
			key: "modem",
			parentKey: null,
			controller: "fc400000.usb",
			portPath: "1.1",
			socketKey: "A3-bot",
			speedClass: "usb2",
			portClass: "usb3",
			scope: "socket",
			label: "A3-bot",
			name: "Lower blue port",
			kind: "modem",
			product: "RM520N-GL",
			vendorId: "2c7c",
			productId: "0801",
			presence: "present",
			superspeedCapable: false,
			linkId: null,
		},
	],
};

describe("Devices page", () => {
	it("shows only measured modem details and no demo panels or actions", async () => {
		const view = render(DevicesPage, { props: { wire: WIRE } });
		await fireEvent.click(view.getByRole("button", { name: "Details" }));
		const panel = view.getByTestId("device-details");
		expect(panel.textContent).toContain("2c7c:0801");
		expect(panel.textContent).not.toContain("modem mode");
		expect(view.queryByTestId("devices-where")).toBeNull();
		expect(view.queryByTestId("device-events")).toBeNull();
		expect(view.queryByTestId("devices-back")).toBeNull();
		expect(view.queryByTestId("device-open-network")).toBeNull();
		expect(view.queryByText("No serial numbers or addresses.")).toBeNull();
	});

	it("shows empty USB-C, not an unknown device or an invented speed claim", () => {
		const view = render(DevicesPage, {
			props: { wire: WIRE },
		});
		const empty = view.getByTestId("device-empty");
		expect(empty.textContent).toContain("Empty.");
		expect(empty.textContent).not.toContain("Unknown device");
		expect(view.getAllByText("Lower blue port").length).toBeGreaterThan(0);
		expect(view.queryByText("Kept at USB 2 on purpose")).toBeNull();
		expect(view.queryByText(/14 dB/)).toBeNull();
		expect(view.queryByText(/set by the box/)).toBeNull();
	});

	it("warns on a capable capture device at USB 2, not a modem", async () => {
		const view = render(DevicesPage, { props: { wire: WIRE } });
		expect(view.queryByTestId("device-hint")).toBeNull();
		await view.rerender({
			wire: {
				...WIRE,
				nodes: WIRE.nodes.map((node) =>
					node.key === "modem"
						? {
								...node,
								kind: "capture",
								product: "USB capture",
								superspeedCapable: true,
							}
						: node,
				),
			},
		});
		expect(view.getByTestId("device-hint").textContent).toContain(
			"This capture card can use USB 3",
		);
		expect(view.getByTestId("devices-summary").textContent).toContain(
			"1 device",
		);
	});

	it("is read-only: an open row offers no port action", async () => {
		const atUsb3: UsbDevicesWire = {
			...WIRE,
			nodes: WIRE.nodes.map((node) =>
				node.key === "modem"
					? { ...node, speedClass: "usb3", superspeedCapable: true }
					: node,
			),
		};
		const view = render(DevicesPage, {
			props: { wire: atUsb3 },
		});
		for (const toggle of view.getAllByRole("button", { name: "Details" })) {
			await fireEvent.click(toggle);
		}
		const names = view
			.getAllByRole("button")
			.map(
				(button) =>
					button.getAttribute("aria-label") ?? button.textContent?.trim(),
			);
		expect(names).toEqual(["Details"]);
	});

	it("keeps host controllers behind the Built in disclosure", () => {
		const view = render(DevicesPage, {
			props: {
				wire: {
					status: "ok",
					board: "rock-5b-plus",
					nodes: [
						...WIRE.nodes,
						{
							key: "root",
							parentKey: null,
							controller: "fc880000.usb",
							portPath: null,
							socketKey: "fc880000.usb:root",
							speedClass: "usb2",
							portClass: null,
							scope: "root",
							label: null,
							name: "USB root hub",
							kind: "hub",
							product: "EHCI Host Controller",
							vendorId: "1d6b",
							productId: "0002",
							presence: "present",
							superspeedCapable: false,
							linkId: null,
						},
						{
							key: "bt",
							parentKey: null,
							controller: "fc800000.usb",
							portPath: "1.3",
							socketKey: "BT",
							speedClass: "full",
							portClass: "usb2",
							scope: "built-in",
							label: "BT",
							name: "Bluetooth",
							kind: "other",
							product: "Bluetooth Radio",
							vendorId: "13d3",
							productId: "3572",
							presence: "present",
							superspeedCapable: false,
							linkId: null,
						},
					],
				},
			},
		});
		expect(view.queryByRole("heading", { name: "USB root hub" })).toBeNull();
		expect(view.getByRole("heading", { name: "Built in" })).toBeTruthy();
		expect(view.getByText("Bluetooth Radio")).toBeTruthy();
		const internals = view.getByTestId("device-internals");
		expect(internals.hasAttribute("open")).toBe(false);
		const controllerCaption = internals.querySelector("summary")?.textContent;
		expect(controllerCaption).toContain("USB controllers in the box");
		expect(controllerCaption).not.toContain("Details");
		expect(
			view.getAllByRole("button", { name: "Details" }).length,
		).toBeGreaterThan(0);
		expect(internals.textContent).toContain("EHCI Host Controller");
		expect(internals.textContent).toContain("fc880000.usb");
		expect(view.getByText("Lower blue port")).toBeTruthy();
	});

	it("names each Details toggle and exposes whether its row is open", async () => {
		const view = render(DevicesPage, {
			props: { wire: WIRE },
		});
		const toggles = view.getAllByRole("button", { name: "Details" });
		// The empty USB-C row has no details here; the modem row has one.
		expect(toggles).toHaveLength(1);
		const toggle = toggles[0] as HTMLButtonElement;
		// Icon only: the name comes from the label, not from visible text.
		expect(toggle.textContent?.trim()).toBe("");
		expect(toggle.getAttribute("aria-label")).toBe("Details");
		expect(toggle.querySelector("svg")?.getAttribute("aria-hidden")).toBe(
			"true",
		);
		// A phone-sized target and the shared button's visible focus ring.
		expect(toggle.className).toContain("size-11");
		expect(toggle.className).toContain("focus-visible:ring-3");
		const panel = document.getElementById(
			toggle.getAttribute("aria-controls") ?? "",
		);
		expect(panel).not.toBeNull();
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(panel?.hidden).toBe(true);
		await fireEvent.click(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(panel?.hidden).toBe(false);
		expect(panel?.textContent).toContain("fc400000.usb");
		await fireEvent.click(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(panel?.hidden).toBe(true);
	});

	it("indents one step per level and keeps follow-on lines in the text column", () => {
		const hubWire: UsbDevicesWire = {
			status: "ok",
			board: "rock-5b-plus",
			nodes: [
				{
					...(WIRE.nodes[1] as UsbDevicesWire["nodes"][number]),
					key: "hub",
					kind: "hub",
					product: null,
					portPath: "1",
				},
				{
					...(WIRE.nodes[1] as UsbDevicesWire["nodes"][number]),
					key: "child",
					parentKey: "hub",
					portPath: "1.1",
					socketKey: "A3-bot>hub.1",
					scope: "hub-port",
					label: ">hub.1",
					name: "Hub port 1",
				},
			],
		};
		const view = render(DevicesPage, {
			props: { wire: hubWire },
		});
		const rows = view.getAllByTestId("device-row");
		expect(rows.map((row) => row.dataset.depth)).toEqual(["0", "1"]);
		expect(rows.map((row) => row.style.paddingInlineStart)).toEqual([
			"calc(1rem + 0 * var(--devices-step))",
			"calc(1rem + 1 * var(--devices-step))",
		]);
		const ports = view.getByTestId("devices-ports");
		expect(ports.style.getPropertyValue("--devices-step")).toBe("1.25rem");
		// The child hangs off the hub's dot; the hub's own line runs on to it.
		expect(
			rows[1]?.querySelector('[data-testid="device-branch"]'),
		).not.toBeNull();
		// Reason, hint and details start in the title column, never under the dot.
		for (const row of rows) {
			for (const part of row.querySelectorAll(
				'[data-testid="device-hint"], [data-testid="device-details"]',
			)) {
				expect(part.className).toContain("col-start-2");
			}
		}
	});

	it("keeps same-name devices independent and removes departed rows", async () => {
		const modem = WIRE.nodes.find((node) => node.key === "modem");
		if (!modem) throw new Error("expected a modem");
		const second = {
			...modem,
			key: "second",
			controller: "fc880000.usb",
			socketKey: "A3-top",
			label: "A3-top",
			name: "Upper blue port",
		};
		const view = render(DevicesPage, {
			props: { wire: { ...WIRE, nodes: [modem, second] } },
		});
		const buttons = view.getAllByRole("button", { name: "Details" });
		expect(buttons).toHaveLength(2);
		const [first, other] = buttons;
		if (!first || !other) throw new Error("both toggles must exist");
		expect(first.getAttribute("aria-controls")).not.toBe(
			other.getAttribute("aria-controls"),
		);
		await fireEvent.click(first);
		expect(other.getAttribute("aria-expanded")).toBe("false");
		await view.rerender({ wire: WIRE });
		expect(view.getAllByText("RM520N-GL")).toHaveLength(1);
		expect(view.queryByText("Upper blue port")).toBeNull();
		expect(view.queryByTestId("device-events")).toBeNull();
	});

	it("clears old rows while checking and when the scan fails", async () => {
		const view = render(DevicesPage, { props: { wire: WIRE } });
		expect(view.getByTestId("devices-ports")).toBeTruthy();
		await view.rerender({ wire: undefined });
		expect(view.getByTestId("devices-checking").getAttribute("aria-busy")).toBe(
			"true",
		);
		expect(view.queryByTestId("devices-ports")).toBeNull();
		await view.rerender({
			wire: { status: "unavailable", board: "generic", nodes: [] },
		});
		expect(view.getByTestId("devices-unavailable")).toBeTruthy();
		expect(view.queryByTestId("devices-ports")).toBeNull();
	});

	it("says when the box could not read its USB devices", () => {
		const view = render(DevicesPage, {
			props: {
				wire: { status: "unavailable", board: "generic", nodes: [] },
			},
		});
		expect(view.getByTestId("devices-unavailable").textContent).toContain(
			"could not read its USB devices",
		);
		expect(view.queryByTestId("devices-checking")).toBeNull();
	});

	it("says the tree is still being read", () => {
		const view = render(DevicesPage, {
			props: { wire: undefined },
		});
		expect(view.getByTestId("devices-checking").textContent).toContain(
			"Checking",
		);
	});
});
