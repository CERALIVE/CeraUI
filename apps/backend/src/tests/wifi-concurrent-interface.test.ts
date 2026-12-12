/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.
*/

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { RunTimeoutError } from "../helpers/run.ts";
import * as nm from "../modules/network/network-manager.ts";
import {
	concurrentApIfname,
	ensureConcurrentApInterface,
	isSupportedWifiIfname,
	isWifiPhyWitnessIfname,
	releaseConcurrentApInterface,
	releaseCreatedConcurrentApInterface,
	resetConcurrentInterfaceDepsForTest,
	setConcurrentInterfaceDepsForTest,
	wifiInterfaceReaders,
} from "../modules/wifi/wifi-concurrent-interface.ts";
import { wifiHasLowerIfindexPhySibling } from "../modules/wifi/wifi-interface-creation.ts";
import { iwCreationReceipt } from "./helpers/iw-creation-receipt.ts";
import { mockWifiNameEvidence } from "./helpers/wifi-name-evidence.ts";

afterEach(resetConcurrentInterfaceDepsForTest);
afterEach(() => mock.restore());

describe("supported Wi-Fi interfaces", () => {
	test("accepts a non-wl radio with the kernel's cfg80211 link", () => {
		mockWifiNameEvidence({ ath0: { assignment: "1\n", phy: 0 } });
		expect(isSupportedWifiIfname("ath0")).toBe(true);
	});

	test("rejects an interface without a cfg80211 link, including a wext-only marker", () => {
		spyOn(wifiInterfaceReaders, "pathExists").mockImplementation(
			(path) => path === "/sys/class/net/ath0/wireless",
		);
		expect(isSupportedWifiIfname("ath0")).toBe(false);
		expect(isSupportedWifiIfname("eth0")).toBe(false);
	});

	test("never builds a sysfs path from an unsafe name", () => {
		const readers = mockWifiNameEvidence({});
		expect(isSupportedWifiIfname("../ath0")).toBe(false);
		expect(isSupportedWifiIfname("wl/../eth0")).toBe(false);
		for (const reader of Object.values(readers))
			expect(reader).not.toHaveBeenCalled();
	});

	test.each(["clap-wlan0", "clap-ath0"])(
		"excludes %s even with a cfg80211 link",
		(ifname) => {
			const readers = mockWifiNameEvidence({ [ifname]: { phy: 0 } });
			expect(isSupportedWifiIfname(ifname)).toBe(false);
			for (const reader of Object.values(readers))
				expect(reader).not.toHaveBeenCalled();
		},
	);

	test.each(["wlan0", "wlp1s0", "wlx020000000001", "wlwg0"])(
		"keeps %s as a name candidate",
		(ifname) => {
			const { pathExists } = mockWifiNameEvidence({});
			expect(isSupportedWifiIfname(ifname)).toBe(true);
			expect(pathExists).not.toHaveBeenCalled();
		},
	);

	test.each([
		["mlan0", "1", true],
		["ra0", "2", true],
		["eth9", "1", true],
		["mon0", "3", false],
		["mlan0", undefined, false],
		["mlan0", "", false],
		["mlan0", "7", false],
		["mlan0", "1.5", false],
		["wlan0", "1", true],
		["wlan0mon", "3", false],
	] as const)(
		"%s with assignment %s has candidate admission %s",
		(name, assignment, expected) => {
			const { pathExists, readdir } = mockWifiNameEvidence({
				[name]: { ...(assignment === undefined ? {} : { assignment }), phy: 0 },
			});
			expect(isSupportedWifiIfname(name)).toBe(expected);
			expect(readdir).not.toHaveBeenCalled();
			if (name.startsWith("wl")) expect(pathExists).not.toHaveBeenCalled();
		},
	);

	test.each([
		["radio0", false, false, true],
		["radio0", true, false, false],
		["radio0", false, true, false],
		["wlrenamed", false, false, true],
		["wlrenamed", true, false, false],
		["wlrenamed", false, true, true],
	] as const)(
		"%s rename (lower sibling: %s, unreadable roster: %s) has admission %s",
		(name, lower, unreadable, expected) => {
			const { pathExists } = mockWifiNameEvidence({
				lo: {},
				eth0: unreadable ? { phyError: "EIO" } : {},
				"clap-other": { phy: 0, ifindex: 1 },
				[name]: { assignment: "4", phy: 0, ifindex: 4 },
				...(lower ? { wlan1: { phy: 0, ifindex: 3 } } : {}),
			});
			expect(isSupportedWifiIfname(name)).toBe(expected);
			if (name.startsWith("wl")) expect(pathExists).not.toHaveBeenCalled();
			expect(wifiHasLowerIfindexPhySibling(name)).toBe(
				unreadable ? undefined : lower,
			);
		},
	);
});

