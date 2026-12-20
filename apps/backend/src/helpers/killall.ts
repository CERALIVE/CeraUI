import { setup } from "../modules/setup.ts";
import { logger } from "./logger.ts";
import { run } from "./run.ts";
import { DEFAULT_SPAWN_TIMEOUT_MS } from "./spawn-policy.ts";

const killallBinary = setup.killall_binary;

/** Signal every process with this exact name. Finding none is not a failure. */
export default async function killall(
	args: Readonly<Array<string>>,
): Promise<void> {
	if (killallBinary === undefined) {
		try {
			// The device images ship pkill (procps), but not killall (psmisc).
			await run("pkill", [...args.slice(0, -1), "-x", ...args.slice(-1)]);
		} catch (error) {
			const nothingMatched = (error as { code?: unknown }).code === 1;
			if (!nothingMatched) {
				logger.error("could not signal a process", { args, error });
			}
		}
		return;
	}

	// Custom setup.killall_binary path: argv-only (NO shell).
	// bounded-probe (spawn-policy): a hung killall is capped by a wall-clock timeout.
	Bun.spawnSync([killallBinary, ...args], {
		timeout: DEFAULT_SPAWN_TIMEOUT_MS,
	});
}
