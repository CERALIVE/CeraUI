// Protocol, socket, and version constants for the cerastream control IPC.
// These are CONTRACT values (ADR-0002 / schema.md), not implementation logic —
// they are the stable wire/runtime literals every consumer derives from.

/** JSON-RPC handshake protocol major. Bumped only on a breaking schema change. */
export const PROTOCOL_VERSION = 'cerastream-ipc/1' as const;

/**
 * Wire-schema contract version, pinned cross-language with the Rust engine
 * (`crates/cerastream-ipc/src/constants.rs`) and the conformance fixtures. It
 * versions the JSON message shapes — NOT the npm release line, which is the CalVer
 * in `package.json` (see CHANGELOG "Versioning"). The schema shape is frozen and
 * additive-only within protocol major `cerastream-ipc/1` (ADR-0002 §4); this value
 * only moves when the wire schema itself does, in lockstep across both languages.
 */
export const SCHEMA_VERSION = '0.36.0' as const;

/** Known session route reasons; the wire schema accepts future strings too. */
export const ROUTE_REASONS = [
	'passthrough',
	'passthrough-off',
	'adaptive-active',
	'gop-too-long',
	'gop-unknown',
	'not-compressed',
	'cross-codec',
	'overlay-enabled',
	'caps-change',
	'composition',
	'passthrough-suspended',
	'camera-close-slow',
] as const;

/** Mirrors the Rust bound derived from 3 × teardown + 2 × (build + connect + play + gate). */
export const INTERNAL_TRANSITION_WORST_CASE_BOUND_MS = 65_000;

/** Control socket directory. systemd `RuntimeDirectory=cerastream`. */
export const DEFAULT_IPC_DIR = '/run/cerastream' as const;

/** Env override for the IPC dir (tests/dev). Defaults to {@link DEFAULT_IPC_DIR}. */
export const IPC_DIR_ENV = 'CERASTREAM_IPC_DIR' as const;

/** Control-plane socket basename (JSON-RPC 2.0 / NDJSON). */
export const CONTROL_SOCKET_NAME = 'control.sock' as const;

/** Legacy v1 basename. The engine uses a loopback WebSocket for preview. */
export const PREVIEW_SOCKET_NAME = 'preview.sock' as const;

/** Default control-plane socket path. */
export const CONTROL_SOCKET_PATH = '/run/cerastream/control.sock' as const;

/** Frozen v1 descriptor value, not a listening socket. */
export const PREVIEW_SOCKET_PATH = '/run/cerastream/preview.sock' as const;

/** Per-line framing cap (ADR-0002 §1): an oversized line is a fatal protocol error. */
export const MAX_LINE_BYTES = 1024 * 1024; // 1 MiB

/** Upper bound (ms) for `reload-config.audio.delay_ms`. Mirrors the Rust `AUDIO_DELAY_MAX_MS` and CeraUI's `AUDIO_DELAY_MAX`. */
export const AUDIO_DELAY_MAX_MS = 2000;

/** Audio mix policy constants; wire schemas retain the Rust primitive ranges. */
export const AUDIO_MIX_MAX_INPUTS = 4;
export const AUDIO_MIX_MAX_TRACKS = 4;
export const AUDIO_GAIN_DB_MIN = -60;
export const AUDIO_GAIN_DB_MAX = 12;
export const COMPOSITION_RECT_MIN = 0.125;

/** Negotiated feature tokens; availability is reported by the engine. */
export const AUDIO_MIX_FEATURE = 'audio-mix' as const;
export const COMPOSITION_GEOMETRY_FEATURE = 'composition-geometry' as const;
/** Require the running engine's token before sending null capture selectors. */
export const CAPTURE_SELECTION_CLEAR_FEATURE = 'capture-selection-clear' as const;
export const ATTEMPT_SCOPED_START_FEATURE = 'attempt-scoped-start' as const;
export const PREPARE_START_FENCE_FEATURE = 'prepare-start-fence' as const;
/** The running engine can hydrate a status subscription with its current lifecycle. */
export const STATUS_SNAPSHOT_FEATURE = 'status-snapshot' as const;
/**
 * `set-meter-targets` meters each local input while idle and reports
 * `audio-level.input_states`.
 */
