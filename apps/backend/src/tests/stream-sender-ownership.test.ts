import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sweep from "../helpers/killall.ts";
import * as network from "../modules/network/network-interfaces.ts";
import { setup } from "../modules/setup.ts";
import {
	defaultBindMapWriterDeps,
	publishBondMapping,
	resetBindMapWriter,
} from "../modules/streaming/bind-map-writer.ts";
import { senderView } from "../modules/streaming/sender-identity.ts";
import { restartSrtla } from "../modules/streaming/srtla.ts";
import { LaunchProof } from "../modules/streaming/stream-launch-proof.ts";
import { LaunchStore } from "../modules/streaming/stream-launch-record.ts";
import {
	type StreamingProcess,
	spawnStreamingLoop,
	stopProcessAndWait,
} from "../modules/streaming/streamloop/process-runner.ts";
import {
	followNetworkChanges,
	noteSenderStarted,
	stopFollowingNetworkChanges,
} from "../modules/streaming/streamloop/session.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import {
	type StartStreamDeps,
	setStartStreamDepsForTest,
} from "../modules/streaming/streamloop/start-stream.ts";
import {
	notificationExists,
	notificationRemove,
} from "../modules/ui/notifications.ts";
import { idleProductionHarness } from "./helpers/stream-idle-production.ts";

let dir: string;
let previous: string | undefined;
let child: StreamingProcess | undefined;
let proof: LaunchProof;
let harness: ReturnType<typeof idleProductionHarness>;
let armed: boolean;
const view = { ...senderView };

beforeEach(() => {
	previous = process.env.CERALIVE_STREAMING_MARKER;
	dir = mkdtempSync(join(tmpdir(), "sender-owner-"));
	process.env.CERALIVE_STREAMING_MARKER = join(dir, "streaming");
	view.process = senderView.process;
	proof = new LaunchProof(view);
	proof.restore(() => true);
	armed = false;
	harness = idleProductionHarness(dir, {
		launchProof: () => proof,
		queryRuntime: async () => "idle",
		onStreamArmed: (current) => {
			armed = current();
		},
		reportTerminalFailure: () => {},
	});
});

