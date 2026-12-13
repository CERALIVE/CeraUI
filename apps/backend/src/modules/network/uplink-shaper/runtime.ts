import { rename } from "node:fs/promises";
import { logger } from "../../../helpers/logger.ts";
import { buildLinkTelemetry } from "../../streaming/link-telemetry.ts";
import { isRealDevice } from "../../system/device-detection.ts";
import { getStreamLiveness } from "../../system/stream-liveness-source.ts";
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
		let installed = false;
		const algorithm = await applier
			.apply(
				request,
				collision &&
					(async () => {
						installed = await classifier.apply(collision);
					}),
			)
			.catch(async (error: unknown) => {
				if (installed) {
					try {
						await classifier.apply();
					} catch (cleanupError) {
						throw new AggregateError(
							[error, cleanupError],
							"Shaper apply and classifier cleanup failed",
						);
					}
				}
				throw error;
			});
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
			const before = getStreamLiveness();
			if (before === "idle") await classifier.apply();
			// Resumed steering only marks new connections; established unmarked
			// traffic still needs the fallback for the rest of this stream.
			const keepFallback = before !== "idle" && (await classifier.retained());
			const holdingLive = keepFallback || mode === "streaming";
			if (before === "unknown" && !holdingLive) return;
			const status = getUplinkSteeringStatus();
			const steering = await readDesiredSteeringState(undefined, {
				shaping: {
					knownCollision:
						status.state === "steering_unavailable" &&
						status.reason === "mark_collision",
					retainFallback: keepFallback,
				},
			}).catch((error: unknown): CollisionShapingInputs => {
				if (!(error instanceof SteeringMarkCollisionError)) throw error;
				return error.shapingInputs();
			});
			if (!enabled) return;
			const after = getStreamLiveness();
			if (after === "idle" && before !== "idle") await classifier.apply();
			if ("pending" in steering || (after === "unknown" && !holdingLive))
				return;
			const fallback = "ifnames" in steering ? steering : undefined;
			const telemetry = buildLinkTelemetry()?.links ?? [];
			return {
				streaming: after !== "idle",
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
