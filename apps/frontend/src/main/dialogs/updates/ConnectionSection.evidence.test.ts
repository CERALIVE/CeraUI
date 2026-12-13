// @vitest-environment jsdom
import type { UpdateTransportSummary } from "@ceraui/rpc/schemas";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, expect, it } from "vitest";
import { createLinkNameProjection } from "$lib/helpers/link-names";
import ConnectionSection from "./ConnectionSection.svelte";
import PackagesSummary from "./PackagesSummary.svelte";

afterEach(cleanup);

it.each(["connection", "failed APT"] as const)(
	"%s labels retained paths without taking over wired or cellular names",
	async (surface) => {
		const radio = { conn: "", hw: "", saved: {} };
		const { wifiRadioLabel } = createLinkNameProjection()({
			wifi: {
				"8": { ...radio, ifname: "eth8" },
				"9": { ...radio, ifname: "eth9" },
			},
		});
		const transport: UpdateTransportSummary = {
			profile: "apt",
			checkedAt: 1000,
			status: "none",
			selected: null,
			findings: (
				[
					["wlP2p33s0", "wifi"],
					["eth9", "ethernet"],
					["eth8", "cellular"],
				] as const
			).map(([ifname, kind]) => ({
				ifname,
				kind,
				family: 4,
				metered: kind === "cellular",
				healthy: false,
				captive: false,
				states: ["blocked"],
				hosts: [{ host: "deb.debian.org", state: "blocked" }],
			})),
		};
		if (surface === "connection")
			render(ConnectionSection, { transport, wifiRadioLabel });
		else
			render(PackagesSummary, {
				updateState: { kind: "check_failed", reason: "repos_unreachable" },
				aptTransport: transport,
				wifiRadioLabel,
			});
		const rows = screen.getAllByTestId(
			surface === "connection"
				? "update-connection-finding"
				: "update-check-what-failed",
		);
		const [wifi, wired, cell] = rows;
		expect(rows).toHaveLength(3);
		const details = wifi?.querySelector("details");
		expect(details?.open).toBe(false);
		const visible = [...(wifi?.childNodes ?? [])]
			.filter((node) => node !== details)
			.map((node) => node.textContent)
			.join("")
			.trim();
		expect(visible).toMatch(/^Wi-Fi\b/);
		expect(visible).not.toContain("wlP2p33s0");
		expect(wired?.textContent).toContain("eth9");
		expect(cell?.textContent).toContain("eth8");
		expect(wired?.querySelector("details")).toBeNull();
		expect(cell?.querySelector("details")).toBeNull();
		if (!details) throw new Error("Wi-Fi path lacks Details");
		await fireEvent.click(details.querySelector("summary") as HTMLElement);
		expect(details.open).toBe(true);
		expect(details.querySelector("bdi")?.textContent).toBe("wlP2p33s0");
	},
);

it("renders each failing host with its localized state and LTR identity", () => {
	render(ConnectionSection, {
		transport: {
			profile: "apt",
			checkedAt: 1000,
			status: "none",
			selected: null,
			findings: [
				{
					ifname: "wwan0",
					kind: "cellular",
					family: 4,
					metered: true,
					healthy: false,
					captive: false,
					states: ["blocked", "dns-failed"],
					hosts: [
						{ host: "deb.debian.org", state: "blocked" },
						{ host: "apt.ceralive.tv", state: "dns-failed" },
					],
				},
			],
		},
	});
	const hosts = screen.getAllByTestId("update-connection-host");
	expect(hosts.map((host) => host.textContent?.trim())).toEqual([
		"deb.debian.org: No answer (timed out or blocked)",
		"apt.ceralive.tv: Name lookup failed",
	]);
	expect(hosts[0]?.querySelector('[dir="ltr"]')?.textContent).toContain(
		"deb.debian.org",
	);
});

it("missing memory-only history says not known, never no download happened", () => {
	// Given no retained history, when rendered, then historical absence is unknown.
	render(ConnectionSection, { transport: null });
	expect(screen.getByTestId("update-connection-none").textContent).toContain(
		"not known",
	);
});

it.each([true, false, null])(
	"cost %s preserves the device evidence",
	(metered) => {
		// Given unavailable probes and a tri-state cost, when rendered, then no failed reachability is invented.
		const transport: UpdateTransportSummary = {
			profile: "os",
			checkedAt: 1000,
			status: "none",
			selected: null,
			findings: [
				{
					ifname: "eth0",
					family: 4,
					kind: "ethernet",
					healthy: false,
					captive: false,
					metered,
					states: ["probe-unavailable"],
				},
			],
		};
		render(ConnectionSection, { transport });
		expect(
			screen.getByTestId("update-connection-finding").textContent,
		).not.toContain("Not reachable");
		expect(
			screen.getByTestId("update-connection-no-healthy").textContent,
		).toContain("confirmed");
		if (metered === null)
			expect(
				screen.getByTestId("update-connection-finding").textContent,
			).toContain("Cost unknown");
	},
);

it("positive failed probe still reports not reachable", () => {
	// Given a failed route probe, when rendered, then report its actual negative verdict.
	render(ConnectionSection, {
		transport: {
			profile: "os",
			checkedAt: 1000,
			status: "none",
			selected: null,
			findings: [
				{
					ifname: "eth0",
					family: 4,
					kind: "ethernet",
					healthy: false,
					captive: false,
					metered: false,
					states: ["no-route"],
				},
			],
		},
	});
	expect(screen.getByTestId("update-connection-finding").textContent).toContain(
		"Not reachable",
	);
});

it("a historical selected row never claims live use", () => {
	const finding = {
		ifname: "eth0",
		family: 4 as const,
		kind: "ethernet" as const,
		healthy: true,
		captive: false,
		metered: false,
		states: [],
	};
	render(ConnectionSection, {
		transport: {
			profile: "os",
			checkedAt: 1000,
			status: "selected",
			selected: finding,
			findings: [finding],
		},
	});
	expect(screen.getByTestId("update-connection-finding").textContent).toContain(
		"Selected by this check",
	);
	expect(
		screen.getByTestId("update-connection-finding").textContent,
	).not.toContain("In use");
});
