/**
 * Status Zod schemas (full application status)
 */

import { captureStatusSchema } from '@ceraui/cerastream/capture-status';
import { sessionSwitchTargetSchema } from '@ceraui/cerastream/session-switch';
import { z } from 'zod';

// The engine's known `active_encode.route_reason` tokens; the wire accepts future ones too.
export { ROUTE_REASONS } from '@ceraui/cerastream/constants';
export type { SessionSwitchTarget } from '@ceraui/cerastream/session-switch';

import { modemListSchema } from './modems.schema';
import { uplinkKindSchema } from './network.schema';
import {
	audioInputSettingSchema,
	audioRemovalRevisionSchema,
	audioSourceSchema,
	previewEncodeModeSchema,
	requiresGatewaySchema,
} from './streaming.schema';
import { lifecycleStateSchema } from './streaming-lifecycle.schema';
import {
	availableUpdatesSchema,
	sshStatusSchema,
	updateStateSchema,
	updatingStatusSchema,
} from './system.schema';
import { updateOrchestratorWireStateSchema } from './update-orchestrator.schema';
import { usbDevicesWireSchema, usbEventsWireSchema } from './usb-devices.schema';
import { wifiIncarnationSchema, wifiStatusSchema } from './wifi.schema';

// Audio sources enum
export const audioSourcesSchema = z.tuple([
	z.literal('Analog in'),
	z.literal('No audio'),
	z.literal('Pipeline default'),
]);
export type AudioSources = z.infer<typeof audioSourcesSchema>;

// Wire shape of `available_updates`: the package summary when updates exist, else
// a falsy sentinel — `false` (apt-update disabled) or `null` (enabled, not yet
// checked). `getStatus` is output-validated, so the sentinels MUST be modelled or
// reconnect re-auth hydration fails with "Output validation failed".
export const availableUpdatesFieldSchema = z.union([
	availableUpdatesSchema,
	z.literal(false),
	z.null(),
]);

// Discriminator token for how the T5 resolver picked the concrete device behind
// an "Auto" audio selection. Without it, `resolved_asrc: null` conflates "embedded
// audio" with "genuinely unresolved / old backend", so the UI can't render the
// embedded state truthfully. The exact literals are a T4/T5/T6/T7 contract.
// `ambiguous-same-device-audio` and `no-same-device-audio` are the two typed
// NON-resolutions: Auto found either several or no audio devices on the camera's
// own physical device, and CeraLive refuses to guess across devices (ADR-0008 §6).
// They REPLACE the retired `usb-alias` / `first-device` fallbacks, both of which
// could only ever name a DIFFERENT physical device's microphone.
// `no-capture-audio` is the rule-3/4 refusal: the source's fixed audio card IS
// enumerated but owns NO capture PCM (the RK3588 HDMI-RX, even with a locked
// signal), so Auto resolves to an explicit video-only stream rather than binding
// a card whose every start dies `audio-device-unavailable`.
export const resolvedAsrcReasonSchema = z.enum([
	'embedded',
	'hdmi',
	'camlink',
	'usb-same-device',
	'ambiguous-same-device-audio',
	'no-same-device-audio',
	'no-capture-audio',
	'pipeline-default',
]);
export type ResolvedAsrcReason = z.infer<typeof resolvedAsrcReasonSchema>;

const audioMixExcludedInputSchema = z.object({
	id: z.string(),
	label: z.string(),
	reason: z.enum(['unplugged', 'other_source']),
	removal_revision: audioRemovalRevisionSchema.exactOptional(),
});
export type AudioMixExcludedInput = z.infer<typeof audioMixExcludedInputSchema>;

