import { lstatSync } from "node:fs";
import { rename } from "node:fs/promises";
import { logger } from "../../../helpers/logger.ts";
import { buildLinkTelemetry } from "../../streaming/link-telemetry.ts";
import { otaStreamingMarkerPath } from "../../streaming/ota-streaming-marker.ts";
import { getStreamLifecycleState } from "../../streaming/stream-lifecycle-status.ts";
import { getStreamRun } from "../../streaming/stream-session-orchestrator.ts";
import { isRealDevice } from "../../system/device-detection.ts";
import { getStreamLiveness } from "../../system/stream-liveness-source.ts";
import { applyTrafficControl } from "../uplink-sharing.ts";
import {
	type DesiredSteeringState,
	readDesiredSteeringState,
	SteeringMarkCollisionError,
} from "../uplink-steering/state-builder.ts";
import { getUplinkSteeringStatus } from "../uplink-steering/status.ts";
import { type RootQdisc, UplinkShaperApplier } from "./applier.ts";
import { CollisionApplier } from "./collision-applier.ts";
import { COLLISION_ROOT, SHAPER_OWNERSHIP_PATH } from "./contracts.ts";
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
const collision = new CollisionApplier();
let fallbackSerial: number | undefined;
let fallbackPending = 0;

let enabled = false;
let mode: "idle" | "streaming" = "idle";

const coordinator = new UplinkShaperCoordinator({
	apply: async (request) => {
		const algorithm = await applier.apply(request);
		mode = request.mode;
		publishShaperAvailable(request.mode, algorithm);
	},
	readBacklog: (ifname) => applier.clientBacklog(ifname),
});

const fallback = new UplinkShaperCoordinator({
	apply: async (request) => {
		const algorithm = await collision.apply(request);
		mode = request.mode;
		publishShaperAvailable(request.mode, algorithm);
	},
	readBacklog: (ifname) => readClientBacklog(ifname, COLLISION_ROOT),
});

export async function initUplinkShaper(): Promise<void> {
	enabled = await isRealDevice();
	if (enabled) await tickUplinkShaper();
}

