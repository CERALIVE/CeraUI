import type { LinkTelemetryMessage } from "@ceraui/rpc/schemas";

/** Local presentation can change after the sender measurement was read. */
export function sameIngestMeasurement(
	previous: LinkTelemetryMessage | null | undefined,
	frame: LinkTelemetryMessage,
): boolean {
	if (previous === frame) return true;
	if (
		frame.lastReadMs === undefined ||
		previous?.lastReadMs !== frame.lastReadMs ||
		previous.stale !== frame.stale ||
		previous.measured_bps !== frame.measured_bps ||
		previous.bytes_sent_total !== frame.bytes_sent_total ||
		previous.links.length !== frame.links.length
	)
		return false;

	return frame.links.every((link, i) => {
		const old = previous.links[i];
		return (
			old !== undefined &&
			old.conn_id === link.conn_id &&
			old.link_id === link.link_id &&
			old.iface === link.iface &&
			old.stale === link.stale &&
			old.rtt_ms === link.rtt_ms &&
			old.nak_count === link.nak_count &&
			old.weight_percent === link.weight_percent &&
			old.bitrate_bps === link.bitrate_bps &&
			old.bytes_sent_total === link.bytes_sent_total
		);
	});
}