// Full status message schema
export const statusMessageSchema = z.object({
	set_password: z.boolean().optional(),
	is_streaming: z.boolean(),
	audio_mix_active: z.boolean().optional(),
	audio_mix_excluded: z.array(audioMixExcludedInputSchema).optional(),
	// The running stream was started with "No audio", whatever pick is saved now.
	audio_off_active: z.boolean().optional(),
	stream_lifecycle: lifecycleStateSchema.optional(),
	// An eligible automatic Start is waiting, independently of engine liveness.
	automatic_start_pending: z.boolean().optional(),
	// The device settles its own Stop: a pending Stop is observed, never resent by itself.
	stop_authority: z.boolean().optional(),
	stop_restart_required: z.boolean().optional(),
	stop_restart_recovered: z.boolean().optional(),
	stop_outcome_id: z.string().nullable().optional(),
	available_updates: availableUpdatesFieldSchema,
	updating: updatingStatusSchema,
	update_state: updateStateSchema.optional(),
	// Additive (Todo 36): the packages+OS+slot-sync orchestrator's own phase,
	// a SEPARATE state machine from the legacy `update_state` above (which
	// keeps meaning exactly what it always meant — apt discovery/install
	// progress). Absent on a backend that has not started the orchestrator yet.
	update_orchestrator: updateOrchestratorWireStateSchema.optional(),
	ssh: sshStatusSchema,
	wifi: wifiStatusSchema,
	asrcs: z.array(z.string()),
	// Typed audio-source model (Task 4/6). Additive + optional beside the legacy
	// `asrcs: string[]`, which REMAINS for back-compat.
	audio_sources: z.array(audioSourceSchema).optional(),
	// Launch rows stay independent of picker keys that another device can reuse.
	active_audio: z
		.object({
			source: audioSourceSchema.nullable(),
			embedded_primary_id: requiresGatewaySchema.optional(),
			inputs: z
				.array(audioInputSettingSchema.extend({ source: audioSourceSchema.nullable() }))
				.nullable(),
		})
		.nullable()
		.optional(),
	// Currently-applied / idle-preview resolution of an "Auto" audio selection
	// (T5): the concrete device id chosen, its `reason` discriminator, and the
	// target a deferred live follow will apply at next start. All additive +
	// nullable + optional — null/absent = no Auto resolution / old backend.
	resolved_asrc: z.string().nullable().optional(),
	resolved_asrc_reason: resolvedAsrcReasonSchema.nullable().optional(),
	// The same-physical-device audio candidates behind an
	// `ambiguous-same-device-audio` reason — the exact list the UI must offer for
	// manual selection. Null/absent for every other reason.
	resolved_asrc_candidates: z.array(z.string()).nullable().optional(),
	pending_audio_follow_asrc: z.string().nullable().optional(),
	modems: modemListSchema,
});
export type StatusMessage = z.infer<typeof statusMessageSchema>;

// Partial status update schema (for broadcasts)
export const statusUpdateSchema = statusMessageSchema.partial();
export type StatusUpdate = z.infer<typeof statusUpdateSchema>;

// Remote status schema
export const remoteStatusSchema = z.union([z.literal(true), z.object({ error: z.string() })]);
export type RemoteStatus = z.infer<typeof remoteStatusSchema>;

// Per-uplink srtla_send telemetry. Mirror of LinkTelemetryEntry in
// apps/backend/src/modules/streaming/link-telemetry.ts. rtt_ms=0 and
// weight_percent=100 are valid sender constants, not sentinels.
// Whether a bonded link's PHYSICAL identity could be resolved at all.
//
// The `link_id` below is minted by ONE authority (the physical-identity module's
// `mintLinkId`). When that resolution fails there is no honest id to publish, and
// the answer is this explicit state rather than a plausible-looking one derived
// from the interface name — an ifname is not a device, so an id shaped like a
// minted one but keyed on a name silently follows the NAME across a replug and
// attributes one operator's link to another device.
//
// `resolved` is the ordinary case and is never emitted (its evidence is the
// `link_id` itself); `unmappable` is emitted so the operator surface can say
// "this link's identity is unknown" instead of showing a fabricated id or an
// unexplained blank.
export const BOND_LINK_IDENTITY_STATES = ['resolved', 'unmappable'] as const;
export const bondLinkIdentityStateSchema = z.enum(BOND_LINK_IDENTITY_STATES);
export type BondLinkIdentityState = z.infer<typeof bondLinkIdentityStateSchema>;

