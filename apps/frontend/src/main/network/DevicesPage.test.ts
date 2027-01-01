// @vitest-environment jsdom
import { getLocale, setLocale } from "@ceraui/i18n/svelte";
import type { UsbDevicesWire } from "@ceraui/rpc/schemas";
import { fireEvent, render } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";

import DevicesPage from "./DevicesPage.svelte";

const WIRE: UsbDevicesWire = {
	status: "ok",
	board: "Synthetic board",
	nodes: [
		{
			key: "c",
			parentKey: null,
			controller: "fc000000.usb",
			portPath: "1",
			socketKey: "C",
			speedClass: "unknown",
			side: null,
			rootSpeedClass: "unknown",
			path: null,
			scope: "socket",
			nameKey: "network.unclaimedAdapters.bus.usb",
			basicName: "USB 0-1 (fc000000.usb)",
			kind: "other",
			product: null,
			vendorId: null,
			productId: null,
			presence: "nothing-detected",
			superspeedCapable: false,
		},
		{
			key: "modem",
			parentKey: null,
			controller: "fc400000.usb",
			portPath: "1.1",
			socketKey: "A3-bot",
			speedClass: "usb2",
			side: null,
			rootSpeedClass: "usb2",
			path: "platform-fc400000.usb-usb-0:1.1",
			scope: "socket",
			nameKey: "network.devices.detail.port",
			basicName: "USB 0-1.1 (fc400000.usb)",
			kind: "modem",
			product: "RM520N-GL",
			vendorId: "2c7c",
			productId: "0801",
			presence: "present",
			superspeedCapable: false,
		},
	],
};

const modemDetails = "Details for \u2068RM520N-GL\u2069";

