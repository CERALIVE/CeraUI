/**
 * System Zod schemas (sensors, revisions, SSH, updates)
 */
import { z } from 'zod';

// Sensors status schema
export const sensorsStatusSchema = z.object({
	'SoC temperature': z.string(),
	'SoC current': z.string().optional(),
	'SoC voltage': z.string().optional(),
	'SRT ingest': z.string().nullable().optional(),
	rtmpIngestStats: z.record(z.string(), z.string()).optional(),
});
export type SensorsStatus = z.infer<typeof sensorsStatusSchema>;

// Revisions schema.
//
// `kernel` (the board's running `uname -r`) and `cerastream` (the engine version
// read live off the IPC `hello` handshake) are additive-optional: a status
// snapshot taken before the first engine probe resolves carries neither, and the
// dialog renders only the rows it was actually given rather than inventing a
// placeholder for a value the device has not established.
export const revisionsSchema = z.object({
	ceralive: z.string(),
	srtla: z.string(),
	bun: z.string(),
	kernel: z.string().optional(),
	cerastream: z.string().optional(),
	'CERALIVE image': z.string().optional(),
});
export type Revisions = z.infer<typeof revisionsSchema>;

// The value the backend publishes for `cerastream` when the engine cannot be
// reached. It is PROSE, not a version, so a consumer that renders it in a
// version slot presents "engine unreachable" as though it were a build number.
// Shared here rather than kept backend-local precisely because both sides need
// to agree on it — the producer writes it and every consumer must recognise it.
export const ENGINE_UNREACHABLE_REVISION = 'engine unreachable';

// SSH status schema
//
// `active` and `enabled` are TWO INDEPENDENT AXES and must never be collapsed:
// `active` is "is sshd running right now" (`systemctl is-active`), `enabled` is
// "will systemd start it at the next boot" (`systemctl is-enabled`). A device
// can be — and on the bench board WAS — `active: true, enabled: false`, which
// reads as healthy and silently loses SSH on the next reboot.
export const sshStatusSchema = z.object({
	user: z.string(),
	// Optional: the backend omits `user_pass` when the shadow hash is unreadable
	// (it cannot prove whether the password differs), so the field can be absent
	// on the wire. Consumers must treat an absent value as "unknown".
	user_pass: z.boolean().optional(),
	active: z.boolean(),
	// REQUIRED, and explicit on every status object — never omitted-when-false.
	// The consumer status merge preserves an omitted optional field, so a
	// present-only-when-true flag could be raised and never lowered (the
	// `policy_route_missing` latch, exactly).
	enabled: z.boolean(),
});
export type SshStatus = z.infer<typeof sshStatusSchema>;

// SSH boot-persistence input (`systemctl enable|disable ssh`, never `--now`).
// `.strict()` because this mutation decides whether an operator keeps remote
// access after a reboot: an unknown extra key must be REJECTED, not ignored.
export const sshPersistentInputSchema = z
	.object({
		enabled: z.boolean(),
	})
	.strict();
export type SshPersistentInput = z.infer<typeof sshPersistentInputSchema>;

// Available updates schema
export const availableUpdatesSchema = z.object({
	package_count: z.number(),
	download_size: z.string().optional(),
});
export type AvailableUpdates = z.infer<typeof availableUpdatesSchema>;

// One package instance an install was launched to reach, as its pinned
// simulation printed it: the name apt-get was given, the candidate's own
// architecture, and the version installed before (absent: none was).
export const updateTargetSchema = z.object({
	name: z.string(),
	version: z.string(),
	arch: z.string(),
	from: z.string().optional(),
});
export type UpdateTarget = z.infer<typeof updateTargetSchema>;

// Update progress schema
export const updateProgressSchema = z.object({
	downloading: z.number(),
	unpacking: z.number(),
	setting_up: z.number(),
	total: z.number(),
	// The share of the phase above that APT's transcript proves done. A running
	// transaction never reports 100: only a successful `result` completes it.
	percent: z.number().int().min(0).max(99).optional(),
	// The exact vector this install was launched with, on every frame of the
	// process that launched it once known; absent where none is known.
	targets: z.array(updateTargetSchema).max(512).optional(),
	// The run's start (epoch ms) on every frame of the process that started
	// it: a different value is another run. A process that recovered the unit
	// after a restart does not know it and sends none.
	run: z.number().int().optional(),
	// `0` marks completion; a string carries the apt failure message the update
	// loop broadcasts before clearing state.
	result: z.union([z.number(), z.string()]).optional(),
});
export type UpdateProgress = z.infer<typeof updateProgressSchema>;