export const linkTelemetryEntrySchema = z.object({
	conn_id: z.string(),
	/**
	 * Todo 10's minted per-device id — THE identity a rendered row is keyed on.
	 *
	 * `conn_id` above is a POSITION in `BIND_IPS_FILE`, so a SIGHUP that
	 * republishes the bond in a different order hands the same modem a different
	 * one; keying a row on it moves an operator's numbers onto the other twin.
	 * Additive + optional: absent means the link resolved on the legacy
	 * `conn_id` rung, never that it has no identity.
	 */
	link_id: z.string().optional(),
	/**
	 * Emitted ONLY as `'unmappable'`, and only when the writer positively failed
	 * to resolve this link's physical identity. Absence is the ordinary case —
	 * either the identity resolved (proven by `link_id`) or this row came off the
	 * legacy `conn_id` rung, which makes no claim about identity either way.
	 */
	identity_state: bondLinkIdentityStateSchema.optional(),
	iface: z.string(),
	/**
	 * The physical port this link's device sits in (`USB 0-1.3.1`), derived from
	 * the writer's published `ID_PATH`. This is what tells two same-model dongles
	 * apart when they share a factory MAC, a factory subnet and a model name.
	 */
	port_label: z.string().optional(),
	/**
	 * Present ONLY when the device itself reports a serial. The bench HiLink
	 * twins do not, and one is never fabricated for them — their disambiguation
	 * is `iface` + `port_label`.
	 */
	serial: z.string().optional(),
	/**
	 * Local display classification after socket confirmation. It may use the
	 * interface name; null withdraws a previously shown class. Remote status
	 * never carries it.
	 */
	verified_kind: uplinkKindSchema.nullable().optional(),
	source_family: z.enum(['IPv4', 'IPv6']).optional(),
	/** Local-only: equals the Wi-Fi roster incarnation of this socket's radio. */
	wifi_incarnation: wifiIncarnationSchema.optional(),
	/** Local-only non-Wi-Fi evidence, not the display fallback in verified_kind. */
	summary_kind: z.enum(['ethernet', 'cellular']).optional(),
	rtt_ms: z.number(),
	nak_count: z.number(),
	weight_percent: z.number(),
	/**
	 * MEASURED wire throughput for this uplink, bits/s — srtla_send's ADR-001
	 * `bitrate_bps` (wire bytes × 8), so SRT/SRTLA headers, ACKs and
	 * retransmits are INCLUDED and this is not the pre-transport payload rate.
	 * Unlike `engine_bitrate.applied_kbps` (a setpoint) it reads ~0 when
	 * nothing is flowing. Additive + optional: absent means UNKNOWN, not zero.
	 */
	bitrate_bps: z.number().nonnegative().optional(),
	/**
	 * CUMULATIVE wire BYTES this uplink has sent this session — srtla_send's
	 * ADR-002 `bytes_sent_total`. Deliberately NOT the same kind of number as
	 * `bitrate_bps` directly above: that is bits per second and carries a
	 * mandatory ×8, this is a byte COUNT and carries none. Same accounting
	 * otherwise (SRT/SRTLA framing and retransmits included, control frames not).
	 * Additive + optional: absent means UNKNOWN, not zero.
	 */
	bytes_sent_total: z.number().int().nonnegative().optional(),
	stale: z.boolean(),
});
export type LinkTelemetryEntry = z.infer<typeof linkTelemetryEntrySchema>;

export const linkTelemetryMessageSchema = z.object({
	links: z.array(linkTelemetryEntrySchema),
	/** Existing sender-read timestamp; absent on older snapshots and fixtures. */
	lastReadMs: z.number().int().nonnegative().optional(),
	/** Local-only: never infer Wi-Fi identity from a name when proof is missing. */
	wifi_proof_required: z.literal(true).optional(),
	/** The sender read was stale, even if the cached roster had zero rows. */
	stale: z.literal(true).optional(),
	/** Active links reported by the fresh sender control snapshot, not inferred from traffic or weight. */
	active_links: z.number().int().nonnegative().optional(),
	/**
	 * Sum of every link's `bitrate_bps` — the bond's total measured wire
	 * throughput, bits/s. Summed once on the backend so consumers cannot
	 * disagree about which links count. Absent means UNKNOWN, not zero.
	 */
	measured_bps: z.number().nonnegative().optional(),
	/**
	 * CUMULATIVE wire BYTES the whole bond has sent this session — the operator's
	 * "total transferred" figure, in bytes.
	 *
	 * Unlike `measured_bps` this is NOT summed from `links[]`: it is the sender's
	 * own session accumulator, forwarded verbatim, because a link torn down by an
	 * IP-list reload leaves `links[]` while its bytes stay counted. Summing the
	 * live links would make an operator's total run backwards.
	 *
	 * It survives a per-link reconnect and a backend restart that re-adopts a
	 * running stream (the sender owns the counter, not CeraUI); it restarts at 0
	 * only on a genuinely new stream. Absent means UNKNOWN, not zero.
	 */
	bytes_sent_total: z.number().int().nonnegative().optional(),
});
export type LinkTelemetryMessage = z.infer<typeof linkTelemetryMessageSchema>;

