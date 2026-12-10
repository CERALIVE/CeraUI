// allow: SIZE_OK — one fixture owns both ends of the link-drop handshake and its routing assertions.
import { join } from "node:path";
import { prepareUpdateTransportSetup } from "./update-transport-setup.ts";

const [phase, root, address, index] = process.argv.slice(2);
if (!root) throw new Error("fixture root missing");
const releaseSocket = join(root, "release.sock");
const firstBody = "FIRST_UPLINK";
const tail = "_TAIL";
const firstTransferSeconds = 25;

if (phase === "server") {
	if (!address || !index) throw new Error("fixture peer missing");
	let finishResponse: (() => void) | undefined;
	if (index === "0") {
		// This control path stays reachable even when the veth is down.
		Bun.serve({
			unix: releaseSocket,
			fetch: () => {
				if (!finishResponse) return new Response(null, { status: 409 });
				finishResponse();
				finishResponse = undefined;
				return new Response(null, { status: 204 });
			},
		});
	}
	const encoder = new TextEncoder();
	Bun.serve({
		hostname: address,
		port: 8088,
		idleTimeout: 0,
		fetch: () => {
			if (index === "1") return new Response("SECOND_UPLINK");
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(encoder.encode(firstBody));
						finishResponse = () => {
							controller.enqueue(encoder.encode(tail));
							controller.close();
						};
					},
					cancel() {
						finishResponse = undefined;
					},
				}),
				{
					headers: { "Content-Length": String(firstBody.length + tail.length) },
				},
			);
		},
	});
	await Bun.sleep(120_000);
} else if (phase === "client") {
	const file = join(root, "update-capabilities.json");
	const uid = 42042;
	await Bun.write(
		file,
		JSON.stringify({
			schema: 1,
			features: ["apt-all-packages", "transport-uidrange"],
			apt_uid: uid,
			ota_uid: 42043,
		}),
	);
	await prepareUpdateTransportSetup(root);
	const { spawnWithTimeout } = await import("../../helpers/spawn-policy.ts");
	const { readUpdateCapabilityFile } = await import(
		"../../modules/system/update-capabilities.ts"
	);
	const { rankTransports } = await import(
		"../../modules/system/update-transport/core.ts"
	);
	const {
		createUpdatePinController,
		UPDATE_TRANSPORT_TABLE_BASE,
		UpdateTransferError,
	} = await import("../../modules/system/update-transport/pin.ts");
	const ip = async (args: string[]): Promise<string> => {
		const result = await spawnWithTimeout(["ip", ...args], {
			timeoutMs: 5_000,
		});
		if (result.exitCode !== 0)
			throw new Error(`ip ${args.join(" ")} failed: ${result.stderr}`);
		return result.stdout;
	};
	const rules = async (label: string): Promise<void> => {
		process.stdout.write(
			`${label} IPv4 rules:\n${await ip(["rule", "show"])}${label} IPv6 rules:\n${await ip(["-6", "rule", "show"])}`,
		);
	};
	const controller = createUpdatePinController({
		readCapabilities: () => readUpdateCapabilityFile(file),
	});
	await controller.sweep();
	const chosen = rankTransports(
		["eth0", "eth1"].map((ifname, rank) => ({
			candidate: { ifname, kind: "ethernet" as const, metered: rank === 1 },
			family: 4 as const,
			hosts: [{ host: "fixture", state: "clear" as const, latencyMs: rank }],
		})),
	);
	const attempts: string[] = [];
	const curl = (destination: string, seconds: number, ...flags: string[]) => [
		"setpriv",
		"--reuid",
		String(uid),
		"--regid",
		String(uid),
		"--clear-groups",
		"curl",
		"--disable",
		"--noproxy",
		"*",
		"-sS",
		"--no-buffer",
		"--max-time",
		String(seconds),
		...flags,
		`http://${destination}:8088/`,
	];
	const result = await controller.run(
		"apt",
		chosen,
		async ({ candidate }, flags) => {
			attempts.push(candidate.ifname);
			if (flags.join(" ") !== "-o Acquire::ForceIPv4=true")
				throw new Error("apt family flag missing");
			await rules(`DURING_${candidate.ifname}`);
			const first = candidate.ifname === "eth0";
			const destination = first ? "192.0.2.2" : "198.51.100.2";
			process.stdout.write(
				`UID route: ${await ip(["route", "get", destination, "uid", String(uid)])}`,
			);
			const transferSeconds = first ? firstTransferSeconds : 5;
			const started = performance.now();
			const own = Bun.spawn(curl(destination, transferSeconds), {
				env: process.env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				timeout: (transferSeconds + 5) * 1_000,
				killSignal: "SIGKILL",
			});
			const ready = Promise.withResolvers<boolean>();
			const body = (async () => {
				let text = "";
				for await (const chunk of own.stdout.pipeThrough(
					new TextDecoderStream(),
				)) {
					text += chunk;
					if (text.includes(firstBody)) ready.resolve(true);
				}
				return text;
			})().finally(() => ready.resolve(false));
			const settled = Promise.allSettled([
				own.exited,
				body,
				new Response(own.stderr).text(),
			]);
			let failure: { readonly cause: unknown } | undefined;
			try {
				if (first) {
					if (!(await ready.promise))
						throw new Error("first uplink never began transfer");
					const other = await spawnWithTimeout(
						curl("198.51.100.2", 2, "--connect-timeout", "1"),
						{ timeoutMs: 3_000 },
					);
					if (other.exitCode === 0)
						throw new Error(`unpinned uplink leaked to UID: ${other.stdout}`);
					process.stdout.write("OTHER_UPLINK_UNREACHABLE=PASS\n");
					await ip(["link", "set", "eth0", "down"]);
					if (await ip(["-o", "link", "show", "dev", "eth0", "up"]))
						throw new Error("eth0 is still up after link drop");
					if (own.exitCode !== null || own.signalCode !== null)
						throw new Error(
							"first uplink transfer ended before link-down was confirmed",
						);

					const release = await fetch("http://localhost/release", {
						unix: releaseSocket,
						method: "POST",
						signal: AbortSignal.timeout(5_000),
					});
					if (release.status !== 204)
						throw new Error(
							`first uplink peer did not release its tail: HTTP ${release.status}`,
						);
					// A healthy socket must have time to receive the released tail.
					if (performance.now() - started >= (transferSeconds - 3) * 1_000)
						throw new Error(
							"too little transfer time left after releasing the tail",
						);

					const afterDrop = await spawnWithTimeout(
						["ip", "route", "get", "198.51.100.2", "uid", String(uid)],
						{ timeoutMs: 5_000 },
					);
					if (afterDrop.exitCode === 0)
						throw new Error(
							`main table leaked after link loss: ${afterDrop.stdout}`,
						);
					process.stdout.write("NO_FALLTHROUGH_AFTER_LINK_DROP=PASS\n");
				}
			} catch (cause) {
				failure = { cause };
				own.kill("SIGKILL");
			}
			const [exit, stdout, stderr] = await settled;
			if (exit.status === "rejected") throw exit.reason;
			if (stdout.status === "rejected") throw stdout.reason;
			if (stderr.status === "rejected") throw stderr.reason;
			const details = `curl=${exit.value} stdout=${JSON.stringify(stdout.value)} stderr=${stderr.value}`;
			if (failure)
				throw new Error(`${String(failure.cause)}: ${details}`, failure);
			if (own.signalCode !== null)
				throw new Error(`curl terminated by ${own.signalCode}: ${details}`);
			if (first && (stdout.value !== firstBody || exit.value === 0))
				throw new Error(
					`first uplink did not stop at the initial bytes: ${details}`,
				);
			if (exit.value !== 0) throw new UpdateTransferError("blocked");
			return stdout.value;
		},
	);
	if (
		result !== "SECOND_UPLINK" ||
		attempts.join(",") !== "eth0,eth1" ||
		!controller.unhealthyUntil("eth0", 4)
	)
		throw new Error(`failover mismatch: ${result} ${attempts}`);
	process.stdout.write("MID_TRANSFER_FAILOVER=PASS\n");
	await rules("AFTER_TRANSACTION");
	if (
		(await ip(["rule", "show"])).includes("120:") ||
		(await ip(["-6", "rule", "show"])).includes("120:")
	)
		throw new Error("transaction leaked rules");
	process.stdout.write("NO_LEAKED_RULES=PASS\n");
	// Simulate SIGKILL after rule installation: no finally is run for these rules.
	await ip([
		"route",
		"add",
		"default",
		"via",
		"198.51.100.2",
		"dev",
		"eth1",
		"table",
		String(UPDATE_TRANSPORT_TABLE_BASE),
	]);
	await ip([
		"rule",
		"add",
		"priority",
		"120",
		"uidrange",
		`${uid}-${uid}`,
		"lookup",
		String(UPDATE_TRANSPORT_TABLE_BASE),
	]);
	await ip([
		"-6",
		"rule",
		"add",
		"priority",
		"120",
		"uidrange",
		`${uid}-${uid}`,
		"prohibit",
	]);
	await rules("CRASH_LEFTOVERS");
	await controller.sweep();
	await rules("AFTER_STARTUP_SWEEP");
	if (
		(await ip(["rule", "show"])).includes("120:") ||
		(await ip(["-6", "rule", "show"])).includes("120:") ||
		(
			await ip(["route", "show", "table", String(UPDATE_TRANSPORT_TABLE_BASE)])
		).trim()
	)
		throw new Error("sweep left stale routing state");
	process.stdout.write("CRASH_RECOVERY_SWEEP=PASS\n");
} else throw new Error("unknown fixture phase");
