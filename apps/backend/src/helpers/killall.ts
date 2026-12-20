import { setup } from "../modules/setup.ts";
import { logger } from "./logger.ts";
import { run } from "./run.ts";
import { DEFAULT_SPAWN_TIMEOUT_MS } from "./spawn-policy.ts";

/** Signal every process with this exact name. Finding none is not a failure. */
export default async function killall(
	args: Readonly<Array<string>>,
): Promise<void> {
	const customBinary = setup.killall_binary;
	try {
		if (customBinary === undefined) {
			// The device images ship pkill (procps), but not killall (psmisc).
			await run("pkill", [...args.slice(0, -1), "-x", ...args.slice(-1)]);
		} else {
			// argv-only (NO shell). bounded-probe (spawn-policy): a hung program is
			// capped by a wall-clock timeout.
			Bun.spawnSync([customBinary, ...args], {
				timeout: DEFAULT_SPAWN_TIMEOUT_MS,
			});
		}
	} catch (error) {
		// pkill also exits 1 when it may not signal a match, and then says so.
		const { code, stderr } = error as { code?: unknown; stderr?: unknown };
		const nothingMatched = code === 1 && !stderr;
		if (!nothingMatched) {
			logger.error("could not signal a process", { args, error });
		}
	}
}