export const AUDIO_IDLE_INPUT_METERS_FEATURE = 'audio-idle-input-meters' as const;
/**
 * `switch-audio.input_id` re-binds a running mix leg, Start accepts the Source and
 * silent Source legs, and `get-audio-mix` reads the session. Advertised only with
 * {@link AUDIO_MIX_FEATURE}.
 */
export const AUDIO_MIX_SOURCE_FOLLOW_FEATURE = 'audio-mix-source-follow' as const;
/** The running engine can observe qualified microphone reports before Start. */
export const MIC_ROUTE_CHECK_FEATURE = 'mic-route-check' as const;

/** Reserved `switch-audio.audio_input_id` that binds the addressed leg to silence. */
export const AUDIO_SILENCE_INPUT_ID = 'silence' as const;
/** Reserved Start input id of the Source leg; its `device` names what it captures. */
export const AUDIO_SOURCE_INPUT_ID = 'source' as const;
/** Reserved Start input id of a Source leg built from silence (`silent: true`). */
export const AUDIO_SILENT_SOURCE_INPUT_ID = 'silent-source' as const;

/**
 * SRT receive-latency capability range (ms) reported by `get-capabilities`
 * (`latency_range`). Latency is a CONTINUOUS control wired to `SRTO_LATENCY`,
 * applied on (re)connect; CeraUI renders these as the slider's min/default/max.
 * `MAX` is the device-recommended ceiling; a receiver may advertise a lower cap.
 * Mirror the Rust `LATENCY_MIN_MS` / `LATENCY_DEFAULT_MS` / `LATENCY_MAX_MS`.
 */
export const LATENCY_MIN_MS = 100;
export const LATENCY_DEFAULT_MS = 1500;
export const LATENCY_MAX_MS = 5000;

/**
 * Recommended SRT FEC sender full-config string for `srtConfig.fec`. The sender
 * defines the complete matrix (staircase 10×10, ARQ on-request); a CeraLive
 * receiver sets just `fec` and adopts it (one-sided negotiation). The device
 * applies it to `SRTO_PACKETFILTER` ONLY against a known FEC-capable receiver.
 * Mirrors the Rust `DEFAULT_FEC_CONFIG`.
 */
export const DEFAULT_FEC_CONFIG = 'fec,layout:staircase,rows:10,cols:10,arq:onreq' as const;

/**
 * The v1 SRT receive-profile catalog: the preset ids `get-capabilities`
 * advertises in `supported_profiles`. A profile is a named preset CeraUI expands
 * to an SRT/bitrate config; the resolver and the Stream Tuning card read this list
 * to gate which presets the device offers. Mirrors the Rust `SUPPORTED_PROFILES`.
 */
export const SUPPORTED_PROFILES = [
	'balanced',
	'low-latency',
	'resilient',
	'classic',
	'low-latency-fec',
] as const;

/**
 * Version of the profile catalog {@link SUPPORTED_PROFILES} comes from (semver),
 * echoed by `get-capabilities` as `profile_catalog_version`. Bumped when the preset
 * set or any preset's meaning changes. Mirrors the Rust `PROFILE_CATALOG_VERSION`.
 */
export const PROFILE_CATALOG_VERSION = '1.0.0' as const;

/**
 * PipeWire-backed audio capture: the engine addresses capture nodes by
 * `node.name`/`object.serial`, so a source with no ALSA card — a Bluetooth
 * microphone is the first one — is selectable as an ordinary node. Unlike the
 * other tokens this one describes the engine's RUNNING configuration, so an
 * engine configured for ALSA omits it even though this catalog lists it. Mirrors
 * the Rust `PIPEWIRE_CAPTURE_FEATURE`.
 */
export const PIPEWIRE_CAPTURE_FEATURE = 'pipewire-capture' as const;

/** Two-leg RK3588 composition, emitted only after `rgacompositor` passes READY. */
export const COMPOSITION_FEATURE = 'composition' as const;

