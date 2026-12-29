import {
	ATTEMPT_SCOPED_START_FEATURE,
	type CancelStart,
	type CerastreamClient,
	CerastreamConnectionError,
	CerastreamRpcError,
	CHANGE_RECEIPT_FEATURE,
	compositionLayoutSchema,
	type FencePrepareParams,
	fencePrepareParamsSchema,
	type GetCapabilitiesResult,
	LIFECYCLE_AUTHORITY_FEATURE,
	PICTURE_SHAPE_FEATURE,
	PREPARE_START_FENCE_FEATURE,
	RPC_ERROR_NUMERIC,
	type RpcErrorCode,
	rpcErrorCodeSchema,
	SOURCE_ORIENTATION_FEATURE,
	type StartParams,
} from "@ceraui/cerastream";
import { ENGINE_STATE_RECONCILE_TIMEOUT } from "../../helpers/timing-constants.ts";
import { readEngineStatus } from "./engine-status-snapshot.ts";
import type { LaunchProof } from "./stream-launch-proof.ts";
import type { EngineWrite } from "./stream-launch-record.ts";

const codes = rpcErrorCodeSchema.enum;

export function hasStartRpcCode(error: unknown, code: RpcErrorCode): boolean {
	return (
		error instanceof CerastreamRpcError &&
		(error.dataCode === undefined
			? error.code === RPC_ERROR_NUMERIC[code]
			: error.dataCode === code)
	);
}

export async function supportsScopedStart(
	client: CerastreamClient,
): Promise<boolean> {
	return (await negotiateStart(client)).scoped;
}

/** Scoped Start, lifecycle authority, picture shape and source orientation, read from this connection's own peer. */
export async function negotiateStart(
	client: CerastreamClient,
	onFailure?: (error: unknown) => void,
): Promise<{
	readonly scoped: boolean;
	readonly authority: boolean;
	readonly changeReceipts: boolean;
	readonly programCaps?: Pick<
		GetCapabilitiesResult,
		"features" | "platform" | "sources" | "encoder" | "encoders"
	>;
	readonly fence?: FencePrepareParams;
	readonly pictureShape: boolean;
	readonly sourceOrientation: boolean;
}> {
	// Known older schemas predate Prepare/Cancel; preserve their launch traffic.
	// A newer or unrecognized version still needs affirmative socket evidence.
	if (Bun.semver.satisfies(client.hello.schema_version, "<0.25.0"))
		return {
			scoped: false,
			authority: false,
			changeReceipts: false,
			pictureShape: false,
			sourceOrientation: false,
		};
	try {
		const { features, prepare_handle, platform, sources, encoder, encoders } =
			await client.getCapabilities();
		const scoped = features?.includes(ATTEMPT_SCOPED_START_FEATURE) === true;
		const fenced = features?.includes(PREPARE_START_FENCE_FEATURE) === true;
		if ((fenced && !scoped) || (!fenced && prepare_handle !== undefined))
			throw new CerastreamConnectionError("Inconsistent Prepare negotiation");
		return {
			scoped,
			programCaps: { features, platform, sources, encoder, encoders },
			...(fenced && {
				fence: fencePrepareParamsSchema.parse({
					instance_id: client.hello.instance_id,
					prepare_handle,
				}),
			}),
			changeReceipts: features?.includes(CHANGE_RECEIPT_FEATURE) === true,
			pictureShape: features?.includes(PICTURE_SHAPE_FEATURE) === true,
			sourceOrientation:
				features?.includes(SOURCE_ORIENTATION_FEATURE) === true,
			authority:
				scoped &&
				client.hello.instance_id !== undefined &&
				features?.includes(LIFECYCLE_AUTHORITY_FEATURE) === true,
		};
	} catch (error) {
		onFailure?.(error);
		throw new CerastreamConnectionError(
			"Could not confirm streaming engine capabilities",
			error,
		);
	}
}

type Connect = () => Promise<CerastreamClient>;
type Reservation = Exclude<EngineWrite, { mode: "legacy" }>;

/**
 * Whether the engine says that this Start has ended and that it holds nothing. One that
 * it refused is gone by the time it can be cancelled.
 */
async function endedAsReleased(
	client: CerastreamClient,
	{ attempt_id }: CancelStart,
): Promise<boolean> {
	const status = await readEngineStatus(client, ENGINE_STATE_RECONCILE_TIMEOUT);
	return (
		status?.state === "idle" &&
		status.vacant === true &&
		status.last_end?.stream_id === attempt_id &&
		status.last_end.outcome === "released"
	);
}

