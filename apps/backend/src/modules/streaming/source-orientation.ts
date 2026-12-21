import { effectiveSourceOrientation } from "@ceraui/rpc";
import type { InputMode, SourceOrientation } from "@ceraui/rpc/schemas";
import type { CerastreamBridge } from "./cerastream-backend.ts";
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

/**
 * The orientation a Start of `inputId` sends: the saved choice through the
 * shared rule, judged against that camera as the source list knows it now.
 * `takesOrientation` says whether the engine on this connection lists
 * `source-orientation`.
 */
export function startSourceOrientation(
	saved: SourceOrientation | undefined,
	inputId: string | undefined,
	inputMode: InputMode | undefined,
	takesOrientation: boolean,
): SourceOrientation | undefined {
	if (saved === undefined) return undefined;
	return effectiveSourceOrientation(saved, {
		takesOrientation,
		source: getSourcesMessage().sources.find((entry) => entry.id === inputId),
		inputMode,
	});
}