// ── The (ip,iface) bind-map disposition, as ONE normalized stream ────────────
// The backend owns a typed-disposition producer boundary: the sender reports its
// own verdict, and for the two launch paths it structurally cannot report (a
// binary with no `--bind-map`, and a mapping the writer could not put on disk)
// CeraUI synthesizes the SAME typed values. The UI therefore reads one stream
// and NEVER infers a degradation from an absent field — inference is how "two
// modems, one link, no explanation" happened in the first place.
export const BIND_MAP_STATES = ['active', 'absent', 'degraded'] as const;

// The seven ADR-003 §6.4 reasons, spelled exactly as the sender spells them.
export const BIND_MAP_DEGRADED_REASONS = [
	'hash_mismatch',
	'malformed',
	'unknown_iface',
	'retry_exhausted',
	'missing_file',
	'unreadable',
	'unsupported',
] as const;

export const BOND_MAPPING_DISPOSITIONS = [
	'mapped',
	'retained_last_valid',
	'legacy_unique_only',
	'startup_collision_excluded',
] as const;

// Indices are `BIND_IPS_FILE` LINE positions, NOT `conn_id`s: an excluded line
// never becomes a connection, so the two numberings diverge exactly when this
// group is non-empty.
export const bondCollisionGroupSchema = z.object({
	ip: z.string(),
	effective_index: z.number().int().nonnegative(),
	excluded_indices: z.array(z.number().int().nonnegative()),
});
export type BondCollisionGroup = z.infer<typeof bondCollisionGroupSchema>;

export const bondMappingSchema = z.object({
	state: z.enum(BIND_MAP_STATES),
	reason: z.enum(BIND_MAP_DEGRADED_REASONS).optional(),
	disposition: z.enum(BOND_MAPPING_DISPOSITIONS),
	collisions: z.array(bondCollisionGroupSchema).optional(),
	// Which half of the producer boundary answered. Diagnostic, never a gate.
	source: z.enum(['sender', 'writer']),
});
export type BondMapping = z.infer<typeof bondMappingSchema>;

// Engine store-and-forward (egress-spool) telemetry. Additive cerastream Status
// fields (cerastream Task 32): present only when the engine advertises buffering.
// `active` toggles the calm "buffering — store & forward" HUD indicator; the byte
// counters are informational. snake_case mirrors the engine wire shape so the
// backend passes it through untransformed.
export const bufferingStatusSchema = z.object({
	active: z.boolean(),
	spooled_bytes: z.number().nonnegative().optional(),
	data_headroom_bytes: z.number().nonnegative().optional(),
	disk_warning: z.boolean().optional(),
});
export type BufferingStatus = z.infer<typeof bufferingStatusSchema>;

// The engine's adaptive bitrate reading: the rate cerastream has APPLIED to the
// encoder right now (`applied_kbps`) beside the CEILING it was given
// (`ceiling_kbps`). Two different quantities, and conflating them is precisely
// the confusion this field exists to remove.
//
// `config.max_br` is the operator's REQUEST — CeraUI sends it verbatim as the
// engine's `bitrate.max_bitrate`. cerastream's adaptive controller then drives
// the encoder anywhere between `bitrate.min_bitrate` (300 kbps) and that ceiling
// on a 20 ms loop fed by SRT RTT / send-buffer depth / packet loss, and reports
// the outcome on its own `bitrate` event. A 5000 kbps request on a link that
// cannot sustain it therefore runs at ~3000 kbps — correct, protective behaviour
// that CeraUI previously had no way to show, because every surface fell back to
// the ceiling and reported the request as if it were the result.
//
// `applied_kbps` is an ENCODER TARGET, not a measurement of bytes on the wire.
// It is the adaptive controller's own setpoint, so it holds a steady number even
// when ZERO frames are reaching the network — proven on a board reading 4100
// through a 30 s session that carried no media at all. Measured throughput is
// `linkTelemetry.measured_bps` (and `netif.tx_bps` for the whole interface);
// render this one as "Target", never as "the bitrate".
//
// Unlike `buffering` / `active_encode` this is NOT a verbatim pass-through of a
// `status` frame field — it is assembled from a separate event topic, so the
// names state their unit and their role rather than mirroring the engine's
// unit-less `current_bitrate` / `max_bitrate`. Additive + nullable + optional,
// so an engine that emits no `bitrate` event surfaces nothing at all and
// consumers keep their existing configured-ceiling fallback.
export const engineBitrateSchema = z.object({
	/** What the adaptive controller has set the encoder to right now, kbps. */
	applied_kbps: z.number().nonnegative(),
	/** The ceiling the engine was started/reloaded with, kbps. */
	ceiling_kbps: z.number().nonnegative(),
});
export type EngineBitrate = z.infer<typeof engineBitrateSchema>;

