import type { ListDevicesResult } from "@ceraui/cerastream";
import {
	type CameraFormats,
	DEVICE_KIND_TO_PIPELINE_ID,
	orientationsOffered,
} from "@ceraui/rpc";
import type { InputMode, SourceOrientation } from "@ceraui/rpc/schemas";
import { logger } from "../../helpers/logger.ts";
import type { CerastreamBridge } from "./cerastream-backend.ts";
import { fromEngineDevice } from "./devices.ts";
import {
	buildInputModes,
	resolveSelectedInputMode,
} from "./source-capture-modes.ts";
import { getSourcesMessage } from "./sources.ts";

/**
 * The one notice for a saved camera orientation the engine cannot take yet (an
 * older engine, or one whose converter lacks fit support). Start and the idle
 * preview raise the same keyed notice, so the operator sees it once.
 */
const SOURCE_ORIENTATION_NOTICE = "source-orientation-unsupported";

/**
 * Raise that notice, or withdraw it once the engine takes the choice or the
 * choice no longer applies: a persistent notice never clears by itself.
 */
export function settleSourceOrientationNotice(
	unsupported: boolean,
	bridge: Pick<
		CerastreamBridge,
		"notify" | "notificationExists" | "removeNotification"
	>,
): void {
	if (unsupported)
		bridge.notify(
			SOURCE_ORIENTATION_NOTICE,
			"warning",
			"This device can't open the camera in the orientation you chose yet, so it captures as before. Your choice stays saved.",
			0,
			true,
			true,
			true,
			"notifications.sourceOrientationUnsupported",
		);
	else if (bridge.notificationExists(SOURCE_ORIENTATION_NOTICE))
		bridge.removeNotification(SOURCE_ORIENTATION_NOTICE);
}

// Every format CeraUI can open: the caller already named the pipeline it uses.
const PIPELINES: ReadonlySet<string> = new Set(
	Object.values(DEVICE_KIND_TO_PIPELINE_ID).filter((id) => id !== undefined),
);

/**
 * The formats of `inputId` as the engine answers for it now, for a source list
 * that has none: after an engine crash the kernel scan standing in for the engine
 * knows no formats, and may not know the camera. `undefined` when the engine does
 * not list the camera or does not answer.
 */
export async function readCameraFormats(
	inputId: string,
	listDevices: () => Promise<Pick<ListDevicesResult, "devices">>,
): Promise<CameraFormats | undefined> {
	try {
		const { devices } = await listDevices();
		const listed = devices.find(
			(entry) => entry.input_id === inputId && entry.media_class === "video",
		);
		if (listed === undefined) return undefined;
		const device = fromEngineDevice(listed);
		const inputModes = buildInputModes(device, PIPELINES);
		return {
			origin: "capture",
			kind: device.kind,
			inputModes,
			selectedInputMode: resolveSelectedInputMode(device, inputModes),
		};
	} catch (error) {
		logger.warn("source orientation: the engine did not list its cameras", {
			module: "streaming",
			input_id: inputId,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/**
 * The orientation a Start of `inputId` sends: the saved choice, to an engine that
 * takes it (`takesOrientation`, from this very connection), for a camera whose
 * format offers both. A camera the source list knows no formats for is read from
 * the engine through `listDevices`. The engine judges by that same answer and
 * refuses the whole Start where it cannot resolve the orientation, so a camera
 * still unknown starts as before. `withheld`: the choice may apply but was not
 * sent, so the operator is told it stays saved.
 */
export async function startSourceOrientation(
	saved: SourceOrientation | undefined,
	inputId: string | undefined,
	inputMode: InputMode | undefined,
	takesOrientation: boolean,
	listDevices: () => Promise<Pick<ListDevicesResult, "devices">>,
): Promise<{ orientation?: SourceOrientation; withheld: boolean }> {
	if (saved === undefined || inputId === undefined) return { withheld: false };
	let offered = orientationsOffered(
		getSourcesMessage().sources.find((entry) => entry.id === inputId),
		inputMode,
	);
	if (offered === undefined && takesOrientation)
		offered = orientationsOffered(
			await readCameraFormats(inputId, listDevices),
			inputMode,
		);
	if (offered === false) return { withheld: false };
	return offered && takesOrientation
		? { orientation: saved, withheld: false }
		: { withheld: true };
}