// Updating status schema (can be boolean, null, or progress object)
export const updatingStatusSchema = z.union([z.boolean(), z.null(), updateProgressSchema]);
export type UpdatingStatus = z.infer<typeof updatingStatusSchema>;

// =============================================================================
// Unified update state machine (Todo 24)
// =============================================================================
// Single source of truth for update availability + lifecycle. Both the backend
// notification producer AND the frontend UpdatesDialog derive from this one wire
// value, so the dialog already shows an available update with no manual re-check.
// `available_updates`/`updating` stay on the wire (back-compat) but are computed
// from the SAME backend signals this state derives from.

// Semantic identity (Todo-23 dismissal key source): a NEW `version` re-notifies
// even if the previous update was dismissed.
export const updateIdentitySchema = z.object({
	version: z.string(),
	packages: z.array(z.string()),
});
export type UpdateIdentity = z.infer<typeof updateIdentitySchema>;

// Why a CHECK could not complete — NOT the same as `failed` (an install that ran
// and failed). A check failure means the device could not establish whether an
// update exists, so answering "up to date" would be a lie.
// `refresh_failed`: `apt-get update` exited non-zero (repos unreachable, apt lock).
// `discovery_failed`: refresh was fine, `dist-upgrade --assume-no` was unreadable.
// `repos_unreachable`: the pre-flight reachability probe found NO usable address
//   family, so apt was never spawned — distinct from `refresh_failed`, which is
//   apt itself reporting a failure after it ran.
// `captive_portal`: a configured origin answered with a redirect to a foreign
//   host (or apt reported the matching sign-in symptom), so the device is behind
//   a sign-in page rather than off the network.
export const UPDATE_CHECK_FAILURE_REASONS = [
	'refresh_failed',
	'discovery_failed',
	'repos_unreachable',
	'captive_portal',
] as const;
export const updateCheckFailureReasonSchema = z.enum(UPDATE_CHECK_FAILURE_REASONS);
export type UpdateCheckFailureReason = z.infer<typeof updateCheckFailureReasonSchema>;

// Per-family APT reachability verdict. These are the values the device's
// `classifyProbe` emits, so the probing module's own type IS this enum, imported
// from `@ceraui/rpc` rather than re-declared locally. `captive` is the per-family
// fold of a captive-portal redirect on ANY configured origin.
export const APT_FAMILY_PROBE_RESULTS = [
	'ok',
	'blocked',
	'no_route',
	'dns_failed',
	'captive',
	'unknown',
	'probe_unavailable',
	'credentials_invalid',
] as const;
export const aptFamilyProbeSchema = z.enum(APT_FAMILY_PROBE_RESULTS);
export type AptFamilyProbe = z.infer<typeof aptFamilyProbeSchema>;

// The reachability block that rides an `update_state` frame.
//
// BOTH families are REQUIRED, never present-only-when-true: a family published
// only when it answered `ok` could be raised and never lowered by a consumer that
// merges (the `policy_route_missing` latch), and "IPv6 was not mentioned" would be
// indistinguishable from "IPv6 is fine". `unknown` is the honest value for a
// family nothing probed.
//
// `used` describes the routing decision, not the number of healthy families.
// The legacy selector can use `any`; a pinned transaction picks `ipv4` or
// `ipv6` even when both are `ok`. `none` means no family was selected.
export const aptReachabilitySchema = z.object({
	ipv4: aptFamilyProbeSchema,
	ipv6: aptFamilyProbeSchema,
	used: z.enum(['ipv4', 'ipv6', 'any', 'none']),
});
export type AptReachability = z.infer<typeof aptReachabilitySchema>;

// Which layer of the image a package belongs to. `app` is the first-party set the
// device may install on its own; `platform` ships with the next OS image and is
// INFORMATIONAL ONLY — it never reaches an install argv.
export const UPDATE_LAYERS = ['app', 'platform'] as const;
export const updateLayerSchema = z.enum(UPDATE_LAYERS);
export type UpdateLayer = z.infer<typeof updateLayerSchema>;