test.each([
	["wlan0mon", "3", 0, true],
	["clap-wlan0", "3", 0, true],
	["mlan0", "1", 0, true],
	["mon0", "3", 0, false],
	["eth0", "3", undefined, false],
] as const)(
	"%s (assignment %s, PHY %s) is a Wi-Fi identity witness: %s",
	(name, assignment, phy, expected) => {
		mockWifiNameEvidence({
			[name]: { assignment, ...(phy === undefined ? {} : { phy }) },
		});
		expect(isWifiPhyWitnessIfname(name)).toBe(expected);
	},
);

describe("concurrent AP virtual interface", () => {
	test("uses a deterministic Linux-safe interface name", () => {
		expect(concurrentApIfname("wlan0")).toBe("clap-wlan0");
		expect(
			concurrentApIfname("very-long-wireless-name").length,
		).toBeLessThanOrEqual(15);
	});

	test("refuses an incompatible interface without replacing it", async () => {
		const calls: string[][] = [];
		const targets = new Map([
			["clap-wlan0", { identity: "unrecorded", type: "AP" }],
		]);
		setConcurrentInterfaceDepsForTest(
			async (_command, args) => {
				calls.push(args);
				if (args.at(-1) === "info") {
					const target = targets.get("clap-wlan0");
					if (!target) throw new Error("No fixture interface");
					return `type ${target.type}`;
				}
				if (args.at(-1) === "del") targets.delete("clap-wlan0");
				if (args.includes("add"))
					targets.set("clap-wlan0", { identity: "new", type: "managed" });
				return "";
			},
			async () => true,
		);

		expect(await ensureConcurrentApInterface("wlan0")).toBeUndefined();
		expect(targets).toEqual(
			new Map([["clap-wlan0", { identity: "unrecorded", type: "AP" }]]),
		);
		expect(calls).toEqual([["dev", "clap-wlan0", "info"]]);
	});

	test("does not delete a virtual interface without a creation record", async () => {
		const calls: string[][] = [];
		setConcurrentInterfaceDepsForTest(
			async (_command, args) => {
				calls.push(args);
				return "";
			},
			async () => true,
		);
		await releaseConcurrentApInterface("clap-wlan0");
		expect(calls).toEqual([]);
	});
});