afterEach(async () => {
	try {
		if (child) {
			await stopProcessAndWait(child);
			await child.proc.exited;
			expect(existsSync(`/proc/${child.proc.pid}`)).toBe(false);
			child = undefined;
		}
	} finally {
		await harness.dispose();
		if (previous === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
		else process.env.CERALIVE_STREAMING_MARKER = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

function dummy() {
	child = spawnStreamingLoop(
		{ command: "/usr/bin/sleep", role: "srtla_send" },
		["60"],
		() => {},
	);
	return child;
}

function launch(
	start: () => Promise<void>,
	spawn: StartStreamDeps["spawnStreamingLoop"] = dummy,
) {
	setStartStreamDepsForTest({
		spawnStreamingLoop: spawn,
		getStreamingBackend: () => ({ start }),
		startLinkTelemetry: () => {},
		stopLinkTelemetry: () => {},
	});
	return harness.start();
}

test.each([
	"Failed to establish any initial connections",
	"no available connections",
])("Start ignores sender text: %s", async (line) => {
	expect(notificationExists("srtla")).toBeUndefined();
	try {
		const result = await launch(
			async () => {},
			(_launch, _args, stderr) => {
				stderr?.(line);
				return dummy();
			},
		);
		expect(result.result).toBe("started");
		expect(notificationExists("srtla")).toBeUndefined();
	} finally {
		notificationRemove("srtla");
	}
});

test("post-ack record write failure retains acknowledged live ownership and arming", async () => {
	const original = LaunchStore.prototype.write;
	let refused = false;
	using _write = spyOn(LaunchStore.prototype, "write").mockImplementation(
		function (this: LaunchStore, prior, next) {
			if (next.state === "committed") {
				refused = true;
				throw new Error("settlement EIO");
			}
			return original.call(this, prior, next);
		},
	);
	const result = await launch(async () => {});
	expect(refused).toBe(true);
	expect(result.result).toBe("started");
	expect(harness.view()).toMatchObject({ live: true, state: "streaming" });
	expect(armed).toBe(true);
	expect(proof.held).toBe(true);
	expect(proof.evidence?.restrictSuccessor).toBe(true);
	expect(existsSync(join(dir, "streaming"))).toBe(true);
});

test("reload addresses only this launch's live child, never a name or reused PID", async () => {
	const saved = setup.killall_binary;
	setup.killall_binary = join(dir, "never-execute");
	using broad = spyOn(sweep, "default").mockResolvedValue(undefined);
	const signals: string[] = [];
	try {
		const result = await launch(
			async () => {
				restartSrtla();
				view.process = (pid) => ({ pid, parent: process.pid, birth: "1" });
				restartSrtla();
			},
			() => {
				const sender = dummy();
				const proc = new Proxy(sender.proc, {
					get(target, key) {
						if (key === "kill") return (name: string) => signals.push(name);
						return Reflect.get(target, key, target);
					},
				});
				return { ...sender, proc };
			},
		);
		expect(result.result).toBe("started");
		restartSrtla();
		expect(broad).not.toHaveBeenCalled();
		expect(signals).toEqual(["SIGHUP"]);
	} finally {
		setup.killall_binary = saved;
	}
});

for (const syscall of ["posix_spawn", "unknown"] as const) {
	test(`spawn throw ${syscall} only releases on proven non-creation and fresh vacancy`, async () => {
		let attempts = 0;
		const result = await launch(
			async () => {
				throw new Error("unexpected engine submission");
			},
			() => {
				using _spawn = spyOn(Bun, "spawn").mockImplementation(() => {
					attempts++;
					throw Object.assign(new Error("spawn fault"), { syscall });
				});
				return dummy();
			},
		);
		expect(result.result).toBe("failed");
		expect(attempts).toBe(1);
		expect(child).toBeUndefined();
		expect(await harness.session.reconcile()).toBe(
			syscall === "posix_spawn" ? "idle" : "reconciling",
		);
		expect(proof.held).toBe(syscall !== "posix_spawn");
	});
}

test("engine refusal rolls back the exact spawned sender before vacancy can release", async () => {
	let pid = 0;
	const result = await launch(async () => {
		pid = child?.proc.pid ?? 0;
		throw new Error("engine refused");
	});
	expect(result.result).toBe("failed");
	expect(pid).toBeGreaterThan(1);
	expect(child?.proc.signalCode).toBe("SIGTERM");
	expect(existsSync(`/proc/${pid}`)).toBe(false);
	expect(proof.held).toBe(true);
	expect(await harness.session.reconcile()).toBe("idle");
	expect(proof.held).toBe(false);
});

test("a replaced network listener cannot publish for another try in the same generation", async () => {
	using listeners = spyOn(network, "onNetworkInterfacesChange");
	using prepare = spyOn(
		preparation,
		"prepareSrtlaIpAddresses",
	).mockResolvedValue({
		ok: true,
		changed: false,
		generation: 1,
		sidecarPath: join(dir, "map"),
	});
	try {
		followNetworkChanges("192.0.2.1", 17);
		const old = listeners.mock.calls.at(-1)?.[0];
		followNetworkChanges("192.0.2.2", 17);
		const current = listeners.mock.calls.at(-1)?.[0];
		if (!old || !current) throw new Error("missing network listener");
		await old();
		await current();
		expect(prepare.mock.calls.map(([host]) => host)).toEqual(["192.0.2.2"]);
	} finally {
		stopFollowingNetworkChanges(17);
	}
});

for (const fault of ["inspection", "signal", "replacement"] as const) {
	test(`unchanged publication after ${fault} reload failure only reaches the original sender`, async () => {
		resetBindMapWriter();
		const writer = defaultBindMapWriterDeps(join(dir, "ips"), join(dir, "map"));
		const changed: boolean[] = [];
		using _prepare = spyOn(
			preparation,
			"prepareSrtlaIpAddresses",
		).mockImplementation(async () => {
			const publication = await publishBondMapping(
				[{ ip: "192.0.2.9", iface: "test0", linkId: "wired" }],
				writer,
			);
			changed.push(publication.changed);
			return publication;
		});
		using listeners = spyOn(network, "onNetworkInterfacesChange");
		let attempts = 0;
		let inspections = 0;
		let delivered = 0;
		const proc = Bun.spawn(
			[
				process.execPath,
				"-e",
				`process.on("SIGHUP", () => process.stdout.write("H"));
				 process.stdout.write("R"); setInterval(() => {}, 60000);`,
			],
			{ env: process.env, stdin: "inherit", stdout: "pipe", stderr: "pipe" },
		);
		child = { proc, spawnfile: "reload-fixture", exitListeners: [] };
		const reader = proc.stdout.getReader();
		const message = async () =>
			new TextDecoder().decode((await reader.read()).value);
		const generation = 17;
		try {
			expect(await message()).toBe("R");
			const result = await launch(
				async () => {
					noteSenderStarted(generation);
				},
				() => {
					followNetworkChanges("192.0.2.2", generation);
					const handle = new Proxy(proc, {
						get(target, key) {
							if (key !== "kill") return Reflect.get(target, key, target);
							return (name: "SIGHUP") => {
								attempts++;
								if (fault === "signal" && attempts === 1)
									throw new Error("signal refused");
								target.kill(name);
								delivered++;
							};
						},
					});
					return {
						proc: handle,
						spawnfile: "reload-fixture",
						exitListeners: [],
					};
				},
			);
			expect(result.result).toBe("started");
			const publish = listeners.mock.calls.at(-1)?.[0];
			if (!publish) throw new Error("missing network listener");
			view.process = (pid) => {
				inspections++;
				if (fault === "inspection" && inspections === 1)
					throw new Error("inspection denied");
				if (fault === "replacement")
					return { pid, parent: process.pid, birth: "1" };
				return senderView.process(pid);
			};
			await publish();
			expect(inspections).toBe(1);
			expect(delivered).toBe(0);
			await publish();
			await publish();
			expect(changed).toEqual([true, false, false]);
			expect(delivered).toBe(fault === "replacement" ? 0 : 1);
			expect(inspections).toBe(fault === "replacement" ? 3 : 2);
			if (fault !== "replacement") expect(await message()).toBe("H");
			stopFollowingNetworkChanges(generation);
			view.process = senderView.process;
			await publish();
			expect(changed).toEqual([true, false, false]);
			expect(delivered).toBe(fault === "replacement" ? 0 : 1);
		} finally {
			reader.releaseLock();
			stopFollowingNetworkChanges(generation);
			resetBindMapWriter();
		}
	});
}
