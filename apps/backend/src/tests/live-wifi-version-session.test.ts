import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as spawnPolicy from "../helpers/spawn-policy.ts";
import {
	buildLinkTelemetry,
	ingestTelemetryForTest,
	setIfaceResolverForTest,
	startLinkTelemetry,
	stopLinkTelemetry,
} from "../modules/streaming/link-telemetry.ts";

test.each(["legacy", "unknown", "timeout", "retired"] as const)(
	"the running sender's version controls Live Wi-Fi policy: %s",
	async (outcome) => {
		const dir = await mkdtemp(join(tmpdir(), "live-wifi-version-session-"));
		const configured = join(dir, "configured-sender");
		const identified = join(dir, "launched-sender-version");
		// The intercepted launch receipt must differ from the backend's own PID.
		const pid = process.pid + 1;
		const selected =
			process.platform === "linux" ? `/proc/${pid}/exe` : configured;
		const realSpawn = spawnPolicy.spawnWithTimeout;
		const pending = Promise.withResolvers<void>();
		const settled = Promise.withResolvers<void>();
		const spawn = spyOn(spawnPolicy, "spawnWithTimeout").mockImplementation(
			async (argv, opts) => {
				try {
					await pending.promise;
					if (outcome === "timeout")
						throw new spawnPolicy.SpawnTimeoutError(argv.join(" "));
					const [executable, ...args] = argv;
					// Keep the real bounded CLI runner, substituting only the executable.
					// The configured file deliberately cannot authorize a Linux downgrade.
					return await realSpawn(
						[executable === selected ? identified : configured, ...args],
						opts,
					);
				} finally {
					settled.resolve();
				}
			},
		);
		const watch = () => ({ stop() {} });
		const tick = () =>
			ingestTelemetryForTest({
				schema_version: 1,
				last_updated_ms: Date.now(),
				connections: [],
			});
		setIfaceResolverForTest(() => undefined);
		try {
			await writeFile(configured, "#!/bin/sh\nexit 2\n", { mode: 0o700 });
			const output =
				outcome === "unknown" ? "not a sender version" : "4.2.0 [srtla_send]";
			await writeFile(
				identified,
				`#!/bin/sh\n[ "$1" = -v ] || exit 2\nprintf '%s\\n' '${output}'\n`,
				{ mode: 0o700 },
			);
			startLinkTelemetry(join(dir, "stats"), [], {
				watch,
				senderPid: pid,
				senderExecutable: configured,
			});
			tick();
			expect(buildLinkTelemetry()?.wifi_proof_required).toBe(true);
			if (outcome === "retired") {
				stopLinkTelemetry();
				startLinkTelemetry(join(dir, "replacement"), [], {
					watch,
					senderPid: pid + 1,
				});
				tick();
			}
			pending.resolve();
			await settled.promise;
			// The CLI wrapper and telemetry commit the verdict in microtasks after exit.
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(buildLinkTelemetry()?.wifi_proof_required).toBe(
				outcome === "legacy" ? undefined : true,
			);
		} finally {
			pending.resolve();
			stopLinkTelemetry();
			spawn.mockRestore();
			await rm(dir, { recursive: true, force: true });
		}
	},
);