/**
 * Lifecycle frames carry the engine's `stream_id`, `vacant`, `stop_cause` and
 * `last_end`; `subscribe-events` accepts `authority`, `stop` a target and cause,
 * and `reload-config` `live_only`.
 */
export const LIFECYCLE_AUTHORITY_FEATURE = 'lifecycle-authority' as const;

/**
 * `change-config` accepts `receipt`; `get-change-receipt` reads the kept terminal
 * by exact key and `ack-change-receipt` retires it.
 */
export const CHANGE_RECEIPT_FEATURE = 'change-receipt' as const;

/**
 * The engine honors `start.video_passthrough: "on"`, the only value that can send
 * a camera's own stream untouched. Mirrors the Rust `VIDEO_PASSTHROUGH_ON_FEATURE`.
 */
export const VIDEO_PASSTHROUGH_ON_FEATURE = 'video-passthrough-on' as const;

/**
 * `start` and `change-config` accept `picture_shape` (0.35.0). Advertised only
 * where the converter can paint black bars, so an engine without it must never
 * be sent a shape. Mirrors the Rust `PICTURE_SHAPE_FEATURE`.
 */
export const PICTURE_SHAPE_FEATURE = 'picture-shape' as const;

/**
 * `start` accepts `source_orientation` (0.36.0), and so does the idle preview's
 * start frame. Advertised with the same converter as `picture-shape`. Start only:
 * never part of `change-config`. Mirrors the Rust `SOURCE_ORIENTATION_FEATURE`.
 */
export const SOURCE_ORIENTATION_FEATURE = 'source-orientation' as const;

/** Live encoded resolution and framerate changes keep the serving camera. */
export const LIVE_PROGRAM_OUTPUT_FEATURE = 'live-program-output' as const;

/**
 * Named engine features `get-capabilities` advertises in `features`. This is the
 * fail-closed negotiation contract: CeraUI sends a new out-of-schema field ONLY
 * when its feature is listed, so an engine that predates a feature (and silently
 * ignores the field) never applies a semantic the caller assumed. Mirrors the
 * Rust `ENGINE_FEATURES`.
 *
 * This is the full CATALOG. Gate on the token in the engine's own `features`
 * array, never on membership here — a configuration-dependent token is filtered
 * out of the response the engine actually sends.
 */
export const ENGINE_FEATURES = [
	'video-passthrough',
	'input-mode',
	'audio-pcm-spec',
	PIPEWIRE_CAPTURE_FEATURE,
	COMPOSITION_FEATURE,
	'capture-standby',
	'failover-rate-policy',
	COMPOSITION_GEOMETRY_FEATURE,
	AUDIO_MIX_FEATURE,
	CAPTURE_SELECTION_CLEAR_FEATURE,
	ATTEMPT_SCOPED_START_FEATURE,
	STATUS_SNAPSHOT_FEATURE,
	AUDIO_IDLE_INPUT_METERS_FEATURE,
	AUDIO_MIX_SOURCE_FOLLOW_FEATURE,
	MIC_ROUTE_CHECK_FEATURE,
	LIFECYCLE_AUTHORITY_FEATURE,
	CHANGE_RECEIPT_FEATURE,
	VIDEO_PASSTHROUGH_ON_FEATURE,
	PREPARE_START_FENCE_FEATURE,
	PICTURE_SHAPE_FEATURE,
	SOURCE_ORIENTATION_FEATURE,
	LIVE_PROGRAM_OUTPUT_FEATURE,
] as const;

/** Engine binary name (systemd-owned; CeraUI never spawns it — ADR-0005). */
export const CERASTREAM_BIN = 'cerastream' as const;

// ---- config defaults (mirror ceracoder, the engine being replaced) ----
export const DEFAULT_MIN_BITRATE = 300; // kbps
export const DEFAULT_MAX_BITRATE = 6000; // kbps
export const DEFAULT_SRT_LATENCY = 2000; // ms
export const DEFAULT_BALANCER = 'adaptive' as const;