// Per-package detail for the `available` arm. `layer`, `kept_back` and
// `actionable` are independently optional so a producer that classified nothing
// still parses, and `kept_back` is `z.literal(true)` rather than a boolean: apt
// reports the kept-back SET, so the absence of the key is the only way to say
// "not kept back" — a `false` would be a claim nothing measured.
//
// `actionable` is the DERIVED verdict `layer === 'app' && !kept_back`, published
// rather than re-derived so the device and every consumer answer the install
// question identically. It IS a plain boolean, because unlike `kept_back` both
// values are measured: a platform or kept-back row is positively not installable.
// It stays optional only so a pre-classification frame keeps parsing; a producer
// that emits `packages` at all emits it on every entry.
export const updatePackageSchema = z.object({
	name: z.string(),
	version: z.string().optional(),
	origin: z.string().optional(),
	layer: updateLayerSchema.optional(),
	kept_back: z.literal(true).optional(),
	actionable: z.boolean().optional(),
});
export type UpdatePackage = z.infer<typeof updatePackageSchema>;

export const UPDATE_PREFLIGHT_REASONS = [
	'insufficient_space',
	'apt_config_failed',
	'archive_path_invalid',
	'probe_failed',
	'probe_no_uri_rows',
	'probe_uri_size_malformed',
	'probe_delta_malformed',
	'stat_failed',
	'statfs_failed',
	'value_out_of_range',
	'pre_clean_failed',
] as const;
export const updatePreflightReasonSchema = z.enum(UPDATE_PREFLIGHT_REASONS);
export type UpdatePreflightReason = z.infer<typeof updatePreflightReasonSchema>;

export const updateStateSchema = z.discriminatedUnion('kind', [
	// `checked_at` (epoch ms) is the operator's evidence a check actually ran: a
	// successful check that changes nothing is otherwise indistinguishable from a
	// dead button — same "up to date" line either way.
	z.object({
		kind: z.literal('idle'),
		checked_at: z.number().optional(),
		reachability: aptReachabilitySchema.optional(),
	}),
	z.object({
		kind: z.literal('checking'),
		checked_at: z.number().optional(),
		reachability: aptReachabilitySchema.optional(),
	}),
	z.object({
		kind: z.literal('check_failed'),
		reason: updateCheckFailureReasonSchema,
		checked_at: z.number().optional(),
		reachability: aptReachabilitySchema.optional(),
	}),
	z.object({
		kind: z.literal('available'),
		identity: updateIdentitySchema,
		package_count: z.number(),
		download_size: z.string().optional(),
		checked_at: z.number().optional(),
		reachability: aptReachabilitySchema.optional(),
		// A SIBLING of `identity.packages`, never a replacement: that `string[]` is
		// the Todo-23 dismissal-key source and stays byte-unchanged. A legacy frame
		// omitting this key must keep parsing.
		packages: z.array(updatePackageSchema).optional(),
		// How many of those entries the device may actually install. `0` is a real
		// answer, not an absence — a platform-only or kept-back-only discovery still
		// emits this arm so the informational band renders, and the Install path is
		// gated strictly on this count rather than on `package_count`.
		actionable_count: z.number().optional(),
	}),
	z.object({
		kind: z.literal('downloading'),
		progress: updateProgressSchema,
		identity: updateIdentitySchema.optional(),
	}),
	z.object({
		kind: z.literal('installing'),
		progress: updateProgressSchema,
		identity: updateIdentitySchema.optional(),
	}),
	z.object({
		kind: z.literal('update_preflight_failed'),
		preflight_reason: updatePreflightReasonSchema,
	}),
	z.object({
		kind: z.literal('success'),
		cleanup_warning: z.literal('post_clean_failed').optional(),
	}),
	z.object({
		kind: z.literal('failed'),
		reason: z.string(),
		identity: updateIdentitySchema.optional(),
		failure_id: z.uuid().optional(),
	}),
]);
export type UpdateState = z.infer<typeof updateStateSchema>;

// What an install a tab watched did, asked once CeraUI restarted under it:
// the `targets` its running frames carried are the versions it must reach.
export const updateOutcomeInputSchema = z.object({
	targets: z.array(updateTargetSchema).max(512),
});
export type UpdateOutcomeInput = z.infer<typeof updateOutcomeInputSchema>;
// `running`: the device still reports it. `exit` is the fixed-name unit's last
// non-zero exit, which may be another run's: a hint, never this install's failure.
export const updateOutcomeSchema = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('running') }),
	z.object({ kind: z.literal('success') }),
	z.object({ kind: z.literal('unknown'), exit: z.number().int().optional() }),
]);
export type UpdateOutcome = z.infer<typeof updateOutcomeSchema>;

