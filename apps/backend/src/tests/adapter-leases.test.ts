import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
	mkdtempSync,
	readdirSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as fileHandles from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SenderStats } from "@ceraui/srtla-send/control";

import { mintLinkId } from "../modules/modems/physical-identity.ts";
import { netdevPresence } from "../modules/network/netdev-lifetime.ts";
import { getNetworkInterfaces } from "../modules/network/network-interfaces.ts";
import { setup } from "../modules/setup.ts";
import {
	bindAdapterLeasesToSender,
	captureAdapterLeases,
	closeAdapterLeases,
	confirmAdapterLeases,
	HeldAdapter,
	PublicationLeases,
	setAdapterKindResolverForTest,
	setAdapterProcDirForTest,
	wireLinkPresentation,
} from "../modules/streaming/adapter-leases.ts";
import { resetBindMapWriter } from "../modules/streaming/bind-map-writer.ts";
import {
	publishSrtlaBond,
	resetPublishedBond,
} from "../modules/streaming/srtla.ts";

const PID = 4242;
const lo = statSync("/proc/thread-self/net/dev_snmp6/lo", { bigint: true });
const proof = (birth_map: string, overrides: Record<string, string> = {}) => ({
	generation: "1",
	dev: String(lo.dev),
	inode: String(lo.ino),
	ifindex: "1",
	birth_map,
	...overrides,
});
const row = (birth_map: string, overrides: Record<string, string> = {}) => ({
	link_id: "lnk_a",
	iface: "lo",
	bind_observation: proof(birth_map, overrides),
});
const stats = (
	link: ReturnType<typeof row>,
	senderPid: number | null = PID,
): SenderStats => ({
	mode: "enhanced",
	...(senderPid === null ? {} : { sender_pid: senderPid }),
	links: [
		{
			conn_id: 0,
			iface: link.iface,
			link_id: link.link_id,
			bind_observation: link.bind_observation,
			connected: true,
			timed_out: false,
			window: 1,
			in_flight: 0,
			rtt_ms: 1,
			nak_count: 0,
			bitrate_bytes_per_sec: 0,
			base_score: 1,
			quality_multiplier: 1,
		},
	],
});
const entries = [{ ip: "127.0.0.1", iface: "lo", linkId: "lnk_a" }];

async function launched(generation = 1): Promise<void> {
	setAdapterKindResolverForTest(() => "wifi");
	await captureAdapterLeases(generation, entries);
	bindAdapterLeasesToSender(PID);
}

async function withAdapterFiles(
	count: number,
	check: (
		owner: PublicationLeases,
		files: readonly fileHandles.FileHandle[],
		replug: () => ReturnType<typeof row>,
	) => Promise<void>,
) {
	const dir = mkdtempSync(join(tmpdir(), "adapter-capacity-"));
	const path = join(dir, "lo");
	const files: fileHandles.FileHandle[] = [];
	const owner = new PublicationLeases();
	const open = fileHandles.open;
	try {
		writeFileSync(path, "");
		setAdapterProcDirForTest(dir);
		using opened = spyOn(fileHandles, "open").mockImplementation(
			async (...args) => {
				const file = await open(...args);
				if (args[0] === path) files.push(file);
				return file;
			},
		);
		await owner.prepare(
			1n,
			Array.from({ length: count }, (_, i) => ({
				iface: "lo",
				linkId: i === 0 ? "lnk_a" : mintLinkId(`fixture:${i}`),
			})),
		);
		expect(files).toHaveLength(count);
		let generation = 1;
		await check(owner, files, () => {
			writeFileSync(`${path}.new`, "");
			renameSync(`${path}.new`, path);
			const node = statSync(path, { bigint: true });
			return row("1", {
				dev: String(node.dev),
				inode: String(node.ino),
				generation: String(++generation),
			});
		});
		await owner.close();
		const attempts = opened.mock.calls.filter(([target]) => target === path);
		expect(attempts).toHaveLength(17);
		for (const file of files) expect(file.fd).toBe(-1);
	} finally {
		setAdapterProcDirForTest(null);
		rmSync(dir, { recursive: true, force: true });
		const remaining = files.filter((file) => file.fd >= 0);
		await Promise.all(remaining.map((file) => file.close()));
	}
}

