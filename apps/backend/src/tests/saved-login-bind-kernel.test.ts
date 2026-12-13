/*
 * #731 on the real kernel with the real curl: a twin that takes the dongle's
 * interface name after CeraUI's last check must not receive the saved login.
 *
 * Each dongle is a veth whose peer sits in its own router namespace at the
 * twins' shared 192.168.8.1; the closed port answers with a reset, so curl
 * returns at once. nft counts the login's packets per interface INDEX, fixed
 * when the rules load, so the oracle does not depend on the names it judges.
 */
import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../helpers/run.ts";
import {
	defaultCredentialVerifyDeps,
	defaultRouterLoginPort,
	verifyModemCredential,
} from "../modules/modems/modem-credential-verify.ts";
import { resolvePhysicalDevice } from "../modules/modems/physical-identity.ts";
import * as lifetime from "../modules/network/netdev-lifetime.ts";
import { defaultRouterAdminProbeDeps } from "../modules/network/router-cellular-admin.ts";
import {
	inNamespace,
	isKernelChild,
	kernelReceipt,
	preflight,
} from "./helpers/kernel-namespace.ts";
import { runTestCommand } from "./helpers/run-test-command.ts";
import suites from "./kernel-suites.json";

const file = import.meta.filename;
const child = isKernelChild(file);
const probe = child ? { ok: true, detail: "" } : await preflight();
const receipts: string[] = [];

const LOGIN_URL = "http://192.168.8.1/api/user/login";
const SESSION =
	"<response><SesInfo>SessionID=fixture</SesInfo><TokInfo>fixture-token</TokInfo></response>";
const STATE =
	"<response><State>-1</State><password_type>4</password_type></response>";

async function ifindex(name: string): Promise<number> {
	const [link] = JSON.parse(await run("ip", ["-j", "link", "show", name]));
	return link.ifindex;
}

async function altnames(name: string): Promise<readonly string[]> {
	const [link] = JSON.parse(await run("ip", ["-j", "link", "show", name]));
	return link.altnames ?? [];
}