for (const outcome of [
	"early-replacement",
	"early-rename",
	"post-create-read-failure",
	"visibility-failure",
	"success",
] as const) {
	test(`creation-bound cleanup preserves kernel ownership after ${outcome}`, async () => {
		spyOn(nm, "nmDeviceProp").mockResolvedValue(["yes"]);
		const targets = new Map<string, { ifindex: number; wdev: string }>();
		let created = false;
		setConcurrentInterfaceDepsForTest(
			async (bin, args) => {
				if (
					bin === "nmcli" &&
					args.join(" ") === "device set clap-wlan0 autoconnect no"
				)
					return "";
				const entry =
					args[0] === "wdev"
						? [...targets].find(([, value]) => value.wdev === args[1])
						: [...targets].find(([name]) => name === args[1]);
				if (args.includes("add")) {
					targets.set("clap-wlan0", { ifindex: 7, wdev: "0x7" });
					created = true;
					if (outcome === "early-replacement")
						targets.set("clap-wlan0", { ifindex: 99, wdev: "0x99" });
					if (outcome === "early-rename") {
						targets.set("renamed-owned", { ifindex: 7, wdev: "0x7" });
						targets.set("clap-wlan0", { ifindex: 99, wdev: "0x99" });
					}
					return iwCreationReceipt();
				}
				if (args.at(-1) === "info") {
					if (!entry || (created && outcome === "post-create-read-failure"))
						throw new Error("Fixture metadata unavailable");
					return `Interface ${entry[0]}\n ifindex ${entry[1].ifindex}\n wdev ${entry[1].wdev}\n type managed\n`;
				}
				if (args.at(-1) === "del") {
					if (entry) targets.delete(entry[0]);
					return "";
				}
				throw new Error("Unexpected fixture operation");
			},
			async () => outcome === "success" || outcome === "early-rename",
		);
		const target = await ensureConcurrentApInterface("wlan0");
		if (outcome === "success") {
			expect(target).toEqual({
				ifname: "clap-wlan0",
				created: true,
				type: "managed",
			});
			expect(targets).toEqual(
				new Map([["clap-wlan0", { ifindex: 7, wdev: "0x7" }]]),
			);
			if (!target) throw new Error("Missing allocation");
			await releaseCreatedConcurrentApInterface(target);
			await releaseCreatedConcurrentApInterface(target);
			expect(targets).toEqual(new Map());
		} else {
			expect(target).toBeUndefined();
			expect(targets).toEqual(
				outcome === "early-replacement" || outcome === "early-rename"
					? new Map([["clap-wlan0", { ifindex: 99, wdev: "0x99" }]])
					: new Map(),
			);
		}
	});
}

for (const corruption of [
	"absent",
	"query",
	"sequence",
	"name",
	"truncated",
	"duplicate",
]) {
	test(`unattributable creation receipt ${corruption} grants no deletion authority`, async () => {
		const targets = new Map<string, { ifindex: number; wdev: string }>();
		setConcurrentInterfaceDepsForTest(
			async (_bin, args) => {
				if (args.includes("add")) {
					targets.set("clap-wlan0", { ifindex: 7, wdev: "0x7" });
					const receipt = iwCreationReceipt(
						corruption === "name" ? "foreign" : "clap-wlan0",
					);
					if (corruption === "absent") return "";
					if (corruption === "query")
						return receipt.replace(".cmd = 7", ".cmd = 5");
					if (corruption === "sequence")
						return receipt.replace(
							"Received Message:\n",
							"Received Message:\n    .seq = -99\n",
						);
					if (corruption === "truncated") return receipt.slice(0, -50);
					if (corruption === "duplicate")
						return (
							receipt + receipt.slice(receipt.indexOf("-- Debug: Received"))
						);
					return receipt;
				}
				if (args.at(-1) === "del") {
					targets.clear();
					return "";
				}
				throw new Error("Absent fixture interface");
			},
			async () => false,
		);
		expect(await ensureConcurrentApInterface("wlan0")).toBeUndefined();
		expect(targets).toEqual(
			new Map([["clap-wlan0", { ifindex: 7, wdev: "0x7" }]]),
		);
	});
}

test("a creation reply survives command timeout and retains exact cleanup authority", async () => {
	const targets = new Map<string, { ifindex: number; wdev: string }>();
	setConcurrentInterfaceDepsForTest(
		async (_bin, args) => {
			if (args.includes("add")) {
				targets.set("clap-wlan0", { ifindex: 7, wdev: "0x7" });
				throw new RunTimeoutError("fixture creation", "", iwCreationReceipt());
			}
			if (args.at(-1) === "del") {
				const entry = [...targets].find(([, value]) => value.wdev === args[1]);
				if (entry) targets.delete(entry[0]);
				return "";
			}
			throw new Error("No fixture metadata");
		},
		async () => false,
	);
	expect(await ensureConcurrentApInterface("wlan0")).toBeUndefined();
	expect(targets).toEqual(new Map());
});
