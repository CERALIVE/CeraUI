import { m } from "@ceraui/i18n/svelte";

import type { ActiveSummary } from "./sourceSummary";

interface OutputMode {
	resolution: string | undefined;
	framerate: string | undefined;
}

/** The size and frame rate of the stream, in the words the whole Live screen uses. */
export function outputMode(summary: ActiveSummary): OutputMode {
	const { resolution, vertical, framerate } = summary;
	return {
		resolution:
			resolution && vertical
				? m["live.summary.verticalResolution"]({ resolution })
				: resolution,
		framerate: framerate === undefined ? undefined : `${framerate}fps`,
	};
}
