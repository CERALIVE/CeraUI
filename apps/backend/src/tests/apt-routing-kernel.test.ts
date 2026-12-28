import { expect, test } from "bun:test";
import { readlink } from "node:fs/promises";
import {
	checkAptReceipt,
	checkUidMap,
	namespaceArgs,
	probeAptMapping,
} from "./helpers/apt-routing-kernel-probe.ts";
import { kernelReceipt } from "./helpers/kernel-namespace.ts";
import { runTestCommand } from "./helpers/run-test-command.ts";
import suites from "./kernel-suites.json";

const child = process.env.APT_PIN_KERNEL_CHILD;
const mapping = child ? undefined : await probeAptMapping();
const receipts: string[] = [];

const setup = `
set -eu
test "$(readlink /proc/self/ns/net)" != "$APT_PIN_HOST_NETNS"
test "$(id -u)" = 0
ip link set lo up
if [ "$APT_PIN_KERNEL_CHILD" = A2 ]; then exit 0; fi
ip link add eth0 type dummy
ip link set eth0 up
ip addr add 192.0.2.2/24 dev eth0
ip route add default via 192.0.2.1 dev eth0
ip -6 addr add 2001:db8::2/64 dev eth0 nodad
ip -6 route add default via 2001:db8::1 dev eth0
if [ "$APT_PIN_KERNEL_CHILD" = A3 ]; then
  ip link add eth1 type dummy
  ip link set eth1 up
  ip addr add 198.51.100.2/24 dev eth1
  ip route add default via 198.51.100.1 dev eth1 metric 50
fi
`;

test.each(["K0", "K1", "K2", "K3", "A1", "A2", "A3"])(
	"kernel %s: APT routing lifetime",
	async (name) => {
		const title = `kernel ${name}: APT routing lifetime`;
		const receipt = kernelReceipt(import.meta.path, title);
		// Given one fresh unprivileged user/network namespace per kernel case.
		if (!mapping) {
			expect(child).toBe(name);
			expect(process.env.APT_PIN_HOST_NETNS).toMatch(/^net:\[\d+\]$/);
			expect(await readlink("/proc/self/ns/net")).not.toBe(
				process.env.APT_PIN_HOST_NETNS,
			);
			const outer = Number(process.env.APT_PIN_OUTER);
			const uid = Number(process.env.APT_PIN_UID);
			const map = await Bun.file("/proc/self/uid_map").text();
			checkUidMap(map, { uid, outer });
			if (outer === 100000) expect(map).toMatch(/^\s*1\s+100000\s+65536\s*$/m);
			const configured = await runTestCommand(["bash", "-c", setup]);
			expect(configured.code, configured.stderr).toBe(0);
			if (name.startsWith("A")) {
				const { vanishedDeviceCase } = await import(
					"./helpers/apt-routing-vanished-device-cases.ts"
				);
				await vanishedDeviceCase(name);
			} else {
				const { kernelCase } = await import(
					"./helpers/apt-routing-kernel-cases.ts"
				);
				await kernelCase(name);
			}
			process.stdout.write(`${receipt} ${process.env.APT_PIN_NONCE}\n`);
			return;
		}
		// When the real adapter runs in that namespace, never on host routing.
		const nonce = crypto.randomUUID();
		const proc = Bun.spawn(
			[
				...namespaceArgs(mapping.outer),
				process.execPath,
				"test",
				import.meta.path,
				"-t",
				`^${title}$`,
			],
			{
				cwd: new URL("../..", import.meta.url).pathname,
				env: {
					...process.env,
					APT_PIN_KERNEL_CHILD: name,
					APT_PIN_OUTER: String(mapping.outer),
					APT_PIN_UID: String(mapping.uid),
					APT_PIN_NONCE: nonce,
					APT_PIN_HOST_NETNS: await readlink("/proc/self/ns/net"),
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		process.stdout.write(stdout + stderr);
		// Then the production kernel case succeeds, including its pin/cleanup assertions.
		expect(code).toBe(0);
		checkAptReceipt(stdout, `${receipt} ${nonce}`);
		receipts.push(title);
	},
	30_000,
);

if (!child) {
	test("kernel scenario receipt set", () => {
		expect([...receipts].sort()).toEqual(
			[...suites["apt-routing-kernel.test.ts"]].sort(),
		);
	});
}