export async function tickUplinkShaper(): Promise<void> {
	if (!enabled) return;
	try {
		if ((fallbackPending || collision.hasReceipt()) && !collision.tableOnly())
			return await tickFallback();
		const steering = await readSteering();
		if ((fallbackPending || collision.hasReceipt()) && !collision.tableOnly())
			return await tickFallback();
		if (steering instanceof SteeringMarkCollisionError)
			return await tickFallback(steering);
		await applyOrdinary(steering);
		if (collision.tableOnly())
			void collision.removeTable().catch(logTableCleanup);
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
	if (
		(!collision.hasReceipt() && fallbackPending === 0) ||
		collision.tableOnly()
	) {
		await applier.teardown();
		if (collision.tableOnly())
			void collision.removeTable().catch(logTableCleanup);
		return;
	}
	let ordinary: Promise<void> | undefined;
	try {
		await fallback.run(() =>
			collision.retire(() => (ordinary ??= applier.teardown())),
		);
	} catch (error) {
		// Report ordinary teardown failures as before, independent of fallback.
		await ordinary;
		logTableCleanup(error);
	}
	if (ordinary === undefined) await applier.teardown();
}

function logTableCleanup(error: unknown) {
	logger.warn("Collision classifier cleanup failed", { err: error });
}

function readSteering() {
	return readDesiredSteeringState()
		.then(async (state): Promise<DesiredSteeringState> => {
			const status = getUplinkSteeringStatus();
			if (
				"pending" in state &&
				state.reason === "identity" &&
				status.state === "steering_unavailable" &&
				status.reason === "mark_collision"
			) {
				try {
					await readDesiredSteeringState(undefined, {
						shaping: { knownCollision: true, retainFallback: false },
					});
				} catch (error) {
					if (error instanceof SteeringMarkCollisionError) throw error;
					// A speculative recheck cannot turn ordinary pending into a failure.
				}
			}
			return state;
		})
		.catch((error: unknown) => {
			if (error instanceof SteeringMarkCollisionError) return error;
			throw error;
		});
}

function applyOrdinary(steering: DesiredSteeringState) {
	if ("pending" in steering) return;
	return coordinator.update({
		streaming: getStreamLifecycleState() === "streaming",
		sharedUplinks: steering.uplinks.map(({ identity, ifname, mark }) => ({
			identity,
			ifname,
			mark,
		})),
		telemetry: telemetry(),
	});
}

async function tickFallback(observed?: SteeringMarkCollisionError) {
	// Serialize only collision work. Ordinary steering and tc keep main's path.
	fallbackPending++;
	try {
		await fallback.update(async () => {
			if (!enabled) return;
			let receipt: Awaited<ReturnType<typeof collision.receipt>>;
			try {
				receipt = await collision.receipt();
			} catch (error) {
				logger.warn("Collision shaping receipt unreadable", { err: error });
				const steering = await readSteering();
				if (!(steering instanceof SteeringMarkCollisionError))
					await applyOrdinary(steering);
				return;
			}
			const live = getStreamLiveness();
			const run = getStreamRun();
			const key = streamKey(run);
			const retained =
				receipt?.stream != null &&
				receipt.stream === key &&
				(fallbackSerial === undefined || fallbackSerial === run.serial);
			if (
				receipt?.stream != null &&
				live === "unknown" &&
				!retained &&
				key === undefined
			)
				return; // A cold backend has not yet adopted the engine binding.
			if (receipt && (live === "idle" || !retained)) {
				let steered = false;
				let ordinaryFailed = false;
				try {
					await collision.retire(async () => {
						const steering = await readSteering();
						if (!(steering instanceof SteeringMarkCollisionError)) {
							steered = true;
							try {
								await applyOrdinary(steering);
							} catch (error) {
								ordinaryFailed = true;
								throw error;
							}
						} else observed = steering;
					});
				} catch (error) {
					if (!steered || ordinaryFailed) throw error;
					logger.warn(
						"Collision cleanup failed after ordinary shaping resumed",
						{ err: error },
					);
				}
				if (steered) return;
			}
			if (live === "unknown" && !retained) return;
			try {
				const steering =
					observed ??
					(await (retained
						? readDesiredSteeringState(undefined, {
								shaping: { knownCollision: false, retainFallback: true },
							})
						: readSteering()
					).catch((error: unknown) => {
						if (error instanceof SteeringMarkCollisionError) return error;
						throw error;
					}));
				const inputs =
					steering instanceof SteeringMarkCollisionError
						? steering.shapingInputs()
						: "ifnames" in steering
							? steering
							: undefined;
				if (!inputs) return;
				if (live !== "idle" && key === undefined)
					throw new Error("Stream identity unavailable for clash shaping");
				fallbackSerial = run.serial;
				await coordinator.run(() => Promise.resolve());
				return {
					streaming: live !== "idle",
					sharedUplinks: inputs.ifnames.map((ifname) => ({
						identity: ifname,
						ifname,
					})),
					collision: inputs,
					streamKey: live === "idle" ? undefined : key,
					currentStream: () =>
						enabled &&
						getStreamRun().serial === run.serial &&
						streamKey(getStreamRun()) === key,
					telemetry: telemetry(),
				};
			} catch (error) {
				await collision.retire();
				throw error;
			}
		});
	} finally {
		fallbackPending--;
	}
}

function telemetry() {
	return (buildLinkTelemetry()?.links ?? []).map((sample) => ({
		iface: sample.iface,
		rttMs: sample.rtt_ms,
		nakCount: sample.nak_count,
		stale: sample.stale,
	}));
}

function streamKey({
	binding,
}: ReturnType<typeof getStreamRun>): string | undefined {
	if (binding !== undefined) return `${binding.instance}:${binding.id}`;
	// A confirmed Stop unlinks the legacy engine's guard. Reopening it for
	// a new stream cannot reuse the old file identity even between heartbeats.
	try {
		const stat = lstatSync(otaStreamingMarkerPath(), { bigint: true });
		if (stat.isFile() && stat.birthtimeNs > 0n)
			return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
	} catch {
		// Without this witness a legacy run cannot inherit a classifier.
	}
	return undefined;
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