async function readUntil(
	stream: ReadableStream<Uint8Array>,
	marker: string,
): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let seen = "";
	try {
		while (!seen.includes(marker)) {
			const chunk = await reader.read();
			if (chunk.done)
				throw new Error(`router namespace ended before ${marker}`);
			seen += decoder.decode(chunk.value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
}

async function dongle(name: string, peer: string): Promise<number> {
	await run("ip", ["link", "add", name, "type", "veth", "peer", "name", peer]);
	const router = Bun.spawn(
		[
			"unshare",
			"-n",
			"sh",
			"-c",
			`echo NS; read -r _; ip link set lo up; ip addr add 192.168.8.1/24 dev ${peer}; ip link set ${peer} up; echo READY; exec cat`,
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "inherit" },
	);
	await readUntil(router.stdout, "NS\n");
	await run("ip", ["link", "set", peer, "netns", String(router.pid)]);
	router.stdin.write("go\n");
	await router.stdin.flush();
	await readUntil(router.stdout, "READY\n");
	await run("ip", ["addr", "add", "192.168.8.100/24", "dev", name]);
	await run("ip", ["link", "set", name, "up"]);
	return ifindex(name);
}

async function rename(from: string, to: string): Promise<void> {
	await run("ip", ["link", "set", from, "down"]);
	await run("ip", ["link", "set", from, "name", to]);
	await run("ip", ["link", "set", to, "up"]);
}

async function twins(): Promise<number> {
	// Twins share one subnet: strict reverse-path filtering drops the second link's replies.
	await run("sysctl", [
		"-w",
		"net.ipv4.conf.all.rp_filter=0",
		"net.ipv4.conf.default.rp_filter=0",
	]);
	const index = await dongle("dongle0", "ra0");
	await dongle("twin0", "rb0");
	await run("nft", ["add", "table", "inet", "login731"]);
	await run("nft", [
		"add",
		"chain",
		"inet",
		"login731",
		"out",
		"{ type filter hook output priority 0; }",
	]);
	for (const [counter, iface] of [
		["dongle", "dongle0"],
		["twin", "twin0"],
	] as const) {
		await run("nft", ["add", "counter", "inet", "login731", counter]);
		await run("nft", [
			"add",
			"rule",
			"inet",
			"login731",
			"out",
			"oif",
			iface,
			"ip",
			"daddr",
			"192.168.8.1",
			"counter",
			"name",
			counter,
		]);
	}
	return index;
}

async function packets(counter: "dongle" | "twin"): Promise<number> {
	const listed = await run("nft", [
		"list",
		"counter",
		"inet",
		"login731",
		counter,
	]);
	return Number(/packets (\d+)/.exec(listed)?.[1]);
}

/** Verify the saved login, with `takeover` run after every backend check. */
function savedLogin(issued: number, takeover: () => Promise<void>) {
	const device = resolvePhysicalDevice({
		ifname: "dongle0",
		idPath: "platform-xhci-hcd.0.auto-usb-0:1.3.1",
		vid: "12d1",
		pid: "14dc",
	});
	return verifyModemCredential("1000", {
		...defaultCredentialVerifyDeps,
		isRealDevice: async () => true,
		resolveTarget: () => ({
			ifname: "dongle0",
			adminUrl: "http://192.168.8.1",
			dialect: "hilink",
			device,
		}),
		readCredential: () => ({ username: "admin", password: "fixture-only-731" }),
		loginPort: { ...defaultRouterLoginPort, detectOpen: async () => "locked" },
		transport: {
			fetchViaInterface: async (_ifname, urls) =>
				urls.map((url) => (url.endsWith("SesTokInfo") ? SESSION : STATE)),
			postViaInterface: async (...request) => {
				await takeover();
				return defaultRouterAdminProbeDeps.postViaInterface(...request);
			},
		},
		// The sysfs witness has its own suite; here it is the dongle's real index.
		lifetimeFence: () =>
			Object.assign(() => true, {
				issued: { ifindex: issued, node: "fixture", present: true },
			}),
	});
}

const HOST_FALLBACK =
	"curl never binds a resolved host when the bind name is gone";

const scenarios: Readonly<Record<string, () => Promise<void>>> = {
	"a second sign-in during a takeover cannot hand the bind name to the twin":
		async () => {
			const issued = await twins();
			let second: Awaited<ReturnType<typeof savedLogin>> | undefined;
			const first = await savedLogin(issued, async () => {
				await run("ip", ["link", "del", "dongle0"]);
				await rename("twin0", "dongle0");
				// Its fence passed while the dongle still held the name (faked above).
				second = await savedLogin(issued, async () => {});
			});
			expect(second).toMatchObject({ success: false, error: "unreachable" });
			expect(first).toMatchObject({ success: false, error: "unreachable" });
			expect(await packets("twin")).toBe(0);
		},
	[HOST_FALLBACK]: async () => {
		const bound = await lifetime.netdevBindName("dongle0", {
			ifindex: await twins(),
		});
		await run("ip", ["link", "del", "dongle0"]);
		await rename("twin0", "dongle0");
		// The resolver now answers the vanished bind name with the twin's address.
		const dir = await mkdtemp(join(tmpdir(), "bind-name-hosts-"));
		try {
			await writeFile(join(dir, "hosts"), `192.168.8.100 ${bound}\n`);
			await writeFile(join(dir, "nsswitch.conf"), "hosts: files\n");
			for (const target of ["hosts", "nsswitch.conf"])
				expect(
					(
						await runTestCommand([
							"mount",
							"--bind",
							join(dir, target),
							`/etc/${target}`,
						])
					).code,
				).toBe(0);
			await expect(
				defaultRouterAdminProbeDeps.postViaInterface(
					bound,
					LOGIN_URL,
					"fixture body",
				),
			).rejects.toThrow("curl exited with code 45");
			expect(await packets("twin")).toBe(0);
			// Control: bound by the plain name, curl binds that address and the twin answers.
			const plain = await runTestCommand([
				"curl",
				"-q",
				"--silent",
				"--interface",
				bound,
				"--max-time",
				"2",
				"--data-raw",
				"fixture body",
				LOGIN_URL,
			]);
			expect(plain.code).toBe(7);
			expect(await packets("twin")).toBeGreaterThan(0);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
	"a name-bound login reaches the twin that took the name": async () => {
		await twins();
		await rename("dongle0", "old0");
		await rename("twin0", "dongle0");
		await expect(
			defaultRouterAdminProbeDeps.postViaInterface(
				"dongle0",
				LOGIN_URL,
				"fixture body",
			),
		).rejects.toThrow("curl exited with code 7");
		expect(await packets("twin")).toBeGreaterThan(0);
		expect(await packets("dongle")).toBe(0);
	},
	"a twin that takes the name after the last check gets nothing": async () => {
		const issued = await twins();
		const outcome = await savedLogin(issued, async () => {
			await rename("dongle0", "old0");
			await rename("twin0", "dongle0");
		});
		expect(outcome).toMatchObject({ success: false, error: "unreachable" });
		expect(await packets("twin")).toBe(0);
		expect(await packets("dongle")).toBeGreaterThan(0);
	},
	"an unplugged dongle's login fails instead of reaching its replacement":
		async () => {
			const issued = await twins();
			const outcome = await savedLogin(issued, async () => {
				await run("ip", ["link", "del", "dongle0"]);
				await rename("twin0", "dongle0");
			});
			expect(outcome).toMatchObject({ success: false, error: "unreachable" });
			expect(await packets("twin")).toBe(0);
		},
	"the bind name is kept once per netdev and refused anywhere else":
		async () => {
			await run("ip", ["link", "add", "dongle0", "type", "dummy"]);
			await run("ip", ["link", "add", "twin0", "type", "dummy"]);
			const index = await ifindex("dongle0");
			const handle = `cera-${index}`;
			for (let login = 0; login < 2; login++)
				expect(
					await lifetime.netdevBindName("dongle0", { ifindex: index }),
				).toBe(handle);
			expect(await altnames("dongle0")).toEqual([handle]);
			// The witnessed ifindex is gone and another netdev holds the name.
			await expect(
				lifetime.netdevBindName("twin0", { ifindex: index + 100 }),
			).rejects.toThrow(`cera-${index + 100}`);
			// A stale handle on another netdev is never trusted.
			await run("ip", ["link", "add", "dongle1", "type", "dummy"]);
			const fresh = await ifindex("dongle1");
			await run("ip", [
				"link",
				"property",
				"add",
				"dev",
				"twin0",
				"altname",
				`cera-${fresh}`,
			]);
			await expect(
				lifetime.netdevBindName("dongle1", { ifindex: fresh }),
			).rejects.toThrow(`cera-${fresh}`);
			expect(await altnames("dongle1")).toEqual([]);
			await expect(
				lifetime.netdevBindName("absent0", { ifindex: 4242 }),
			).rejects.toThrow("cera-4242");
		},
};

for (const [name, scenario] of Object.entries(scenarios)) {
	test(name, async () => {
		expect(probe.ok, probe.detail).toBe(true);
		if (!child) {
			await inNamespace(file, name, { mount: name === HOST_FALLBACK });
			receipts.push(name);
			return;
		}
		await scenario();
		console.log(kernelReceipt(file, name));
	}, 30_000);
}

if (!child) {
	test("kernel scenario receipt set", () => {
		expect(probe.ok, probe.detail).toBe(true);
		expect([...receipts].sort()).toEqual(
			[...suites["saved-login-bind-kernel.test.ts"]].sort(),
		);
	});
}
