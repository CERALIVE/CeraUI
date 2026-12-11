import { rename } from "node:fs/promises";
import { logger } from "../../../helpers/logger.ts";
import { buildLinkTelemetry } from "../../streaming/link-telemetry.ts";
import { getStreamLifecycleState } from "../../streaming/stream-lifecycle-status.ts";
import { isRealDevice } from "../../system/device-detection.ts";
import { applyTrafficControl } from "../uplink-sharing.ts";
import {
	type CollisionShapingInputs,
	readDesiredSteeringState,
	SteeringMarkCollisionError,
} from "../uplink-steering/state-builder.ts";
import { getUplinkSteeringStatus } from "../uplink-steering/status.ts";
import { type RootQdisc, UplinkShaperApplier } from "./applier.ts";
import { CollisionClassifier } from "./collision-classifier.ts";
import { SHAPER_OWNERSHIP_PATH } from "./contracts.ts";
import { UplinkShaperCoordinator } from "./coordinator.ts";
import { readShaperOwnership } from "./ownership-authority.ts";
import { publishShaperAvailable, publishShaperUnavailable } from "./status.ts";
import { readClientBacklog, readRootQdisc } from "./tc-runtime.ts";

const applier = new UplinkShaperApplier({
	readRoot: readRootQdisc,
	runTc: async (argv) => {
		await applyTrafficControl(argv);
	},
	readBacklog: readClientBacklog,
	readRecordedRoots,
	writeRecordedRoots,
});
const classifier = new CollisionClassifier();

let enabled = false;
let mode: "idle" | "streaming" = "idle";

const coordinator = new UplinkShaperCoordinator({
	apply: async (request) => {
		const collision =
			request.mode === "streaming" ? request.collision : undefined;
		if (collision === undefined) await classifier.apply();
		const algorithm = await applier.apply(request);
		if (collision !== undefined) await classifier.apply(collision);
		mode = request.mode;
		publishShaperAvailable(request.mode, algorithm);
	},
	readBacklog: (ifname) => applier.clientBacklog(ifname),
});

export async function initUplinkShaper(): Promise<void> {
	enabled = await isRealDevice();
	if (enabled) await tickUplinkShaper();
}

export async function tickUplinkShaper(): Promise<void> {
	if (!enabled) return;
	try {
		await coordinator.update(async () => {
			if (!enabled) return;
			const live = getStreamLifecycleState() === "streaming";
			// Withdraw on idle even if the network model is not ready yet.
			if (!live) await classifier.apply();
			// Resumed steering only marks new connections; established unmarked
			// traffic still needs the fallback for the rest of this stream.
			const keepFallback = live && (await classifier.retained());
			let refreshed: CollisionShapingInputs | undefined;
			const status = getUplinkSteeringStatus();
			const steering = await readDesiredSteeringState(undefined, {
				checkKnownMarkCollision:
					status.state === "steering_unavailable" &&
					status.reason === "mark_collision",
				refreshFallback: keepFallback
					? (inputs) => {
							refreshed = inputs;
						}
					: undefined,
			}).catch((error: unknown): CollisionShapingInputs => {
				if (!(error instanceof SteeringMarkCollisionError)) throw error;
				return error.shapingInputs();
			});
			if (!enabled || "pending" in steering) return;
			const fallback = "ifnames" in steering ? steering : refreshed;
			const telemetry = buildLinkTelemetry()?.links ?? [];
			return {
				streaming: getStreamLifecycleState() === "streaming",
				sharedUplinks:
					fallback !== undefined
						? fallback.ifnames.map((ifname) => ({ identity: ifname, ifname }))
						: "uplinks" in steering
							? steering.uplinks
							: [],
				...(fallback === undefined ? {} : { collision: fallback }),
				telemetry: telemetry.map((sample) => ({
					iface: sample.iface,
					rttMs: sample.rtt_ms,
					nakCount: sample.nak_count,
					stale: sample.stale,
				})),
			};
		});
	} catch (error) {
		publishShaperUnavailable(error);
		logger.warn("uplink shaper unavailable", {
			err: error,
		});
	}
}

export async function stopUplinkShaper(): Promise<void> {
	if (!enabled) return;
	enabled = false;
	await coordinator.run(async () => {
		try {
			await classifier.apply();
		} finally {
			await applier.teardown();
		}
	});
}

export function getUplinkShaperMode(): "idle" | "streaming" {
	return mode;
}

async function readRecordedRoots(): Promise<Record<string, RootQdisc>> {
	return readShaperOwnership(SHAPER_OWNERSHIP_PATH);
}

async function writeRecordedRoots(
	roots: Record<string, RootQdisc>,
): Promise<void> {
	const temp = `${SHAPER_OWNERSHIP_PATH}.${process.pid}.tmp`;
	await Bun.write(temp, `${JSON.stringify(roots)}\n`);
	await rename(temp, SHAPER_OWNERSHIP_PATH);
}
