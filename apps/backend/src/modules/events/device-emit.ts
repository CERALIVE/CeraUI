import type { EventCode, EventParams } from "@ceraui/rpc/events";
import { emitEvent, emitEventOnce } from "./emit.ts";

/** With `onceKey`, the ring keeps at most one such event per key. */
export function emitDeviceEvent<C extends EventCode>(
	code: C,
	params: EventParams<C>,
	onceKey?: string,
): void {
	try {
		if (onceKey === undefined) emitEvent(code, params);
		else emitEventOnce(code, params, onceKey);
	} catch {
		// Telemetry must not interrupt boot, power admission or an edge latch.
	}
}
