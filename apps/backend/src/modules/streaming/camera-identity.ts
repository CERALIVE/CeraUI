import type { CaptureDevice } from "@ceraui/rpc/schemas";
import { getConfig } from "../config.ts";

/**
 * The identity a camera has now that was saved as `stableId`, possibly before
 * CeraUI met another camera with the same one (see `tellTwinsApart`).
 */
export function currentStableId(stableId: string): string {
	const port = getConfig().twin_cameras?.[stableId];
	return port === undefined ? stableId : `${stableId}@${port}`;
}

/** The identity of a listed camera; none for one with a twin on an unknown port. */
export function deviceStableId({
	stable_id: id,
	physical_group_id: port,
}: CaptureDevice): string | undefined {
	if (!id || getConfig().twin_cameras?.[id] === undefined) return id;
	return port ? `${id}@${port}` : undefined;
}
