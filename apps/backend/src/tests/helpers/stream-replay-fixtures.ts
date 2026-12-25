import { spyOn } from "bun:test";
import * as registry from "../../modules/modems/mutation-rollback.ts";

// These modules register defaults on first evaluation, before any test hook.
// Keep cold imports from overwriting a handler installed by an earlier file.
async function loadReplayFixtures() {
	const register = registry.registerMutationRollback;
	using _defaults = spyOn(
		registry,
		"registerMutationRollback",
	).mockImplementation((kind, handler) => {
		if (!registry.hasMutationRollbackForTest(kind)) register(kind, handler);
	});
	return await Promise.all([
		import("../../modules/modems/mutation-replay.ts"),
		import("../../modules/modems/band-rollback.ts"),
		import("../../modules/modems/five-g-apply.ts"),
		import("../../modules/network/router-subnet-rollback.ts"),
		import("../../modules/modems/mutation-acknowledge.ts"),
		// Binds its own liveness reader when it loads. The rest reaches it only through an
		// import nobody awaits, which on a slow machine ends after a test bound its own.
		import("../../modules/streaming/stream-session-orchestrator.ts"),
	]);
}

export const [
	{ initMutationRecovery },
	{ restoreBandLock },
	{ createFiveGRollbackHandler },
	{ routerSubnetRollback },
	{ acknowledgeMutation },
] = await loadReplayFixtures();