afterEach(async () => {
	await closeAdapterLeases();
	setAdapterKindResolverForTest(null);
	setAdapterProcDirForTest(null);
	mock.restore();
});

describe("adapter leases", () => {
	test("a held adapter confirmed by the launched sender yields its class", async () => {
		await launched();
		const live = row("1");
		expect(wireLinkPresentation(live, false).verified_kind).toBeUndefined();
		await confirmAdapterLeases([live], async () => stats(live));
		expect(wireLinkPresentation(live, false).verified_kind).toBe("wifi");
	});

	test("does not publish a class read while its confirmed holder disappears", async () => {
		const dir = mkdtempSync(join(tmpdir(), "adapter-class-read-"));
		const entry = join(dir, "lo");
		try {
			writeFileSync(entry, "");
			setAdapterProcDirForTest(dir);
			await launched();
			const node = statSync(entry, { bigint: true });
			const live = row("1", { dev: String(node.dev), inode: String(node.ino) });
			await confirmAdapterLeases([live], async () => stats(live));
			expect(wireLinkPresentation(live, false).verified_kind).toBe("wifi");

			setAdapterKindResolverForTest(() => {
				renameSync(entry, `${entry}.retired`);
				writeFileSync(entry, "");
				return "ethernet";
			});
			expect(wireLinkPresentation(live, false).verified_kind).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a reply from another sender, a missing reply or a changed proof confirms nothing", async () => {
		await launched();
		const live = row("1");
		await confirmAdapterLeases([live], async () => stats(live, PID + 1));
		await confirmAdapterLeases([live], async () => stats(live, null));
		await confirmAdapterLeases([live], async () => null);
		await confirmAdapterLeases([live], async () => {
			throw new Error("control socket closed");
		});
		await confirmAdapterLeases([live], async () =>
			stats(row("1", { generation: "2" })),
		);
		expect(wireLinkPresentation(live, false).verified_kind).toBeUndefined();
		// The same row recovers on the next attempt; nothing was latched.
		await confirmAdapterLeases([live], async () => stats(live));
		expect(wireLinkPresentation(live, false).verified_kind).toBe("wifi");
	});

	test("without a launched sender or a control client the class stays unknown", async () => {
		setAdapterKindResolverForTest(() => "wifi");
		await captureAdapterLeases(1, entries);
		const live = row("1");
		await confirmAdapterLeases([live], async () => stats(live));
		bindAdapterLeasesToSender(PID);
		await confirmAdapterLeases([live], undefined);
		expect(wireLinkPresentation(live, false).verified_kind).toBeUndefined();
	});

	test("a later or refused map keeps the incumbent socket's proof", async () => {
		await launched(1);
		await captureAdapterLeases(2, entries);
		await captureAdapterLeases(3, entries);
		const incumbent = row("1");
		await confirmAdapterLeases([incumbent], async () => stats(incumbent));
		expect(wireLinkPresentation(incumbent, false).verified_kind).toBe("wifi");
		// A socket born under the newest map is covered by the same holder.
		const rebuilt = row("3", { generation: "2" });
		await confirmAdapterLeases([rebuilt], async () => stats(rebuilt));
		expect(wireLinkPresentation(rebuilt, false).verified_kind).toBe("wifi");
	});

	test("a birth map this session never held is not confirmable", async () => {
		await launched(5);
		for (const birth of ["4", "6"]) {
			const unheld = row(birth);
			await confirmAdapterLeases([unheld], async () => stats(unheld));
			expect(wireLinkPresentation(unheld, false).verified_kind).toBeUndefined();
		}
		// A reissued earlier generation cannot acquire a holder after the fact.
		await captureAdapterLeases(4, entries);
		const late = row("4");
		await confirmAdapterLeases([late], async () => stats(late));
		expect(wireLinkPresentation(late, false).verified_kind).toBeUndefined();
	});

	test("a proof that names another inode or interface is rejected", async () => {
		await launched();
		for (const other of [
			row("1", { inode: String(lo.ino + 1n) }),
			row("1", { ifindex: "2" }),
			{ ...row("1"), iface: "eth0" },
		]) {
			await confirmAdapterLeases([other], async () => stats(other));
			expect(wireLinkPresentation(other, false).verified_kind).toBeUndefined();
		}
	});

	test("a replugged adapter is relabelled only when its interface number matches the proof", async () => {
		const dir = mkdtempSync(join(tmpdir(), "adapters-"));
		const entry = join(dir, "wlan9");
		writeFileSync(entry, "");
		let index = 7;
		spyOn(netdevPresence, "ifindex").mockImplementation(() => index);
		setAdapterProcDirForTest(dir);
		setAdapterKindResolverForTest(() => "wifi");
		// What the sender reports for a socket bound to the entry that is live now.
		const bound = (ifindex: number, generation: string, birth_map = "1") => {
			const node = statSync(entry, { bigint: true });
			return {
				link_id: "lnk_a",
				iface: "wlan9",
				bind_observation: {
					generation,
					dev: String(node.dev),
					inode: String(node.ino),
					ifindex: String(ifindex),
					birth_map,
				},
			};
		};
		try {
			await captureAdapterLeases(1, [
				{ ip: "10.0.0.9", iface: "wlan9", linkId: "lnk_a" },
			]);
			bindAdapterLeasesToSender(PID);
			const original = bound(7, "1");
			await confirmAdapterLeases([original], async () => stats(original));
			expect(wireLinkPresentation(original, false).verified_kind).toBe("wifi");

			// Replugged: a new entry and number while the old holder is still open.
			writeFileSync(`${entry}.new`, "");
			renameSync(`${entry}.new`, entry);
			index = 9;
			expect(wireLinkPresentation(original, false).verified_kind).toBeNull();

			for (const refused of [bound(7, "2"), bound(9, "2", "5")]) {
				await confirmAdapterLeases([refused], async () => stats(refused));
				expect(wireLinkPresentation(refused, false).verified_kind).toBeNull();
			}

			// The sender rebuilt the socket in place, keeping its birth map.
			const rebuilt = bound(9, "2");
			await confirmAdapterLeases([rebuilt], async () => stats(rebuilt));
			expect(wireLinkPresentation(rebuilt, false).verified_kind).toBe("wifi");
			expect(wireLinkPresentation(original, false).verified_kind).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an unclassifiable adapter stays unknown", async () => {
		await launched();
		setAdapterKindResolverForTest(() => "other");
		const live = row("1");
		await confirmAdapterLeases([live], async () => stats(live));
		expect(wireLinkPresentation(live, false).verified_kind).toBeUndefined();
	});

	test("a class that settles after confirmation is read, not remembered", async () => {
		await launched();
		const live = row("1");
		await confirmAdapterLeases([live], async () => stats(live));
		// A modem named like a wired adapter, then recognised by the USB scan.
		setAdapterKindResolverForTest(() => "cellular");
		expect(wireLinkPresentation(live, false).verified_kind).toBe("cellular");
	});

	test("a USB adapter the scan has not read yet stays unknown", async () => {
		const dir = mkdtempSync(join(tmpdir(), "adapters-"));
		writeFileSync(join(dir, "eth9"), "");
		spyOn(netdevPresence, "ifindex").mockImplementation(() => 7);
		setAdapterProcDirForTest(dir);
		const netif = getNetworkInterfaces();
		const previous = netif.eth9;
		const usb = {
			ip: "192.0.2.9",
			tp: 0,
			txb: 0,
			enabled: true,
			usb: true,
			error: 0,
		};
		try {
			netif.eth9 = { ...usb } as (typeof netif)[string];
			await captureAdapterLeases(1, [
				{ ip: "192.0.2.9", iface: "eth9", linkId: "lnk_a" },
			]);
			bindAdapterLeasesToSender(PID);
			const node = statSync(join(dir, "eth9"), { bigint: true });
			const live = {
				link_id: "lnk_a",
				iface: "eth9",
				bind_observation: {
					generation: "1",
					dev: String(node.dev),
					inode: String(node.ino),
					ifindex: "7",
					birth_map: "1",
				},
			};
			await confirmAdapterLeases([live], async () => stats(live));
			// The name alone says wired; the scan has not said what this is.
			expect(wireLinkPresentation(live, false).verified_kind).toBeUndefined();
			netif.eth9 = { ...usb, identitySettled: true } as (typeof netif)[string];
			expect(wireLinkPresentation(live, false).verified_kind).toBe("ethernet");
		} finally {
			if (previous) netif.eth9 = previous;
			else delete netif.eth9;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the device says a shown class can no longer be proven", async () => {
		await launched();
		const live = row("1");
		// Never shown: the field stays absent, as with a sender without proof.
		expect(wireLinkPresentation(live, false)).not.toHaveProperty(
			"verified_kind",
		);
		await confirmAdapterLeases([live], async () => stats(live));
		expect(wireLinkPresentation(live, false).verified_kind).toBe("wifi");
		expect(wireLinkPresentation(live, true).verified_kind).toBeNull();
		expect(
			wireLinkPresentation({ link_id: "lnk_a", iface: "lo" }, false)
				.verified_kind,
		).toBeNull();
		await closeAdapterLeases();
		expect(wireLinkPresentation(live, false)).not.toHaveProperty(
			"verified_kind",
		);
	});

	test("a confirmation overtaken by stop does not block the next session", async () => {
		await launched();
		const live = row("1");
		const overtaken = confirmAdapterLeases([live], async () => stats(live));
		await closeAdapterLeases();
		await overtaken;
		await launched();
		await confirmAdapterLeases([live], async () => stats(live));
		expect(wireLinkPresentation(live, false).verified_kind).toBe("wifi");
	});

	test("a link the sender has not listed yet keeps its holder", async () => {
		await launched(1);
		await captureAdapterLeases(2, [
			...entries,
			{ ip: "127.0.0.1", iface: "lo", linkId: "lnk_b" },
		]);
		// A later publication without it, while the sender still reports the first.
		await captureAdapterLeases(3, entries);
		const first = row("1");
		await confirmAdapterLeases([first], async () => stats(first));
		const added = { ...row("2"), link_id: "lnk_b" };
		await confirmAdapterLeases([added], async () => stats(added));
		expect(wireLinkPresentation(added, false).verified_kind).toBe("wifi");
	});

	test("a capture that failed at publication is retried for that publication only", async () => {
		const dir = mkdtempSync(join(tmpdir(), "adapters-"));
		const entry = join(dir, "wlan9");
		spyOn(netdevPresence, "ifindex").mockImplementation(() => 7);
		setAdapterProcDirForTest(dir);
		setAdapterKindResolverForTest(() => "wifi");
		try {
			// The entry is missing, so the capture ahead of the map fails.
			await captureAdapterLeases(3, [
				{ ip: "10.0.0.9", iface: "wlan9", linkId: "lnk_a" },
			]);
			bindAdapterLeasesToSender(PID);
			writeFileSync(entry, "");
			const node = statSync(entry, { bigint: true });
			const bound = (birth_map: string) => ({
				link_id: "lnk_a",
				iface: "wlan9",
				bind_observation: {
					generation: "1",
					dev: String(node.dev),
					inode: String(node.ino),
					ifindex: "7",
					birth_map,
				},
			});
			const older = bound("2");
			await confirmAdapterLeases([older], async () => stats(older));
			expect(wireLinkPresentation(older, false).verified_kind).toBeUndefined();
			const live = bound("3");
			await confirmAdapterLeases([live], async () => stats(live));
			expect(wireLinkPresentation(live, false).verified_kind).toBe("wifi");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("switching a link many times never exhausts the holders", async () => {
		const dir = mkdtempSync(join(tmpdir(), "adapters-"));
		spyOn(netdevPresence, "ifindex").mockImplementation(() => 7);
		setAdapterProcDirForTest(dir);
		setAdapterKindResolverForTest(() => "wifi");
		try {
			for (let generation = 1; generation <= 40; generation++) {
				const iface = `wlan${generation % 2}`;
				writeFileSync(join(dir, iface), "");
				await captureAdapterLeases(generation, [
					{ ip: "10.0.0.9", iface, linkId: "lnk_a" },
				]);
				bindAdapterLeasesToSender(PID);
				const node = statSync(join(dir, iface), { bigint: true });
				const live = {
					link_id: "lnk_a",
					iface,
					bind_observation: {
						generation: String(generation),
						dev: String(node.dev),
						inode: String(node.ino),
						ifindex: "7",
						birth_map: String(generation),
					},
				};
				await confirmAdapterLeases([live], async () => stats(live));
				expect(wireLinkPresentation(live, false).verified_kind).toBe("wifi");
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("refused link changes do not use up the holders", async () => {
		const dir = mkdtempSync(join(tmpdir(), "adapters-"));
		spyOn(netdevPresence, "ifindex").mockImplementation(() => 7);
		setAdapterProcDirForTest(dir);
		setAdapterKindResolverForTest(() => "wifi");
		const link = (n: number, linkId: string) => {
			writeFileSync(join(dir, `wlan${n}`), "");
			return { ip: `10.0.0.${n}`, iface: `wlan${n}`, linkId };
		};
		const first = link(0, "lnk_a");
		const refused = link(1, "lnk_b");
		const added = link(2, "lnk_c");
		const bound = (entry: (typeof entries)[0], birth: number) => {
			const node = statSync(join(dir, entry.iface), { bigint: true });
			return {
				link_id: entry.linkId,
				iface: entry.iface,
				bind_observation: {
					generation: "1",
					dev: String(node.dev),
					inode: String(node.ino),
					ifindex: "7",
					birth_map: String(birth),
				},
			};
		};
		try {
			let generation = 0;
			// The sender keeps refusing the second link, so it never lists it.
			for (let attempt = 0; attempt < 20; attempt++) {
				await captureAdapterLeases(++generation, [first, refused]);
				await captureAdapterLeases(++generation, [first]);
			}
			await captureAdapterLeases(++generation, [first, added]);
			bindAdapterLeasesToSender(PID);
			const live = bound(added, generation);
			const incumbent = bound(first, 1);
			for (const link of [incumbent, live]) {
				await confirmAdapterLeases([incumbent, live], async () => stats(link));
			}
			expect(wireLinkPresentation(incumbent, false).verified_kind).toBe("wifi");
			expect(wireLinkPresentation(live, false).verified_kind).toBe("wifi");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a publication overtaken by Stop opens no holder", async () => {
		const dir = mkdtempSync(join(tmpdir(), "adapters-"));
		writeFileSync(join(dir, "lo"), "");
		setAdapterProcDirForTest(dir);
		const saved = [setup.ips_file, setup.bind_map_file] as const;
		setup.ips_file = join(dir, "ips");
		setup.bind_map_file = join(dir, "map.json");
		try {
			const published = publishSrtlaBond(
				[{ ip: "127.0.0.1", iface: "lo", linkId: mintLinkId("ifname:lo") }],
				() => true,
			);
			await closeAdapterLeases();
			expect((await published).ok).toBe(true);
			const held = readdirSync("/proc/self/fd").filter((fd) => {
				try {
					return readlinkSync(`/proc/self/fd/${fd}`) === join(dir, "lo");
				} catch {
					return false;
				}
			});
			expect(held).toHaveLength(0);
		} finally {
			[setup.ips_file, setup.bind_map_file] = saved;
			resetPublishedBond();
			resetBindMapWriter();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rejected mismatch closes exhaust replacement capacity without trusting a later proof", async () => {
		await withAdapterFiles(15, async (owner, files, replug) => {
			const live = replug();
			const stale = owner.lookup(live);
			const mismatch = row("1", { ...live.bind_observation, ifindex: "2" });
			const fault = new Error("mismatched file still held");
			using close = spyOn(HeldAdapter.prototype, "close")
				.mockRejectedValueOnce(fault)
				.mockRejectedValueOnce(fault);
			await expect(owner.recover(mismatch)).rejects.toBe(fault);
			await expect(owner.recover(mismatch)).rejects.toBe(fault);
			expect(files).toHaveLength(17);
			await owner.recover(live);
			expect(files).toHaveLength(17);
			expect(close).toHaveBeenCalledTimes(2);
			expect(owner.lookup(live)).toBe(stale);
			expect(stale?.matches(live.bind_observation)).toBe(false);
		});
	});

	test("at sixteen holders a live swap succeeds but a missing span cannot use the extra slot", async () => {
		await withAdapterFiles(16, async (owner, files, replug) => {
			await owner.prepare(2n, [{ iface: "lo", linkId: "lnk_extra" }]);
			const live = replug();
			await owner.recover({
				...live,
				bind_observation: { ...live.bind_observation, birth_map: "2" },
				link_id: "lnk_extra",
			});
			expect(files).toHaveLength(16);
			await owner.recover(live);
			expect(files).toHaveLength(17);
			expect(owner.lookup(live)?.matches(live.bind_observation)).toBe(true);
			expect(files[0]?.fd).toBe(-1);
			for (const file of files.slice(1)) {
				expect(file.fd).toBeGreaterThanOrEqual(0);
			}
		});
	});

	test("a failed predecessor close occupies the swap slot until exact retirement succeeds", async () => {
		await withAdapterFiles(16, async (owner, files, replug) => {
			const predecessor = files[0];
			if (!predecessor) throw new Error("missing original file");
			const fault = new Error("predecessor still held");
			using close = spyOn(predecessor, "close")
				.mockRejectedValueOnce(fault)
				.mockRejectedValueOnce(fault);
			const live = replug();
			await expect(owner.recover(live)).rejects.toBe(fault);
			const installed = owner.lookup(live);
			expect(installed?.matches(live.bind_observation)).toBe(true);
			const next = replug();
			await owner.recover(next);
			expect(files).toHaveLength(17);
			expect(owner.lookup(next)).toBe(installed);
			expect(installed?.matches(next.bind_observation)).toBe(false);

			await expect(owner.close()).rejects.toBe(fault);
			expect(predecessor.fd).toBeGreaterThanOrEqual(0);
			for (const file of files.slice(1)) expect(file.fd).toBe(-1);
			await owner.close();
			expect(predecessor.fd).toBe(-1);
			expect(close).toHaveBeenCalledTimes(3);
		});
	});

	test("failed close keeps the original open file, not a same-key replacement, until a verified retry", async () => {
		const dir = mkdtempSync(join(tmpdir(), "adapters-"));
		const path = join(dir, "lo");
		writeFileSync(path, "");
		setAdapterProcDirForTest(dir);
		const holder = await fileHandles.open(path);
		const first = new PublicationLeases();
		const next = new PublicationLeases();
		const rows = [{ iface: "lo", linkId: "lnk_a" }];
		const fault = new Error("still held");
		try {
			using opened = spyOn(fileHandles, "open").mockResolvedValueOnce(holder);
			await first.prepare(1n, rows);
			opened.mockRestore();
			using close = spyOn(holder, "close").mockRejectedValueOnce(fault);
			await expect(first.close()).rejects.toBe(fault);
			expect(holder.fd).toBeGreaterThanOrEqual(0);
			await next.prepare(1n, rows);
			await first.close();
			expect(holder.fd).toBe(-1);
			expect(close).toHaveBeenCalledTimes(2);
			await first.close();
			expect(close).toHaveBeenCalledTimes(2);
			expect(
				readdirSync("/proc/self/fd").filter((fd) => {
					try {
						return readlinkSync(`/proc/self/fd/${fd}`) === path;
					} catch {
						return false;
					}
				}),
			).toHaveLength(1);
		} finally {
			await next.close();
			await holder.close();
			setAdapterProcDirForTest(null);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a late publication close failure survives the serialized capture tail", async () => {
		const owner = new PublicationLeases();
		const pending = Promise.withResolvers<HeldAdapter | undefined>();
		const holder = await HeldAdapter.capture("lo");
		if (!holder) throw new Error("loopback holder unavailable");
		const fault = new Error("late close refused");
		try {
			using capture = spyOn(HeldAdapter, "capture").mockReturnValueOnce(
				pending.promise,
			);
			using close = spyOn(holder, "close").mockRejectedValueOnce(fault);
			const publication = owner.prepare(1n, [{ iface: "lo", linkId: "lnk_a" }]);
			await Promise.resolve();
			expect(capture).toHaveBeenCalledTimes(1);
			const retirement = owner.close();
			pending.resolve(holder);
			await expect(publication).rejects.toBe(fault);
			await expect(retirement).rejects.toBe(fault);
			await owner.close();
			expect(close).toHaveBeenCalledTimes(2);
		} finally {
			await holder.close();
		}
	});

	test("a retired publication cannot re-open an earlier missed key", async () => {
		const owner = new PublicationLeases();
		using capture = spyOn(HeldAdapter, "capture").mockResolvedValueOnce(
			undefined,
		);
		await owner.prepare(1n, [{ iface: "lo", linkId: "lnk_a" }]);
		await owner.close();
		await owner.recover(row("1"));
		expect(capture).toHaveBeenCalledTimes(1);
	});

	test("stopping the session releases the holder and its class", async () => {
		const dir = mkdtempSync(join(tmpdir(), "adapters-"));
		writeFileSync(join(dir, "lo"), "");
		setAdapterProcDirForTest(dir);
		const held = () =>
			readdirSync("/proc/self/fd").filter((fd) => {
				try {
					return readlinkSync(`/proc/self/fd/${fd}`) === join(dir, "lo");
				} catch {
					return false;
				}
			}).length;
		try {
			await launched();
			expect(held()).toBe(1);
			await closeAdapterLeases();
			expect(held()).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
			setAdapterProcDirForTest(null);
		}
		await launched();
		const live = row("1");
		await confirmAdapterLeases([live], async () => stats(live));
		await closeAdapterLeases();
		expect(wireLinkPresentation(live, false).verified_kind).toBeUndefined();
		// A new session cannot reuse the old confirmation for the same proof.
		await launched();
		expect(wireLinkPresentation(live, false).verified_kind).toBeUndefined();
	});

	test("a confirmation that lands after stop is discarded", async () => {
		await launched();
		const live = row("1");
		const reply = Promise.withResolvers<SenderStats>();
		const pending = confirmAdapterLeases([live], () => reply.promise);
		await closeAdapterLeases();
		await launched();
		reply.resolve(stats(live));
		await pending;
		expect(wireLinkPresentation(live, false).verified_kind).toBeUndefined();
	});
});