// Realized runtime encode reported by the engine on the `status` event
// (cerastream `ActiveEncode`, cerastream Todo 10). Reflects the RESOLVED graph
// (post platform-default/override), NOT the requested StartParams. Additive +
// nullable+optional on the status response — an older engine that never emits it
// surfaces no field (same capability-gate pattern as `buffering` above).
// snake_case mirrors the engine wire shape so the backend passes it through.
export const activeEncodeSchema = z.object({
	switch_targets: z.array(sessionSwitchTargetSchema).optional(),
	// Engine-owned capture resilience state. Compose the producer schema so CeraUI
	// cannot silently strip a future published capture-status field.
	capture: captureStatusSchema.optional(),
	// The running shape and the smallest tier holding `resolution` (cerastream
	// 0.35.0), only on a stream that chose a shape. Open strings, as on the wire.
	picture_shape: z.string().optional(),
	tier: z.string().optional(),
	codec: z.string(),
	resolution: z.string(),
	framerate: z.number(),
	active_input: z.string().optional(),
	decoder: z.string().optional(),
	// Codec of the incoming/decoded source before re-encode (e.g. "h264"), when
	// the engine reports it. Additive + optional — absent on a legacy engine.
	input_codec: z.string().optional(),
	route_reason: z.string().optional(),
	// True on a same-codec passthrough graph (no re-encode; camera fixes the
	// bitrate); absent/false on transcode. Additive + optional (cerastream 0.5.0).
	passthrough: z.boolean().optional(),
});
export type ActiveEncode = z.infer<typeof activeEncodeSchema>;

// What the LIVE session's PREVIEW branch is actually encoding with (cerastream
// `PreviewEncoderRealized`, `status.preview_encoder_realized`). A sibling of
// `active_encode`, never nested inside it: preview and egress are different graph
// branches and are independently absent.
//
// Read `selected_element` and `realized_element` as a PAIR — that pairing is the
// whole informational content. `selected` absent + software realized means the
// board publishes no preview encoder at all; `selected` present + software
// realized with NO `fallback_reason` means the operator chose software on a
// capable board; the same pair WITH a reason is a genuine fallback.
//
// The field being ABSENT is a fourth, distinct reading — "no preview branch, or a
// legacy engine" — and is NOT `mode: "software"` and NOT
// `capabilities.preview.preview_hw_capability === false`. None of the four may be
// defaulted into another: doing so either hides a working control or offers one
// the board cannot honor. Additive + nullable + optional, so an engine that never
// reports it surfaces nothing at all.
export const previewEncodeFallbackSchema = z.discriminatedUnion('code', [
	z.object({ code: z.literal('factory-missing') }),
	z.object({ code: z.literal('property-failure'), property: z.string() }),
]);
export type PreviewEncodeFallback = z.infer<typeof previewEncodeFallbackSchema>;

export const previewEncoderRealizedSchema = z.object({
	/** Element the board's HAL descriptor publishes; absent ⇒ it publishes none. */
	selected_element: z.string().optional(),
	/** Element actually built into the preview branch, e.g. "x264enc". */
	realized_element: z.string(),
	/** The encoder family actually realized — the ACTIVE mode, never the request. */
	mode: previewEncodeModeSchema,
	/** Why a hardware request is running in software; absent is the normal case. */
	fallback_reason: previewEncodeFallbackSchema.optional(),
});
export type PreviewEncoderRealized = z.infer<typeof previewEncoderRealizedSchema>;

// The `unavailable_reason` value carried by a protocol whose gateway is running
// but has no reachable LAN/hotspot address to advertise (e.g. modem-only
// connectivity). A modem/WWAN IP is NEVER advertised — the ingress firewall drops
// those paths, so publishing one would be a lie.
export const NETWORK_INGEST_NO_ADDRESS_REASON = 'no_lan_or_hotspot_address';

