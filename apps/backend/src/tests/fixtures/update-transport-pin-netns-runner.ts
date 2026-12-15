// allow: SIZE_OK — one fixture owns both ends of the link-drop handshake and its routing assertions.

import { join } from "node:path";
import type { Socket } from "bun";
import { prepareUpdateTransportSetup } from "./update-transport-setup.ts";

const [phase, root, address, index] = process.argv.slice(2);
if (!root) throw new Error("fixture root missing");
const releaseSocket = join(root, "release.sock");
const firstBody = "FIRST_UPLINK";
const tail = "_TAIL";
const firstTransferSeconds = 25;

type PeerState = {
	request: string;
	pending?: {
		readonly bytes: Uint8Array;
		offset: number;
		readonly done: PromiseWithResolvers<boolean>;
	};
};
type Peer = Socket<PeerState>;

function finishWrite(socket: Peer, accepted: boolean) {
	const pending = socket.data.pending;
	delete socket.data.pending;
	pending?.done.resolve(accepted);
}

function flushWrite(socket: Peer) {
	const pending = socket.data.pending;
	if (!pending) return;
	if (socket.readyState !== 1) {
		finishWrite(socket, false);
		return;
	}
	try {
		const written = socket.write(pending.bytes.subarray(pending.offset));
		if (written < 0) finishWrite(socket, false);
		else {
			pending.offset += written;
			if (pending.offset === pending.bytes.length) finishWrite(socket, true);
		}
	} catch (cause) {
		delete socket.data.pending;
		pending.done.reject(cause);
	}
}

function writePeer(socket: Peer, bytes: Uint8Array): Promise<boolean> {
	if (socket.data.pending) throw new Error("previous peer write is pending");
	const done = Promise.withResolvers<boolean>();
	socket.data.pending = { bytes, offset: 0, done };
	flushWrite(socket);
	return done.promise;
}

function startFirstPeer(hostname: string) {
	const encoder = new TextEncoder();
	const headers = `HTTP/1.1 200 OK\r\nContent-Length: ${firstBody.length + tail.length}\r\nConnection: close\r\n\r\n`;
	let original: Peer | undefined;
	let release: Peer | undefined;
	const disconnect = (socket: Peer) => {
		if (release === socket) release = undefined;
		finishWrite(socket, false);
	};
	Bun.serve({
		unix: releaseSocket,
		fetch: async () => {
			const socket = release;
			release = undefined;
			// A full raw write count proves acceptance into the send buffer, not delivery.
			if (!socket || !(await writePeer(socket, encoder.encode(tail))))
				return new Response(null, { status: 409 });
			return new Response(null, { status: 204 });
		},
	});
	Bun.listen<PeerState>({
		hostname,
		port: 8088,
		socket: {
			open(socket) {
				socket.data = { request: "" };
			},
			async data(socket, bytes) {
				if (original) return;
				socket.data.request += bytes.toString("latin1");
				// The shell's TCP-only readiness probe must not claim the transfer.
				if (!socket.data.request.includes("\r\n\r\n")) return;
				original = socket;
				try {
					if (await writePeer(socket, encoder.encode(headers + firstBody)))
						release = socket;
					else socket.terminate();
				} catch (cause) {
					socket.terminate();
					throw cause;
				}
			},
			drain: flushWrite,
			end: disconnect,
			close: disconnect,
			error: (socket) => {
				disconnect(socket);
				socket.terminate();
			},
		},
	});
}

if (phase === "server") {
	if (!address || !index) throw new Error("fixture peer missing");
	if (index === "0") startFirstPeer(address);
	else {
		Bun.serve({
			hostname: address,
			port: 8088,
			fetch: () => new Response("SECOND_UPLINK"),
		});
	}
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
			const output = { stdout: "", stderr: "" };
			const drain = async (pipe: "stdout" | "stderr") => {
				for await (const chunk of own[pipe].pipeThrough(
					new TextDecoderStream(),
				)) {
					output[pipe] += chunk;
					if (pipe === "stdout" && output.stdout.includes(firstBody))
						ready.resolve(true);
				}
			};
			const settled = Promise.allSettled([
				own.exited,
				drain("stdout").finally(() => ready.resolve(false)),
				drain("stderr"),
			]);
			const failures: unknown[] = [];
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
					// Fail the fixture if the send acknowledgment used up its time reserve.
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
				failures.push(cause);
				try {
					own.kill("SIGKILL");
				} catch (killError) {
					failures.push(
						new Error(`could not kill curl: ${String(killError)}`, {
							cause: killError,
						}),
					);
				}
			}
			const [exit, stdout, stderr] = await settled;
			const details = `curl=${exit.status === "fulfilled" ? exit.value : "unknown"} stdout=${JSON.stringify(output.stdout)} stderr=${output.stderr}`;
			for (const [name, result] of [
				["exit", exit],
				["stdout", stdout],
				["stderr", stderr],
			] as const) {
				if (result.status === "rejected")
					failures.push(
						new Error(`${name} rejected: ${String(result.reason)}`, {
							cause: result.reason,
						}),
					);
			}
			if (exit.status === "rejected" || failures.length)
				throw new Error(`${failures.map(String).join("; ")}: ${details}`, {
					cause: new AggregateError(failures),
				});
			if (own.signalCode !== null)
				throw new Error(`curl terminated by ${own.signalCode}: ${details}`);
			if (first && (output.stdout !== firstBody || exit.value === 0))
				throw new Error(
					`first uplink did not stop at the initial bytes: ${details}`,
				);
			if (exit.value !== 0) throw new UpdateTransferError("blocked");
			return output.stdout;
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