describe("Devices page", () => {
	it("distinguishes identical children on opposite sides of a paired hub", () => {
		const modem = WIRE.nodes[1];
		if (!modem) throw new Error("missing modem");
		const nodes = (["usb2", "usb3"] as const).flatMap((side) => {
			const hub = {
				...modem,
				key: `hub-${side}`,
				parentKey: side,
				kind: "hub" as const,
				path: null,
				portPath: "1",
				product: null,
				basicName: "USB 0-1 (fc400000.usb)",
				rootSpeedClass: side,
				speedClass: side,
			};
			return [
				{
					...hub,
					key: side,
					parentKey: null,
					scope: "root" as const,
					portPath: null,
				},
				hub,
				{
					...modem,
					key: `child-${side}`,
					parentKey: hub.key,
					socketKey: "A3-bot>hub.2",
					scope: "hub-port" as const,
					portPath: "1.2",
					path: null,
					basicName: "USB 0-1.2 (fc400000.usb)",
					side,
					rootSpeedClass: side,
					speedClass: "unknown" as const,
				},
			];
		});
		const view = render(DevicesPage, { props: { wire: { ...WIRE, nodes } } });
		expect(view.getAllByTestId("device-row")).toHaveLength(3);
		for (const side of ["USB 2 side", "USB 3 side"]) {
			const button = view.getByRole("button", {
				name: `${modemDetails} · ${side}`,
				description: `Port USB 0-1 (fc400000.usb) USB 0-1.2 ${side} Modem RM520N-GL`,
			});
			expect(view.getByText(side).closest("[data-testid=device-row]")).toBe(
				button.closest("[data-testid=device-row]"),
			);
		}
	});

	it.each([
		["2c7c", null],
		[null, "0801"],
		[null, null],
	])("omits both USB ID cells for %s and %s", async (vendorId, productId) => {
		const nodes = WIRE.nodes.map((node) => ({ ...node, vendorId, productId }));
		const view = render(DevicesPage, { props: { wire: { ...WIRE, nodes } } });
		await fireEvent.click(view.getByTestId("device-details-toggle"));
		const panel = view.getByTestId("device-details");
		expect(
			Array.from(panel.querySelectorAll("dt"), (el) => el.textContent),
		).toEqual(["Port", "Linux path", "Link speed"]);
		expect(
			Array.from(panel.querySelectorAll("dd"), (el) => el.textContent?.trim()),
		).toEqual(["USB 0-1.1", "fc400000.usb · 1.1", "USB 2 speed"]);
	});

	it("counts only what the board can report, including hubs without children", async () => {
		const modem = WIRE.nodes[1];
		if (!modem) throw new Error("missing modem");
		const hub = { ...modem, kind: "hub" as const, product: null };
		const view = render(DevicesPage, { props: { wire: WIRE } });
		const counts = () =>
			view
				.getByTestId("devices-summary")
				.textContent?.replace(/\s+/g, " ")
				.trim();
		expect(counts()).toBe("1 device detected. 1 port in use.");
		expect(
			view.getByTestId("devices-summary").querySelector("bdi")?.textContent,
		).toBe("1 device detected. 1 port in use.");
		expect(view.getByText("Updates every 30 seconds")).toBeTruthy();
		const more = { ...hub, key: "second", socketKey: "second" };
		await view.rerender({ wire: { ...WIRE, nodes: [hub, more] } });
		expect(counts()).toBe("2 hubs detected. 2 ports in use.");
		await view.rerender({ wire: { status: "ok", board: null, nodes: [hub] } });
		expect(counts()).toBe("1 hub detected.");
		await view.rerender({
			wire: { ...WIRE, board: null, nodes: [modem, more] },
		});
		expect(counts()).toBe("1 device detected. 1 hub detected.");
		await view.rerender({ wire: { ...WIRE, board: null, nodes: [] } });
		expect(counts()).toBe("No USB devices detected");
	});

	it.each([
		["usb2", "Connected at USB 2", "USB 2 speed"],
		["usb3", "Connected at USB 3", "USB 3 speed"],
		["full", "Connected at USB 1 speed", "USB 1 speed"],
		["low", "Connected at USB 1 speed", "USB 1 speed"],
		["unknown", "Speed unknown", "Unknown"],
	] as const)(
		"shows %s only on the measured device",
		(speedClass, caption, detail) => {
			const nodes = WIRE.nodes.map((node) => ({ ...node, speedClass }));
			const view = render(DevicesPage, { props: { wire: { ...WIRE, nodes } } });
			const row = view.getByTestId("device-row");
			expect(row.textContent).toContain("Detected");
			expect(row.textContent).toContain(caption);
			expect(row.querySelectorAll("dd")[2]?.textContent?.trim()).toBe(detail);
			expect(view.getByTestId("device-empty").textContent).not.toContain(
				caption,
			);
			expect(
				row.closest("[data-socket]")?.querySelector("h3")?.textContent,
			).not.toContain(caption);
		},
	);

	it("shows the entire local product as text, never markup", () => {
		const product = "<b>Camera SN 123456789012</b> AA:BB:CC:DD:EE:01";
		const nodes = WIRE.nodes.map((node) =>
			node.key === "modem" ? { ...node, product } : node,
		);
		const view = render(DevicesPage, { props: { wire: { ...WIRE, nodes } } });
		expect(view.getByText(product).textContent).toBe(product);
		expect(view.getByTestId("device-row").querySelector("b")).toBeNull();
	});

	it("distinguishes both unpaired sides and explains an unmapped board", async () => {
		const modem = WIRE.nodes[1];
		if (!modem) throw new Error("missing modem");
		const nodes = (["usb2", "usb3"] as const).map((side) => ({
			...modem,
			key: side,
			socketKey: side,
			side,
			rootSpeedClass: side,
			speedClass: side,
			portPath: "1",
			path: "platform-xhci-hcd.0.auto-usb-0:1",
			scope: "generic" as const,
			basicName: "USB 0-1 (fc400000.usb)",
			nameKey: null,
		}));
		const view = render(DevicesPage, {
			props: { wire: { status: "ok", board: null, nodes } },
		});
		expect(
			view.getByText(
				"The ports on this board are not mapped yet. Built-in devices may also appear here.",
			),
		).toBeTruthy();
		for (const label of ["USB 2 side", "USB 3 side"])
			expect(
				view.getByRole("heading", { name: `USB 0-1 (fc400000.usb) ${label}` }),
			).toBeTruthy();
		expect(view.queryByTestId("device-empty")).toBeNull();
		for (const panel of view.getAllByTestId("device-details")) {
			expect(panel.querySelector("dd")?.textContent).toBe("USB 0-1");
			expect(panel.textContent).toContain("fc400000.usb · 1");
			expect(panel.textContent).not.toContain("1.1");
		}
		const previous = getLocale();
		try {
			setLocale("es");
			expect(
				await view.findByText(
					"Aún no se han identificado los puertos de esta placa. Es posible que también veas dispositivos integrados.",
				),
			).toBeTruthy();
			for (const side of ["Lado USB 2", "Lado USB 3"])
				expect(
					view.getByRole("heading", { name: `USB 0-1 (fc400000.usb) ${side}` }),
				).toBeTruthy();
		} finally {
			setLocale(previous);
		}

		await view.rerender({ wire: WIRE });
		expect(
			view.queryByText(
				"The ports on this board are not mapped yet. Built-in devices may also appear here.",
			),
		).toBeNull();
		expect(view.getByText("Synthetic board")).toBeTruthy();
		expect(
			view.getByRole("heading", { name: "Port USB 0-1.1 (fc400000.usb)" }),
		).toBeTruthy();
	});

	it("translates a temporary port on locale switch and isolates only its value", async () => {
		const modem = WIRE.nodes[1];
		if (!modem) throw new Error("missing modem");
		const temporary = {
			...modem,
			key: "1-1",
			controller: null,
			portPath: "1",
			socketKey: "bus1:1",
			path: null,
			scope: "generic" as const,
			nameKey: "network.devices.temporaryPort",
			basicName: "USB 0-1 (bus1)",
		};
		const view = render(DevicesPage, {
			props: { wire: { status: "ok", board: null, nodes: [temporary, modem] } },
		});
		const checkHeading = async (name: string) => {
			const heading = await view.findByRole("heading", { name });
			expect(heading.textContent?.trim()).toBe(name);
			expect(heading.querySelectorAll("bdi")).toHaveLength(1);
			expect(heading.querySelector("bdi")?.textContent).toBe(
				temporary.basicName,
			);
			expect(view.container.textContent).not.toContain(temporary.nameKey);
		};
		await checkHeading("Label may change after reboot: USB 0-1 (bus1)");
		expect(
			view.getByRole("heading", { name: "Port USB 0-1.1 (fc400000.usb)" }),
		).toBeTruthy();
		const previous = getLocale();
		try {
			setLocale("es");
			await checkHeading(
				"La etiqueta puede cambiar al reiniciar: USB 0-1 (bus1)",
			);
		} finally {
			setLocale(previous);
		}
	});

	it("shows the modem's own port in Details without a controller or stable path", async () => {
		const modem = WIRE.nodes[1];
		if (!modem) throw new Error("missing modem");
		const child = {
			...modem,
			key: "1-1.3",
			parentKey: "1-1",
			controller: null,
			path: null,
			portPath: "1.3",
			socketKey: "bus1:1.3",
			scope: "generic" as const,
			nameKey: "network.devices.temporaryPort",
			basicName: "USB 0-1.3 (bus1)",
		};
		const hub = {
			...child,
			key: "1-1",
			parentKey: null,
			kind: "hub" as const,
			product: null,
			portPath: "1",
			socketKey: "bus1:1",
			basicName: "USB 0-1 (bus1)",
		};
		const view = render(DevicesPage, {
			props: { wire: { status: "ok", board: null, nodes: [hub, child] } },
		});
		await fireEvent.click(view.getByRole("button", { name: modemDetails }));
		const panel = view
			.getAllByTestId("device-details")
			.find((el) => !el.hidden);
		expect(panel?.querySelector("dt")?.textContent).toBe("Port");
		expect(panel?.querySelector("dd")?.textContent).toBe("USB 0-1.3");
	});

	it("shows only measured modem details and no demo panels or actions", async () => {
		// A stale snapshot from before the upgrade must not expose the old join.
		const nodes = WIRE.nodes.map((node) => ({
			...node,
			linkId: "lnk_0123456789abcdef",
		}));
		const view = render(DevicesPage, { props: { wire: { ...WIRE, nodes } } });
		await fireEvent.click(view.getByRole("button", { name: modemDetails }));
		const panel = view.getByTestId("device-details");
		expect(panel.textContent).toContain("2c7c:0801");
		expect(panel.textContent).toContain("USB 0-1.1");
		expect(
			Array.from(panel.querySelectorAll("dd"), (el) => el.textContent?.trim()),
		).toEqual(["USB 0-1.1", "fc400000.usb · 1.1", "USB 2 speed", "2c7c:0801"]);
		expect(panel.textContent).not.toContain("Link id");
		expect(panel.textContent).not.toContain("modem mode");
		expect(view.queryByTestId("devices-where")).toBeNull();
		expect(view.queryByTestId("device-events")).toBeNull();
		expect(view.queryByTestId("devices-back")).toBeNull();
		expect(view.queryByTestId("device-open-network")).toBeNull();
		expect(view.queryByText("No serial numbers or addresses.")).toBeNull();
	});

	it("shows a named empty socket, not an unknown device or an invented speed claim", () => {
		const view = render(DevicesPage, {
			props: { wire: WIRE },
		});
		const empty = view.getByTestId("device-empty");
		expect(empty.textContent).toContain("Nothing detected");
		expect(empty.textContent).not.toContain("Other USB device");
		expect(empty.textContent).not.toContain("Unknown device");
		expect(
			view.getAllByText("USB 0-1.1 (fc400000.usb)").length,
		).toBeGreaterThan(0);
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
		expect(view.getByTestId("device-hint").textContent?.trim()).toBe(
			"This capture card can use USB 3, but it is connected below USB 3 speed.",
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
		for (const toggle of view.getAllByRole("button", { name: modemDetails })) {
			await fireEvent.click(toggle);
		}
		const names = view
			.getAllByRole("button")
			.map(
				(button) =>
					button.getAttribute("aria-label") ?? button.textContent?.trim(),
			);
		expect(names).toEqual([modemDetails]);
	});

	it("keeps host controllers behind the Built in disclosure", () => {
		const view = render(DevicesPage, {
			props: {
				wire: {
					status: "ok",
					board: "Synthetic board",
					nodes: [
						...WIRE.nodes,
						{
							key: "root",
							parentKey: null,
							controller: "fc880000.usb",
							portPath: null,
							socketKey: "fc880000.usb:root",
							speedClass: "usb2",
							side: null,
							rootSpeedClass: "unknown",
							path: null,
							scope: "root",
							nameKey: null,
							basicName: "USB root hub",
							kind: "hub",
							product: "EHCI Host Controller",
							vendorId: "1d6b",
							productId: "0002",
							presence: "present",
							superspeedCapable: false,
						},
						{
							key: "bt",
							parentKey: null,
							controller: "fc800000.usb",
							portPath: "1.3",
							socketKey: "BT",
							speedClass: "full",
							side: null,
							rootSpeedClass: "usb2",
							path: "platform-fc800000.usb-usb-0:1.3",
							scope: "built-in",
							nameKey: "network.bluetooth.title",
							basicName: "USB 0-1.3 (fc800000.usb)",
							kind: "other",
							product: "Bluetooth Radio",
							vendorId: "13d3",
							productId: "3572",
							presence: "present",
							superspeedCapable: false,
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
			view.getAllByRole("button", { name: modemDetails }).length,
		).toBeGreaterThan(0);
		expect(internals.textContent).toContain("EHCI Host Controller");
		expect(internals.textContent).toContain("fc880000.usb");
		expect(view.getByText("USB 0-1.1 (fc400000.usb)")).toBeTruthy();
	});

	it("names each Details toggle and exposes whether its row is open", async () => {
		const view = render(DevicesPage, {
			props: { wire: WIRE },
		});
		const toggles = view.getAllByRole("button", { name: modemDetails });
		// The named empty row has no details here; the modem row has one.
		expect(toggles).toHaveLength(1);
		const toggle = toggles[0] as HTMLButtonElement;
		// Icon only: the name comes from the label, not from visible text.
		expect(toggle.textContent?.trim()).toBe("");
		expect(toggle.getAttribute("aria-label")).toBe(modemDetails);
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
			board: "Synthetic board",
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
					nameKey: null,
					basicName: "USB 0-1.1 (fc400000.usb)",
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
			nameKey: null,
			basicName: "USB 0-1 (fc880000.usb)",
		};
		const view = render(DevicesPage, {
			props: { wire: { ...WIRE, nodes: [modem, second] } },
		});
		const buttons = view.getAllByRole("button", { name: modemDetails });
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
		expect(view.queryByText("USB 0-1 (fc880000.usb)")).toBeNull();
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
			wire: { status: "unavailable", board: null, nodes: [] },
		});
		expect(view.getByTestId("devices-unavailable")).toBeTruthy();
		expect(view.queryByTestId("devices-ports")).toBeNull();
	});

	it("says when the box could not read its USB devices", () => {
		const view = render(DevicesPage, {
			props: {
				wire: { status: "unavailable", board: null, nodes: [] },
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