// System command input schema
export const systemCommandInputSchema = z.object({
	command: z.enum([
		'poweroff',
		'reboot',
		'update',
		'start_ssh',
		'stop_ssh',
		'reset_ssh_pass',
		'get_log',
		'get_syslog',
	]),
});
export type SystemCommandInput = z.infer<typeof systemCommandInputSchema>;

// System command output schema
export const systemCommandOutputSchema = z.object({
	success: z.boolean(),
});
export type SystemCommandOutput = z.infer<typeof systemCommandOutputSchema>;

// Log output schema
export const logOutputSchema = z.object({
	log: z.string(),
});
export type LogOutput = z.infer<typeof logOutputSchema>;

// systemd unit/service name: letters, digits and the unit punctuation set
// `@ . _ : -`. Excludes shell metacharacters (`;`, space, `$`, backtick, etc.),
// so a `service` value cannot carry a journalctl command injection.
export const SERVICE_RE = /^[A-Za-z0-9@._:-]+$/;

// A client's id for one legacy log request, echoed in the `log` push that carries its file.
const logRequestSchema = z
	.string()
	.regex(/^[A-Za-z0-9-]{1,64}$/)
	.optional();

// Log input schema: `service` is validated at the oRPC boundary so a malicious
// unit name is rejected before reaching getLog(). An absent `service` reads the
// `ceralive.service` unit; getSyslog reads the whole boot journal.
export const logInputSchema = z
	.object({
		service: z.string().regex(SERVICE_RE).optional(),
		request: logRequestSchema,
	})
	.optional();
export type LogInput = z.infer<typeof logInputSchema>;

export const syslogInputSchema = z.object({ request: logRequestSchema }).optional();
export type SyslogInput = z.infer<typeof syslogInputSchema>;

// Autostart config input schema
export const autostartInputSchema = z.object({
	autostart: z.boolean(),
});
export type AutostartInput = z.infer<typeof autostartInputSchema>;

// Autostart applied-state output schema (`applied` = value persisted post-write)
export const autostartOutputSchema = z.object({
	success: z.boolean(),
	applied: z.object({
		autostart: z.boolean(),
	}),
});
export type AutostartOutput = z.infer<typeof autostartOutputSchema>;

// Its own procedure: sent with `autostart`, a stale tab could turn that back on.
export const autostartAfterUpdateInputSchema = z.object({
	autostart_after_update: z.boolean(),
});
export type AutostartAfterUpdateInput = z.infer<typeof autostartAfterUpdateInputSchema>;

export const autostartAfterUpdateOutputSchema = z.object({
	success: z.boolean(),
	applied: autostartAfterUpdateInputSchema,
});
export type AutostartAfterUpdateOutput = z.infer<typeof autostartAfterUpdateOutputSchema>;

// =============================================================================
// Kiosk toggle state machine (DC-2 — docs/KIOSK_STATE_MACHINE.md)
// =============================================================================

// The five kiosk states. No others exist. The single source of truth for both
// the persisted `kiosk_last_state` field and the live broadcast `state`.
export const KIOSK_STATES = [
	'disabled',
	'enabled-stopped',
	'enabled-running',
	'enabled-failed',
	'failed-no-display',
] as const;
export const kioskStateSchema = z.enum(KIOSK_STATES);
export type KioskState = z.infer<typeof kioskStateSchema>;

// Display profile for the kiosk loopback URL (?display=lcd|eink|mono — DC-4).
export const kioskDisplaySchema = z.enum(['lcd', 'eink', 'mono']);
export type KioskDisplay = z.infer<typeof kioskDisplaySchema>;

// Performance preset that bounds the kiosk render budget on constrained SBCs.
export const kioskPerformanceSchema = z.enum(['low', 'balanced', 'high']);
export type KioskPerformance = z.infer<typeof kioskPerformanceSchema>;

// Crash-loop classification bound (systemd StartLimitBurst). When the unit is in
// `failed` state and NRestarts is at least this, the backend treats it as a
// crash-loop and applies the auto-disable rule (T5). Single source of truth so
// the bound is never inlined in the poll loop.
export const KIOSK_CRASH_LOOP_RESTART_THRESHOLD = 3;

// Backend failure-observation poll cadence (ms) while kiosk_enabled = true.
export const KIOSK_POLL_INTERVAL_MS = 2000;

