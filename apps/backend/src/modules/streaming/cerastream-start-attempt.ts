import {
	ATTEMPT_SCOPED_START_FEATURE,
	type CancelStart,
	type CerastreamClient,
	CerastreamConnectionError,
	CerastreamRpcError,
	CHANGE_RECEIPT_FEATURE,
	compositionLayoutSchema,
	LIFECYCLE_AUTHORITY_FEATURE,
	RPC_ERROR_NUMERIC,
	type RpcErrorCode,
	rpcErrorCodeSchema,
	type StartParams,
} from "@ceraui/cerastream";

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

/** Scoped Start and lifecycle authority, read from this connection's own peer. */
export async function negotiateStart(
	client: CerastreamClient,
	onFailure?: (error: unknown) => void,
): Promise<{
	readonly scoped: boolean;
	readonly authority: boolean;
	readonly changeReceipts: boolean;
}> {
	// Known older schemas predate Prepare/Cancel; preserve their launch traffic.
	// A newer or unrecognized version still needs affirmative socket evidence.
	if (Bun.semver.satisfies(client.hello.schema_version, "<0.25.0"))
		return { scoped: false, authority: false, changeReceipts: false };
	try {
		const { features } = await client.getCapabilities();
		const scoped = features?.includes(ATTEMPT_SCOPED_START_FEATURE) === true;
		return {
			scoped,
			changeReceipts: features?.includes(CHANGE_RECEIPT_FEATURE) === true,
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

export async function cancelScopedStart(
	connect: () => Promise<CerastreamClient>,
	attempt: CancelStart,
): Promise<void> {
	const client = await connect();
	try {
		if (await supportsScopedStart(client)) await client.cancelStart(attempt);
	} catch (error) {
		if (!hasStartRpcCode(error, codes["cerastream.state.not_owner"]))
			throw error;
	} finally {
		await client.close();
	}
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
	// ab5fa1f and 0.33.0 at cerastream#361 ff073f1c: every Start route validates first).
	if (params.bitrate.max_bitrate > 0xffff_ffff) return true;
	if (
		schemaVersion !== "0.24.0" &&
		schemaVersion !== "0.25.0" &&
		schemaVersion !== "0.26.0" &&
		schemaVersion !== "0.30.0" &&
		schemaVersion !== "0.31.0" &&
		schemaVersion !== "0.32.0" &&
		schemaVersion !== "0.33.0"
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