// Which gateway topology currently serves SRT (Task 16, B2 fleet transition):
// the standalone `srt-live-transmit` unit (OLD) or MediaMTX terminating both
// RTMP and SRT (NEW). Recorded so a consumer distinguishes them without probing.
export const SRT_GATEWAY_TOPOLOGIES = ['mediamtx', 'srt-live-transmit'] as const;
export type SrtGatewayTopology = (typeof SRT_GATEWAY_TOPOLOGIES)[number];

// Network-ingest gateway status surface (Task 16). Four per-protocol states:
//   1. the whole protocol is `null` — the board's capability source kinds exclude
//      it (an N100 profile without `srt` → `srt: null`);
//   2. `{ service_active: false, url }` — the baked-in gateway unit is down;
//   3. `{ service_active: true, url }` — fully reachable at the LAN/hotspot url;
//   4. `{ service_active, url: null, unavailable_reason: "no_lan_or_hotspot_address" }`
//      — the protocol is offered but NO LAN/hotspot address exists (modem-only),
//      so there is no url to publish to — surfaced disabled-with-reason, never
//      hidden and never a modem IP.
// `url` is nullable + `unavailable_reason`/`gateway` optional; all additive, so a
// legacy client still parses the object. `gateway` is the SRT serving topology
// (set only on SRT, only when available); RTMP never sets it.
export const networkIngestProtocolSchema = z.object({
	service_active: z.boolean(),
	url: z.string().nullable(),
	unavailable_reason: z.literal(NETWORK_INGEST_NO_ADDRESS_REASON).optional(),
	gateway: z.enum(SRT_GATEWAY_TOPOLOGIES).optional(),
	// The operator disabled this protocol in Settings (desired-state control). The
	// unit is stopped by the desired-state reconciler; `service_active` stays the
	// UNIT truth (a NEW-topology shared unit may still run for the sibling
	// protocol). Additive-optional, present ONLY when true — which is safe here
	// because `status` entries are replaced wholesale, unlike the `netif` merge
	// that made `policy_route_missing` need an explicit `false` to retract.
	operator_disabled: z.boolean().optional(),
});
export type NetworkIngestProtocol = z.infer<typeof networkIngestProtocolSchema>;

export const networkIngestSchema = z.object({
	rtmp: networkIngestProtocolSchema.nullable(),
	srt: networkIngestProtocolSchema.nullable(),
});
export type NetworkIngest = z.infer<typeof networkIngestSchema>;

// ─── enumerated-but-driverless wireless / Bluetooth adapters ────────────────
//
// An adapter the kernel enumerated but bound NO driver to produces no network
// interface, no wiphy and no modem, so every other surface on the wire is
// structurally blind to it and the operator reads an empty Wi-Fi/Bluetooth
// section as "nothing is plugged in". These rows exist to say otherwise.
//
// SCOPE: sysfs can only report what the kernel ENUMERATED. A PCIe function that
// never comes up at all is invisible here — that is documented, not a gap.
export const UNCLAIMED_ADAPTER_BUSES = ['pci', 'usb'] as const;
export const unclaimedAdapterBusSchema = z.enum(UNCLAIMED_ADAPTER_BUSES);
export type UnclaimedAdapterBus = z.infer<typeof unclaimedAdapterBusSchema>;

// A GUESS, and named as one: a class code says what the silicon registered
// itself as, never what the part is. `wireless` is the honest floor for a USB
// device in the Wireless Controller class whose subclass/protocol pair does not
// name the Bluetooth programming interface.
export const UNCLAIMED_ADAPTER_KINDS = ['wifi', 'bluetooth', 'wireless'] as const;
export const unclaimedAdapterKindSchema = z.enum(UNCLAIMED_ADAPTER_KINDS);
export type UnclaimedAdapterKind = z.infer<typeof unclaimedAdapterKindSchema>;

const HEX_ID_RE = /^[0-9a-f]{4}$/;

export const unclaimedAdapterSchema = z.object({
	bus: unclaimedAdapterBusSchema,
	/** Lowercase 4-hex PCI/USB vendor id — the only identity such a device has. */
	vendorId: z.string().regex(HEX_ID_RE),
	/** Lowercase 4-hex PCI device / USB product id. */
	deviceId: z.string().regex(HEX_ID_RE),
	kind: unclaimedAdapterKindSchema,
});
export type UnclaimedAdapter = z.infer<typeof unclaimedAdapterSchema>;

