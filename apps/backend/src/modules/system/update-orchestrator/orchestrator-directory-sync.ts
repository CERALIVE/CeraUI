import { closeSync, constants, fsyncSync, openSync } from "node:fs";
import { dirname } from "node:path";

// Not folded into config-loader's syncParentDirectory: the orchestrator's durability fault tests spy on the
// node:fs namespace, which sees only named imports, while the config writer's tests spy on the default object.
export function syncOrchestratorDirectory(filePath: string): void {
	const parent = openSync(
		dirname(filePath),
		constants.O_RDONLY | constants.O_DIRECTORY,
	);
	try {
		fsyncSync(parent);
	} finally {
		closeSync(parent);
	}
}