async function cancelScopedStart(
	client: CerastreamClient,
	attempt: CancelStart,
	preDispatch: boolean,
): Promise<boolean> {
	// The Cancel socket needs scoped support, not an unused Prepare slot.
	const { features } = await client.getCapabilities();
	if (!features?.includes(ATTEMPT_SCOPED_START_FEATURE)) return false;
	try {
		return (
			(await client.cancelStart(attempt)).attempt_id === attempt.attempt_id
		);
	} catch (error) {
		const missing = codes["cerastream.state.not_owner"];
		if (
			error instanceof CerastreamRpcError &&
			error.code === RPC_ERROR_NUMERIC[missing] &&
			error.dataCode === missing
		)
			return (
				client.hello.instance_id !== undefined &&
				(preDispatch ||
					(features.includes(LIFECYCLE_AUTHORITY_FEATURE) &&
						(await endedAsReleased(client, attempt))))
			);
		throw error;
	}
}

/** No media operations on restart. Only a live rollback may cancel an
 * already submitted Start. A fence by itself says nothing about its graph. */
export async function releaseReservation(
	connect: Connect,
	engine: Reservation,
	cancelDispatched: boolean,
): Promise<boolean> {
	const client = await connect();
	try {
		const instance = client.hello.instance_id;
		if (instance !== (engine.instance ?? undefined)) {
			return (
				engine.instance !== null &&
				instance !== undefined &&
				fencePrepareParamsSchema.shape.instance_id.safeParse(instance).success
			);
		}
		if (
			engine.mode === "fenced" &&
			(!cancelDispatched || engine.attempt === null)
		) {
			const key = fencePrepareParamsSchema.parse({
				instance_id: engine.instance,
				prepare_handle: engine.handle,
			});
			const receipt = await client.fencePrepare(key);
			return (
				receipt.outcome === "fenced" &&
				receipt.instance_id === key.instance_id &&
				receipt.prepare_handle === key.prepare_handle
			);
		}
		if (!engine.attempt || (engine.stage !== "prepared" && !cancelDispatched))
			return false;
		return await cancelScopedStart(
			client,
			{ attempt_id: engine.attempt },
			engine.stage === "prepared",
		);
	} finally {
		await client.close();
	}
}

export async function recoverLaunchReservation(
	proof: LaunchProof,
	connect: Connect,
): Promise<void> {
	const record = proof.evidence;
	const engine = record?.engine;
	if (
		!record ||
		record.reservationReleased ||
		!engine ||
		engine.mode === "legacy"
	)
		return;
	if (await releaseReservation(connect, engine, false))
		proof.noteReservationReleased(record.physicalId);
}

export function startRefusedBeforeAdmission(
	error: unknown,
	params: StartParams,
	schemaVersion: string,
): boolean {
	if (
		hasStartRpcCode(error, codes["cerastream.state.already_streaming"]) ||
		hasStartRpcCode(error, codes["cerastream.audio.device_not_found"])
	)
		return true;
	if (!hasStartRpcCode(error, codes["cerastream.params.invalid"])) return false;
	// Wire decode and the two audited geometry shapes precede admission
	// (0.30.0 audited at 43915884, 0.31.0 at 4506b1ff, 0.32.0 at cerastream#335
	// ab5fa1f, 0.33.0 at ff073f1c, 0.34.0 at e8e8bad4, 0.35.0 at cerastream#370
	// a66923e9 and 0.36.0 at cerastream#372 62840b9d: every Start route validates first).
	if (params.bitrate.max_bitrate > 0xffff_ffff) return true;
	if (
		schemaVersion !== "0.24.0" &&
		schemaVersion !== "0.25.0" &&
		schemaVersion !== "0.26.0" &&
		schemaVersion !== "0.30.0" &&
		schemaVersion !== "0.31.0" &&
		schemaVersion !== "0.32.0" &&
		schemaVersion !== "0.33.0" &&
		schemaVersion !== "0.34.0" &&
		schemaVersion !== "0.35.0" &&
		schemaVersion !== "0.36.0"
	)
		return false;
	const composition = params.composition;
	return (
		composition !== undefined &&
		(composition.layout === compositionLayoutSchema.enum.custom) !==
			(composition.rect !== undefined)
	);
}

/** The engine's typed answer that it cancelled this Start itself. */
export function startCancelledByEngine(error: unknown): boolean {
	return hasStartRpcCode(error, codes["cerastream.state.start_cancelled"]);
}

export function scopedStartRefused(error: unknown): boolean {
	return (
		hasStartRpcCode(error, codes["cerastream.state.not_owner"]) ||
		startCancelledByEngine(error)
	);
}