// kioskConfigure input — display profile + touch mode + motion + performance.
export const kioskConfigureInputSchema = z.object({
	display: kioskDisplaySchema,
	touch: z.boolean(),
	motion: z.boolean(),
	performance: kioskPerformanceSchema,
});
export type KioskConfigureInput = z.infer<typeof kioskConfigureInputSchema>;

// Structured failure code returned by the kiosk RPC handlers when the backend
// is NOT running on a real device (T13). Single source of truth so neither the
// backend gate nor the frontend banner inlines the literal. On a dev/CI/emulated
// host the handlers return this WITHOUT touching systemd (DC-1: only the real
// device owns the chassis).
export const KIOSK_UNAVAILABLE_ERROR = 'kiosk_unavailable_in_emulated_mode';

// kioskConfigure applied-state output (`applied` = values persisted post-write).
// `applied` is absent and `error` is set on the emulated-mode gate (T13).
export const kioskConfigureOutputSchema = z.object({
	success: z.boolean(),
	applied: kioskConfigureInputSchema.optional(),
	error: z.string().optional(),
});
export type KioskConfigureOutput = z.infer<typeof kioskConfigureOutputSchema>;

// kioskStatus output — the persisted toggle plus the live polled state. The
// toggle (`enabled`) and the live `state` can diverge after auto-disable (T5).
export const kioskStatusSchema = z.object({
	enabled: z.boolean(),
	state: kioskStateSchema,
	display: kioskDisplaySchema,
	touch: z.boolean(),
	motion: z.boolean(),
	performance: kioskPerformanceSchema,
});
export type KioskStatus = z.infer<typeof kioskStatusSchema>;

// kioskStart / kioskStop applied-state output. `applied` echoes the persisted
// toggle + the synchronous post-transition state the backend committed; it is
// absent and `error` is set on the emulated-mode gate (T13).
export const kioskToggleOutputSchema = z.object({
	success: z.boolean(),
	applied: z
		.object({
			enabled: z.boolean(),
			state: kioskStateSchema,
		})
		.optional(),
	error: z.string().optional(),
});
export type KioskToggleOutput = z.infer<typeof kioskToggleOutputSchema>;

// kioskOsk input — show/hide the on-screen keyboard (wvkbd). `visible = true`
// signals SIGUSR2 (show), `false` signals SIGUSR1 (hide). The backend owns the
// signal mapping so the wvkbd convention is never inlined in the UI.
export const kioskOskInputSchema = z.object({
	visible: z.boolean(),
});
export type KioskOskInput = z.infer<typeof kioskOskInputSchema>;

// =============================================================================
// Device stats broadcast (T32 — `device-stats` event)
// =============================================================================
//
// Five ALWAYS-PRESENT signals plus deliberately added OPTIONAL ones, mirroring
// the backend emitter (`apps/backend/src/modules/system/device-stats.ts`).
//
// The five are frozen: independently nullable (raucSlot degrades to the string
// "unavailable") so one dead source never blanks the whole panel, and none may
// be removed or renamed.
//
// The optional signals are additive by construction — a payload from a device
// that predates them still parses, and a consumer that predates them ignores
// them. Adding one remains a deliberate contract change (schema + mock +
// key-shape test), never a tweak.
//
// OMIT vs ZERO: an optional field is ABSENT when its source could not be read
// and PRESENT-with-0 when the source measured zero (a swapless board really
// reports `swapTotalBytes: 0`). Renderers must not collapse the two.
export const diskTypeSchema = z.enum(['SSD', 'HDD', 'eMMC', 'unknown']);
export type DiskType = z.infer<typeof diskTypeSchema>;

export const diskStatSchema = z.object({
	used: z.number(),
	total: z.number(),
	type: diskTypeSchema,
});
export type DiskStat = z.infer<typeof diskStatSchema>;

export const ifaceRxTxStatSchema = z.object({
	iface: z.string(),
	rxBytesPerSec: z.number(),
	txBytesPerSec: z.number(),
});
export type IfaceRxTxStat = z.infer<typeof ifaceRxTxStatSchema>;

