import {
	metric,
	parseQeng,
	parseQmiSignal,
} from "../../modules/modems/radio-health.ts";
import { refreshRadioHealth } from "../../modules/modems/radio-health-runtime.ts";
import type { FreeAtResult } from "./free-at-port.ts";

type Fixture = NonNullable<Parameters<typeof refreshRadioHealth>[1]> & {
	readNas?: (
		id: number,
	) => Promise<{ signal: string; band: string; listed?: boolean }>;
	readServing?: (id: number) => Promise<FreeAtResult>;
};

/** Replay the prototype's captured replies. No vendor commands run in the app. */
export function replayFixture(now: number, deps: Fixture) {
	return refreshRadioHealth(now, {
		...deps,
		reading: async (id, modem, record) => {
			if (!deps.readNas || modem.model !== "RM520N-GL") return;
			const nas = await deps.readNas(id);
			Object.assign(record.metrics, parseQmiSignal(nas.signal, now));
			const band = nas.band.match(/Active band:\s*'([^']+)'/);
			if (band?.[1])
				record.band = metric(
					band[1],
					"QMI NAS rf-band-info",
					"band",
					"lte",
					now,
				);
			if (!nas.listed || !deps.readServing) return;
			const result = await deps.readServing(id);
			if (result.ok) {
				const serving = parseQeng(result.raw, now);
				if (serving) {
					record.layer = serving.layer;
					record.band = serving.band;
					Object.assign(record.metrics, serving.metrics);
				}
				return;
			}
			record.metrics.servingCell = {
				...metric(
					null,
					`QENG servingcell · ${result.unavailable ? "not available" : "no reading"}: ${result.reason}`,
					"",
					"unknown",
					result.unavailable ? (result.capturedAt ?? now) : now,
				),
				...(result.unavailable ? { reason: "not-available" as const } : {}),
			};
		},
	});
}
