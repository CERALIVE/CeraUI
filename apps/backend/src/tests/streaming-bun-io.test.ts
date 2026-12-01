/*
 * Task 13 — srtla.ts Bun-native I/O migration, re-pinned against the ADR-003
 * writer.
 *
 * The ips-file bytes are a PARITY CONTRACT: `srtla_send` parses this file, and
 * ADR-003 keeps it BYTE-UNCHANGED so every already-deployed sender and every
 * hand-run invocation still reads it. So the same assertions that pinned the
 * fs.writeFileSync → Bun.write migration now pin the two-file publisher: adding
 * a sidecar must not have moved a single byte of the file beside it.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintLinkId } from "../modules/modems/physical-identity.ts";
import { getNetworkInterfaces } from "../modules/network/network-interfaces.ts";
import { setup } from "../modules/setup.ts";
import type { BondEntry } from "../modules/streaming/bind-map.ts";
import { publishSrtlaBond } from "../modules/streaming/srtla.ts";

let ipsFile: string;
let previousIpsFile: string | undefined;
let previousBindMapFile: string | undefined;

const entries = (...ips: string[]): BondEntry[] =>
	ips.map((ip, index) => ({
		ip,
		iface: `eth${index}`,
		linkId: mintLinkId(`ifname:eth${index}`),
	}));

async function publishEntries(...ips: string[]) {
	const admitted = entries(...ips);
	const interfaces = getNetworkInterfaces();
	const before = admitted.map(
		({ iface }) => [iface, interfaces[iface]] as const,
	);
	for (const { iface, ip } of admitted) {
		interfaces[iface] = { ip, enabled: true, error: 0, tp: 0, txb: 0, rxb: 0 };
	}
	try {
		return await publishSrtlaBond(admitted);
	} finally {
		for (const [iface, old] of before) {
			if (old) interfaces[iface] = old;
			else delete interfaces[iface];
		}
	}
}

describe("srtla ips-file writer (Task 13 Bun.write migration)", () => {
	beforeEach(() => {
		const dir = mkdtempSync(join(tmpdir(), "srtla-ips-test-"));
		ipsFile = join(dir, "ips");
		previousIpsFile = setup.ips_file;
		previousBindMapFile = setup.bind_map_file;
		setup.ips_file = ipsFile;
		setup.bind_map_file = join(dir, "bind-map.json");
	});

	afterEach(() => {
		setup.ips_file = previousIpsFile;
		setup.bind_map_file = previousBindMapFile;
	});

	it("writes byte-identical content vs pre-migration fs.writeFileSync", async () => {
		const addresses = ["192.168.1.1", "192.168.1.2", "10.0.0.5"];
		const list = addresses.join("\n");

		const dir = mkdtempSync(join(tmpdir(), "srtla-ips-"));
		const refPath = join(dir, "ref_ips");
		writeFileSync(refPath, list);
		const refBytes = new Uint8Array(await Bun.file(refPath).arrayBuffer());

		await publishEntries(...addresses);
		const outBytes = new Uint8Array(await Bun.file(ipsFile).arrayBuffer());

		expect(outBytes).toEqual(refBytes);
		expect(new TextDecoder().decode(outBytes)).toBe(
			"192.168.1.1\n192.168.1.2\n10.0.0.5",
		);
	});

	it("preserves exact format: newline-joined, no trailing newline", async () => {
		await publishEntries("1.2.3.4");
		expect(await Bun.file(ipsFile).text()).toBe("1.2.3.4");

		await publishEntries("1.1.1.1", "2.2.2.2");
		expect(await Bun.file(ipsFile).text()).toBe("1.1.1.1\n2.2.2.2");
	});

	it("writes an empty file for an empty address list", async () => {
		await publishSrtlaBond([]);
		expect(await Bun.file(ipsFile).text()).toBe("");
	});
});