// One cpufreq policy — the kernel's unit of frequency control, whose `id` is the
// sysfs directory name (`policy0`) and NOTHING more. A policy is not a cluster:
// it lines up with big.LITTLE on RK3588 and with individual CPUs on x86, so no
// consumer may infer "big"/"little" from the id or from the list's position.
//
// Frequencies are kHz — the unit `scaling_cur_freq` / `cpuinfo_max_freq` report.
// They are NOT normalized on the wire; a GHz rendering is a display decision.
//
// `cpus` / `cpuCount` / `governor` / `label` are ADDITIVE and INDEPENDENTLY
// optional, each carrying one node the collector managed to read. `id` stays
// required and stays the fallback: a payload from a device that predates them
// renders exactly as it did, under its sysfs directory name.
//
// `label` is the only one a consumer could be tempted to fabricate, so the
// contract is that it is ABSENT rather than guessed. The device names an ARM
// core only from a checked MIDR part table and only when ARM implemented it, and
// only when every CPU of the policy agrees; on x86 it is the shared model name.
// A consumer must never derive a label from `id`, from list position, or from a
// core count.
export const cpuFreqPolicySchema = z.object({
	id: z.string(),
	curKhz: z.number(),
	maxKhz: z.number(),
	cpus: z.string().optional(),
	cpuCount: z.number().optional(),
	governor: z.string().optional(),
	label: z.string().optional(),
});
export type CpuFreqPolicy = z.infer<typeof cpuFreqPolicySchema>;

// The DDR bus, as published by a memory-controller devfreq device. WHICH device
// that is — `dmc`, `ff620000.dmc`, `ff630000.dfi`, or none — is PROBED by the
// backend, not known: the name comes from the board's device tree and is pending
// confirmation on real hardware. A mainline kernel publishes no such device at
// all, so an ABSENT `ddr` key means "this kernel reports no memory controller",
// never "the DDR bus is idle".
//
// `loadPercent` is 0-100. Frequencies are Hz — devfreq's unit, and NOT the kHz
// that `cpuFreq` above carries; the two must not be rendered by the same scale.
export const ddrStatsSchema = z.object({
	loadPercent: z.number(),
	curFreqHz: z.number(),
	maxFreqHz: z.number(),
});
export type DdrStats = z.infer<typeof ddrStatsSchema>;

// The GPU, read from whichever of TWO interfaces the board publishes: a Mali
// `kbase` utilisation node, or a `*.gpu` devfreq device. Both are PROBED, not
// known — the paths come from vendor trees and the device tree respectively and
// are pending confirmation on real hardware. An ABSENT `gpu` key means "this
// kernel publishes no GPU load interface", never "the GPU is idle".
//
// `loadPercent` is 0-100 and is the reading itself. The frequencies are Hz
// (devfreq's unit, NOT `cpuFreq`'s kHz) and are INDEPENDENTLY optional: the
// kbase path structurally cannot report them, so a load with no frequency beside
// it is an ordinary reading here rather than a partial one.
export const gpuStatsSchema = z.object({
	loadPercent: z.number(),
	curFreqHz: z.number().optional(),
	maxFreqHz: z.number().optional(),
});
export type GpuStats = z.infer<typeof gpuStatsSchema>;

export const deviceStatsSchema = z.object({
	disk: diskStatSchema.nullable(),
	cpuLoad1: z.number().nullable(),
	socTemp: z.number().nullable(),
	ifaceRxTx: ifaceRxTxStatSchema.nullable(),
	raucSlot: z.string(),
	// Memory/swap — `/proc/meminfo`, converted to BYTES by the collector so no
	// consumer has to know the file reports KiB under a "kB" label.
	memTotalBytes: z.number().optional(),
	memAvailableBytes: z.number().optional(),
	memUsedPercent: z.number().optional(),
	swapTotalBytes: z.number().optional(),
	swapFreeBytes: z.number().optional(),
	// Per-policy CPU frequency — kHz, unconverted. ABSENT when nothing was
	// measurable (no cpufreq tree, or no policy answered); NEVER an empty array.
	cpuFreq: z.array(cpuFreqPolicySchema).optional(),
	// DDR-bus load — ABSENT when no memory-controller devfreq device answered
	// (the expected mainline shape), present in full when one did.
	ddr: ddrStatsSchema.optional(),
	// GPU load — ABSENT when neither the Mali kbase node nor a `*.gpu` devfreq
	// device answered; the frequencies inside it are optional in their own right.
	gpu: gpuStatsSchema.optional(),
});
export type DeviceStats = z.infer<typeof deviceStatsSchema>;