// Status response message schema (what server sends)
export const statusResponseSchema = z.object({
	is_streaming: z.boolean().optional(),
	audio_mix_active: z.boolean().optional(),
	audio_mix_excluded: z.array(audioMixExcludedInputSchema).optional(),
	// The running stream was started with "No audio", whatever pick is saved now.
	audio_off_active: z.boolean().optional(),
	stream_lifecycle: lifecycleStateSchema.optional(),
	automatic_start_pending: statusMessageSchema.shape.automatic_start_pending,
	// The device settles its own Stop: a pending Stop is observed, never resent by itself.
	stop_authority: z.boolean().optional(),
	stop_restart_required: z.boolean().optional(),
	stop_restart_recovered: z.boolean().optional(),
	stop_outcome_id: z.string().nullable().optional(),
	available_updates: availableUpdatesFieldSchema.optional(),
	updating: updatingStatusSchema.optional(),
	update_state: updateStateSchema.optional(),
	update_orchestrator: updateOrchestratorWireStateSchema.optional(),
	ssh: sshStatusSchema.optional(),
	wifi: wifiStatusSchema.optional(),
	modems: modemListSchema.optional(),
	asrcs: z.array(z.string()).optional(),
	// Typed audio-source model (Task 4/6). Additive + optional beside the legacy
	// `asrcs: string[]`, which REMAINS for back-compat.
	audio_sources: z.array(audioSourceSchema).optional(),
	active_audio: statusMessageSchema.shape.active_audio,
	// "Auto" audio resolution mirror (T5) — same additive/nullable/optional
	// contract as on statusMessageSchema above.
	resolved_asrc: z.string().nullable().optional(),
	resolved_asrc_reason: resolvedAsrcReasonSchema.nullable().optional(),
	resolved_asrc_candidates: z.array(z.string()).nullable().optional(),
	pending_audio_follow_asrc: z.string().nullable().optional(),
	set_password: z.boolean().optional(),
	remote: remoteStatusSchema.optional(),
	linkTelemetry: linkTelemetryMessageSchema.nullable().optional(),
	/** An active watcher is waiting for its first snapshot. False when no watcher is running or a snapshot exists. */
	link_telemetry_waiting: z.boolean().optional(),
	// Published as an EXPLICIT value (null when there is no bond to describe) on
	// every frame, never present-only-when-degraded: the frontend status merge
	// preserves an omitted field, so a raise-only band could never be retracted —
	// the `policy_route_missing` latch, exactly.
	bond_mapping: bondMappingSchema.nullable().optional(),
	buffering: bufferingStatusSchema.nullable().optional(),
	active_encode: activeEncodeSchema.nullable().optional(),
	// CeraUI binding for a temporary output edit, not an engine field.
	program_session: z.uuid().nullable().optional(),
	// While a layout waits for its main camera: the sources that have Switch, and whether it can
	// be pressed now. False while the device still checks which camera has that id. One that it
	// cannot name is left out. The one on air is here only if its Switch swaps the pair. Null
	// when no layout waits.
	layout_switch: z.record(z.string(), z.boolean()).nullable().optional(),
	engine_bitrate: engineBitrateSchema.nullable().optional(),
	preview_encoder_realized: previewEncoderRealizedSchema.nullable().optional(),
	network_ingest: networkIngestSchema.nullable().optional(),
	// The cellular composition root has not committed a backend yet, so every
	// `modems.*` procedure answers the typed CELLULAR_STACK_INITIALIZING and the
	// modem list is legitimately empty. Published as an EXPLICIT boolean on every
	// frame (never present-only-when-true): the frontend status merge preserves an
	// omitted field, so a true-only flag could be raised and never lowered — the
	// `policy_route_missing` latch, exactly. Absent = an older backend.
	cellular_initializing: z.boolean().optional(),
	// Every enumerated wireless/BT adapter this host bound NO driver to. Emitted
	// as an EXPLICIT array — `[]` included — from the moment the probe has run,
	// so a consumer can tell "every adapter is driven" (a positive answer) from
	// "this device never answered" (an older backend, or a boot that has not
	// reached the first probe). Absence therefore means UNASKED, never all-clear.
	unclaimed_adapters: z.array(unclaimedAdapterSchema).optional(),
	// Local pushes only. Absence means no walk yet, not an empty bus.
	usb_devices: usbDevicesWireSchema.optional(),
	usb_events: usbEventsWireSchema.optional(),
});
export type StatusResponse = z.infer<typeof statusResponseSchema>;