// =============================================================================
// CPU topology broadcast (`cpu` event)
// =============================================================================
//
// The DENOMINATOR for `device-stats.cpuLoad1`, and its OWN broadcast for the
// same reason `encoder-load` and `fan` have one: the five-signal payload above
// is frozen by the S1 lock and three backend tests assert those keys EXACTLY.
//
// It exists because a bare 1-minute load average is unreadable without it. On an
// 8-core RK3588 a reported `1.00` means roughly an eighth of the board is in
// use, but the figure reads as "fully loaded" to anyone who does not already
// know the core count — which was the operator report that produced this signal.
//
// It is a BOOT FACT, not a sample: core count cannot change without a reboot on
// this hardware, so it is resolved once and re-served from the post-auth
// initial-state push (the same treatment `revisions.kernel` gets).
//
// `cores` is nullable and MUST stay nullable: a host that cannot report its CPU
// topology has to degrade to the raw load average rather than have a
// denominator invented for it.
export const cpuInfoSchema = z.object({
	/** Online CPU count (`nproc`-equivalent). `null` ⇒ unknown, never assumed. */
	cores: z.number().nullable(),
});
export type CpuInfo = z.infer<typeof cpuInfoSchema>;

export type {
	MediaBlockLoad,
	MediaCoreLoad,
	MppBlock,
	MppSessionOwner,
} from './media-load.schema.js';
// =============================================================================
// Per-core encoder load broadcast (`encoder-load` event)
// =============================================================================
//
// This is its OWN broadcast, deliberately NOT a sixth `device-stats` field: the
// S1 lock above is a frozen five-signal contract, and encoder load is structured
// per core rather than a scalar. It is also not foldable into `sensors`, which
// is a flat `Record<string, string>` of display strings — encoding a three-state
// per-core reading as prose would force the consumer to re-parse it, which is
// exactly what the three-state model exists to prevent.
//
// The shape mirrors `apps/frontend/src/lib/streaming/encoder-load.ts`
// (`EncoderLoadReading` / `EncoderCoreReading`) FIELD FOR FIELD. That module is
// the contract; this schema conforms to it, never the other way around.
//
// The two RK3588 kernels report VEPU580 load incomparably — the vendor 6.1 BSP
// exposes real per-core percentages via `/proc/mpp_service`, mainline/edge 7.1
// exposes only the cores' clock enable-state (a busy/idle bit) — so a core is
// `percent`, `active`, or `unavailable`, and NOTHING may turn an `active`
// reading into a number.
export {
	mediaBlockLoadSchema,
	mediaCoreLoadSchema,
	mppBlockSchema,
	mppSessionOwnerSchema,
} from './media-load.schema.js';

import { mediaBlockLoadSchema } from './media-load.schema.js';

export const encoderLoadSourceSchema = z.enum(['mpp-service', 'clk-enable-count']);
export type EncoderLoadSource = z.infer<typeof encoderLoadSourceSchema>;

export const encoderCoreReadingSchema = z.discriminatedUnion('kind', [
	z.object({
		core: z.string(),
		kind: z.literal('percent'),
		percent: z.number(),
	}),
	z.object({
		core: z.string(),
		kind: z.literal('active'),
		active: z.boolean(),
	}),
	z.object({ core: z.string(), kind: z.literal('unavailable') }),
]);
export type EncoderCoreReading = z.infer<typeof encoderCoreReadingSchema>;

export const encoderLoadSchema = z.object({
	/** `null` ⇒ neither kernel interface was readable on this device. */
	source: encoderLoadSourceSchema.nullable(),
	cores: z.array(encoderCoreReadingSchema),
	/**
	 * Hardware DECODER cores, same three-state shape as `cores`.
	 *
	 * OPTIONAL and ABSENT — never `[]` — when the live interface said nothing
	 * about decode: an empty array would read as "the decoders were measured at
	 * nothing", which is a different claim from "this kernel has no decode
	 * signal". Only the vendor `/proc/mpp_service` reality reports decoder rows
	 * today; mainline/edge 7.1 has no equivalent, so a mainline reading omits
	 * the key entirely.
	 */
	decodeCores: z.array(encoderCoreReadingSchema).optional(),
	blocks: z.array(mediaBlockLoadSchema).optional(),
	/** Epoch ms of the sample; `null` when nothing has ever been read. */
	updatedAt: z.number().nullable(),
	/** Always `false` on the wire — the device never publishes a synthetic read. */
	simulated: z.boolean(),
});
export type EncoderLoad = z.infer<typeof encoderLoadSchema>;
