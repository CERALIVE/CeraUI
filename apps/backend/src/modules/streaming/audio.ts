/*
    CeraUI - web UI for the CERALIVE project
    Copyright (C) 2024-2025 CeraLive project
    

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import type { AudioSource } from "@ceraui/rpc/schemas";
import { AUDIO_SOURCE_AUTO } from "@ceraui/rpc/schemas";
import { logger } from "../../helpers/logger.ts";
import { readTextFile } from "../../helpers/text-files.ts";
import { AUDIO_SOURCE_POLL_DELAY } from "../../helpers/timing-constants.ts";
import { broadcastConfig, refreshMixIds } from "../../rpc/config-broadcast.ts";
import { getConfig, saveConfig } from "../config.ts";
import { setup } from "../setup.ts";
import { isRealDevice } from "../system/device-detection.ts";
import { getHardwareKindCached } from "../system/hardware-kind.ts";
import { notificationBroadcast } from "../ui/notifications.ts";
import { broadcastMsg } from "../ui/websocket-server.ts";
import {
	CANONICAL_SOUND_CLASS_DIR,
	resolveConfiguredAlsaCards,
	scanAlsaCards,
} from "./alsa-card-scan.ts";
import {
	buildCardAliases,
	type CardAliases,
	engineAudioDeviceString,
	engineAudioDevicesForCard,
	parseProcAsoundPcm,
} from "./audio-card-vocabulary.ts";
import { excludedAudioInputs } from "./audio-inputs.ts";
import { syncAudioMeterPreference } from "./audio-meter-bridge.ts";
import type {
	AudioDeviceDisplay,
	AudioDeviceIdentity,
} from "./audio-naming.ts";
import {
	parseAsoundCards,
	resolveAudioDisplays,
	resolveAudioIdentities,
} from "./audio-naming.ts";
import {
	type AudioDeviceWatcher,
	createAudioDeviceWatcher,
} from "./audio-watcher.ts";
import {
	type AutoAsrcResolution,
	HDMI_CARD_IDS,
	refreshResolvedAsrcPreview,
	resolveAutoAsrcFromLiveState,
	selectedSourceCarriesEmbeddedAudio,
} from "./auto-audio.ts";
import {
	type BluetoothAudioSource,
	describeBluetoothAudioTarget,
	getBluetoothAudioSources,
	isBluetoothAudioSourceId,
	refreshBluetoothAudioSources,
	refreshPipewireBluetoothAudioSourcesForEngineChange,
} from "./bluetooth-audio.ts";
import { getLastCapabilities } from "./capabilities.ts";
import { AUDIO_PROBE_TIMEOUT_MS } from "./constants.ts";
import { reportActiveAudioSource } from "./lifecycle-indicators.ts";
import {
	beginAudioCardScan,
	getEngineAudioDevices,
	getObservedEngineAudioDevices,
	refreshEngineAudioDevices,
} from "./sources.ts";
import { getStreamLifecycleState } from "./stream-lifecycle-status.ts";
import { getIsStreaming } from "./streaming.ts";
import { getStreamingProcesses } from "./streamloop/process-runner.ts";

const deviceDir = setup.sound_device_dir ?? CANONICAL_SOUND_CLASS_DIR;
const PROC_ASOUND_CARDS = "/proc/asound/cards";
const PROC_ASOUND_PCM = "/proc/asound/pcm";

export const NO_AUDIO_ID = "No audio";
export const DEFAULT_AUDIO_ID = "Pipeline default";

// "No audio" / "Pipeline default" are pipeline pseudo-sources, not real capture
// devices — a start must never probe (nor probe-fail) on them.
const PSEUDO_AUDIO_SOURCES: ReadonlySet<string> = new Set([
	NO_AUDIO_ID,
	DEFAULT_AUDIO_ID,
]);

export function isPseudoAudioSource(asrc: string): boolean {
	return PSEUDO_AUDIO_SOURCES.has(asrc);
}

export function isSelectedAudioLost(
	asrc: string | undefined,
	available: readonly string[],
): boolean {
	if (!asrc) return false;
	if (asrc === AUDIO_SOURCE_AUTO || isPseudoAudioSource(asrc)) return false;
	return !available.includes(asrc);
}

export type AudioMode = "none" | "default" | "device";

export interface AudioModeSelection {
	mode: AudioMode;
	device?: string;
}

// Map an operator audio pick onto the engine's `audio.mode` discriminator so a
// pseudo-source is never leaked into `audio.device` as a bogus ALSA id: "No
// audio" is an explicit video-only stream, "Pipeline default" hands sourcing to
// the engine, a network-embedded source rides the engine default, and any real
// selection carries the resolved ALSA card id.
export function resolveAudioMode(
	asrc: string,
	embeddedAudioActive: boolean,
	devices: Record<string, string> = audioDevices,
): AudioModeSelection {
	if (asrc === NO_AUDIO_ID) return { mode: "none" };
	if (asrc === DEFAULT_AUDIO_ID) return { mode: "default" };
	if (embeddedAudioActive) return { mode: "default" };
	// The device map is consulted FIRST so a source whose picker key is not its
	// own ALSA string — a Bluetooth microphone, whose value is an opaque
	// `bluealsa:` PCM spec — resolves to what the engine must open. For every
	// scanned card the key IS the card id, so this is byte-identical to the
	// alias-only lookup it replaces, and `resolveMeterPreference` has always
	// resolved the same way: the two can no longer disagree about a pick.
	return {
		mode: "device",
		device: resolveAudioCaptureDevice(asrc, devices),
	};
}

/**
 * The effective audio PICKER KEY behind a selection: "Auto" resolved through the
 * SAME rules the start path uses, every other pick verbatim. `undefined` means
 * "no single card is named", i.e. hand selection to the engine.
 *
 * "Auto" was once a synonym for that hand-back, so resolving it to `null` was
 * correct; `resolveAutoAsrc` ended that by making it deterministic (HDMI video
 * follows `rockchiphdmiin` by rule 3). Keeping the meter on the old reading broke
 * this preference's core invariant — the meter and the program leg must never
 * disagree about which card a pick names — and because `isForeignCardLevel` needs
 * BOTH sides to name a card, a `null` preference also disarmed the gate that would
 * have refused the mismatch. Live on a Rock 5B+ that drew the RØDE's real moving
 * bars for an HDMI port whose audio half has NO capture PCM, i.e. for a pick whose
 * own start fails `audio-device-unavailable`.
 *
 * The resolver is a PARAMETER, not a module seam: it reads live state, and a test
 * must be able to pin one resolution without assembling that whole graph.
 */
export function resolveEffectiveAudioPick(
	asrc: string | undefined,
	resolveAuto: () => AutoAsrcResolution = resolveAutoAsrcFromLiveState,
): string | undefined {
	if (asrc !== AUDIO_SOURCE_AUTO) return asrc;
	try {
		return resolveAuto().asrcKey ?? undefined;
	} catch {
		// FAIL-OPEN to the engine's own pick: an unresolvable "Auto" must never
		// leave the meter dead, and this runs on every broadcast.
		return undefined;
	}
}

/**
 * The ALSA capture device the engine's ALWAYS-IDLE level meter should prefer,
 * derived from the operator's audio-source pick — or `null` for "let the engine
 * choose", which is the pre-0.9.0 behaviour.
 *
 * `null` covers every selection that names no single real card: both pipeline
 * pseudo-sources, an unset pick, an "Auto" that resolves to no single card (the
 * embedded / pipeline-default / ambiguous / no-same-device outcomes, each of which
 * the UI turns into its own prompt), and a selection that resolves to nothing.
 * Deliberately independent of `resolveAudioMode`: this is the IDLE meter, so it
 * has no notion of network-embedded program audio and must keep following the card
 * the picker is showing.
 */
export function resolveMeterPreference(
	asrc: string | undefined,
	resolveAuto: () => AutoAsrcResolution = resolveAutoAsrcFromLiveState,
): string | null {
	const pick = resolveEffectiveAudioPick(asrc, resolveAuto);
	if (pick === undefined) return null;
	if (isPseudoAudioSource(pick)) return null;
	const device = resolveAudioCaptureDevice(pick);
	return device.trim() === "" ? null : device;
}

/**
 * Does the pick mean video-only? A null engine preference alone cannot express
 * silence: it lets the engine pick another card. Auto's current capture verdict
 * applies only while idle, not to the program already running.
 */
export function isMeterSilencedByPick(
	asrc: string | undefined = getConfig().asrc,
	programOwned = false,
): boolean {
	if (asrc === NO_AUDIO_ID) return true;
	// The meter socket can report program audio before the control socket confirms live.
	if (
		asrc !== AUDIO_SOURCE_AUTO ||
		programOwned ||
		getStreamLifecycleState() !== "idle" ||
		getIsStreaming()
	)
		return false;
	try {
		return resolveAutoAsrcFromLiveState().reason === "no-capture-audio";
	} catch {
		// As with the preference, an unresolvable Auto leaves the engine's pick alone.
		return false;
	}
}

/**
 * Is the IDLE meter looking at a source that owns no card at all?
 *
 * `resolveMeterPreference` answers `null` for an rtmp/srt selection — both Auto
 * rules for a network source name no card — and `null` on the wire means "engine,
 * choose for yourself". So the engine's idle sidecar opened whatever card it
 * could and published its real, moving levels while the operator sat on an ingest
 * source with no stream arriving: the meter reported another device's audio as
 * the ingest's own. `isForeignCardLevel` could not refuse it either, because it
 * needs BOTH sides to name a card and a `null` preference names none — the same
 * compounding shape the resolved-"Auto" defect had.
 *
 * The distinction cannot live in the preference (there is no wire value for
 * "meter nothing"), so it is made here, on the SOURCE, and enforced by the
 * audio-meter bridge — the `isMeterSilencedByPick` precedent, for a different
 * gap. FAIL-OPEN on a throw: this runs on every broadcast, and an unresolvable
 * source must never leave a working meter dead.
 */
export function isMeterEmbeddedBySource(
	embedded: () => boolean = selectedSourceCarriesEmbeddedAudio,
): boolean {
	try {
		return embedded();
	} catch {
		return false;
	}
}

/**
 * Does this card directory listing expose a CAPTURE PCM substream?
 *
 * ALSA names a card's PCM nodes `pcmC<card>D<device><p|c>`; the `c` suffix IS the
 * capture substream, so its absence means the card cannot be recorded from at
 * all. Same question cerastream's `capture_card_ids()` answers by intersecting
 * `/proc/asound/cards` with the `capture N` fields of `/proc/asound/pcm` — asked
 * here of the sysfs tree the audio scan already walks. Purely structural: no
 * driver name, no card id, no HDMI special case.
 */
export function hasCapturePcmNode(entries: readonly string[]): boolean {
	return entries.some((entry) => /^pcmC\d+D\d+c$/.test(entry));
}

/**
 * Is this card PROVEN to be an output, i.e. something no operator could ever
 * pick as an audio INPUT?
 *
 * The hand-maintained `exclude` list in `updateAudioDevices` has always meant
 * exactly this — `rockchipdp0`, `rockchiphdmi0/1/2` are the SoC's DisplayPort
 * and HDMI PLAYBACK cards. But a card-id list is a vocabulary, and the kernel's
 * is not the same one: the RK3588 board this was written for now names those
 * same blocks `hdmi0` / `hdmi1` (simple-card), so the list matches nothing and
 * two output-only cards would render as selectable microphones the moment the
 * scan starts finding cards at all.
 *
 * The direction is structural, so ask the structure. ALSA names a substream
 * `pcmC<card>D<device><p|c>`; a card owning at least one `p` node and NO `c`
 * node has told the kernel it plays and does not record.
 *
 * The zero-PCM case is deliberately NOT output — it is the RK3588 HDMI-RX, an
 * INPUT that enumerates permanently and exposes no substream at all until a
 * cable locks (see `getAudioCaptureCardIds`). Absence of evidence is not
 * evidence: a card that has claimed no direction keeps its picker row, exactly
 * as before, and only `audioCaptureCardIds` gates claims about it.
 */
export function isPlaybackOnlyCard(entries: readonly string[]): boolean {
	if (hasCapturePcmNode(entries)) return false;
	return entries.some((entry) => /^pcmC\d+D\d+p$/.test(entry));
}

/**
 * Can the card the operator's pick resolves to actually deliver audio?
 *
 * Listing a card is NOT the same as being able to record from it. The RK3588
 * HDMI-RX enumerates permanently — it is in `/sys/class/sound` and in the picker
 * whether or not a cable is live — but with no signal it exposes ZERO capture
 * PCMs, so nothing can ever meter it. Answering "present" for such a card made
 * a genuinely dead input report `not_selected_device` ("Not the selected
 * device"), which claims a mismatch that does not exist; `no_device` is the
 * truthful gap, exactly as for a card that has been unplugged.
 *
 * Deliberately keyed on the picker value, not the resolved ALSA string — a pick
 * that is not a device-map key resolves through the alias fallback to a card
 * CeraUI cannot vouch for, and must not claim presence. For "Auto" that picker
 * value is the RESOLVED key, not the sentinel: `audioDevices["Auto"]` is
 * undefined, so asking about the sentinel reports every Auto pick absent and
 * would relabel a genuine mismatch on a healthy card as `no_device`.
 */
/**
 * The scanned ALSA cards owning at least one CAPTURE PCM.
 *
 * Read by `resolveAutoAsrcFromLiveState` so "Auto" cannot bind a card that
 * cannot be recorded from. It is produced by the SAME `updateAudioDevices` pass
 * that fills `audioDevices`, so a card present in one is answered authoritatively
 * by the other — never a stale pairing.
 */
export function getAudioCaptureCardIds(): ReadonlySet<string> {
	return audioCaptureCardIds;
}

export function isMeterPreferenceDevicePresent(
	asrc: string | undefined = getConfig().asrc,
	resolveAuto: () => AutoAsrcResolution = resolveAutoAsrcFromLiveState,
): boolean {
	const pick = resolveEffectiveAudioPick(asrc, resolveAuto);
	if (pick === undefined) return false;
	if (resolveMeterPreference(pick) === null) return false;
	const cardId = audioDevices[pick];
	if (cardId === undefined) return false;
	return audioCaptureCardIds.has(cardId);
}

// The engine passes `audio.device` straight to `alsasrc device=`, which needs a
// real ALSA device string, not a bare card id: `alsasrc device="usbaudio"` never
// opens and the engine rejects the start with `-32602 audio-device-unavailable`.
// Wrap a bare card id as `hw:CARD=<id>` (the engine's own per-source default form);
// a value that already carries an ALSA selector (`hw:0`, `hw:CARD=x`, `plughw:…`)
// is passed through unchanged, so the transform is idempotent.
function toAlsaCaptureDevice(cardId: string): string {
	if (cardId.includes(":") || cardId.includes("=")) return cardId;
	return `hw:CARD=${cardId}`;
}

// The ENGINE reads this string, so it is spelled in the ENGINE's vocabulary
// (`list-devices` `input_id`). On the ALSA arm that IS `hw:CARD=<kernel card id>`,
// so this is byte-identical; the PipeWire arm names the card by its ALSA PCM id,
// where a `hw:CARD=<kernel id>` matches no candidate — the meter ignores the pick
// and the program leg fails `audio-device-unavailable`.
function resolveAudioCaptureDevice(
	asrc: string,
	devices: Record<string, string> = audioDevices,
): string {
	const target = devices[asrc] ?? getAudioSrcId(asrc);
	if (isBluetoothAudioSourceId(asrc)) return target;
	const alsaDevice = toAlsaCaptureDevice(target);
	return engineAudioDeviceString(
		target,
		alsaDevice,
		getEngineAudioDevices(),
		cardAliases,
	);
}
const BASE_AUDIO_SRC_ALIASES: Readonly<Record<string, string>> = {
	C4K: "Cam Link 4K",
	usbaudio: "USB audio",
};
// One label per card id, and never the reverse: `getAudioSrcReverseAliases()`
// inverts this table, so giving two card ids the same label makes the reverse
// lookup answer with whichever was declared last. Listing the edge-7.1 `hdmirx`
// spelling here as a second "HDMI" would therefore resolve a vendor board's
// "HDMI" pick to `hw:CARD=hdmirx` — a card it does not have. The HDMI-RX's
// several spellings are reconciled where the join is by card-id VALUE
// (auto-audio.ts `HDMI_CARD_IDS`) and where the key is folded
// (audio-naming.ts `ONBOARD_AUDIO_DISPLAY_RULES`), not here.
const RK3588_AUDIO_SRC_ALIASES: Readonly<Record<string, string>> = {
	rockchiphdmiin: "HDMI",
	rockchipes8388: "Analog in",
};

// Resolved at CALL time (not import time): the rk3588 label aliases are added
// only when the LIVE-resolved kind is rk3588, so a mismatched setup.hw image no
// longer stamps rk3588 audio labels onto another board. On an actual rk3588 board
// the table is byte-identical to the previous import-time build.
function getAudioSrcAliases(): Record<string, string> {
	if (getHardwareKindCached() === "rk3588") {
		return { ...BASE_AUDIO_SRC_ALIASES, ...RK3588_AUDIO_SRC_ALIASES };
	}
	return { ...BASE_AUDIO_SRC_ALIASES };
}

function getAudioSrcReverseAliases(): Record<string, string> {
	const reverse: Record<string, string> = {};
	const aliases = getAudioSrcAliases();
	for (const id in aliases) {
		const alias = aliases[id];
		if (alias !== undefined) reverse[alias] = id;
	}
	return reverse;
}

// The sysfs half of the picker, kept apart from the composed map so a Bluetooth
// refresh can re-fold WITHOUT re-walking `/sys/class/sound` — a rescan there
// would raise a spurious lost-device verdict and re-blink the meter for a change
// that happened on the D-Bus side (the same rule `reresolveAudioForEngineChange`
// follows for the engine join).
let scannedAudioCards: Record<string, string> = {};
let scannedCaptureCardIds: ReadonlySet<string> = new Set();
let scannedUsbModels: ReadonlyMap<string, string> = new Map();

let audioDevices: Record<string, string> = {};
addAudioCardById(audioDevices, NO_AUDIO_ID);
addAudioCardById(audioDevices, DEFAULT_AUDIO_ID);

// The subset of the scanned cards that own at least one capture PCM. Kept beside
// `audioDevices` rather than filtered out of it: a signal-less card stays in the
// picker (the operator picked that PORT, and a signal can arrive at any moment) —
// only claims about it being able to deliver audio are gated on this set.
let audioCaptureCardIds: ReadonlySet<string> = new Set();

// Every name this board answers to per card (kernel id + its `/proc/asound/pcm`
// ids). Rebuilt by the same scan that fills `audioDevices`, so a card present in
// one is named authoritatively by the other.
let cardAliases: CardAliases = new Map();

export function getAudioCardAliases(): CardAliases {
	return cardAliases;
}

/**
 * Rebuild the picker map from the scanned cards plus the SELECTABLE Bluetooth
 * microphones, then the two pipeline pseudo-sources.
 *
 * Only a row the engine can actually be told to open is folded in: a row gated
 * by `unavailableReason` is LISTED by `deriveAudioSources` and deliberately kept
 * OUT of this map, so it can never be probed, routed, metered, or resolved by
 * "Auto" — a disabled row that could still be selected by a direct RPC would be
 * exactly the runtime surprise the feature gate exists to prevent.
 */
function composeAudioDevices(): void {
	const composed: Record<string, string> = { ...scannedAudioCards };
	const captureIds = new Set(scannedCaptureCardIds);
	for (const source of getBluetoothAudioSources()) {
		if (source.unavailableReason !== undefined) continue;
		composed[source.id] = source.pcmSpec;
		// A BlueALSA capture PCM is the whole presence oracle, so a published row
		// IS capture-capable by construction — no sysfs node exists to ask.
		captureIds.add(source.pcmSpec);
	}
	addAudioCardById(composed, NO_AUDIO_ID);
	addAudioCardById(composed, DEFAULT_AUDIO_ID);
	audioDevices = composed;
	audioCaptureCardIds = captureIds;
}

/**
 * Re-read the BlueALSA PCM objects and re-fold them into the picker.
 *
 * The sysfs scan is deliberately NOT re-run (see `scannedAudioCards`). Wakes any
 * pending start probe so a microphone that connects mid-start is picked up on
 * the spot rather than at the next poll tick. Never throws.
 */
export async function refreshBluetoothAudioDevices(): Promise<void> {
	let changed = false;
	try {
		changed = await refreshBluetoothAudioSources();
	} catch (err) {
		logger.debug(`audio: bluetooth source refresh failed: ${String(err)}`);
		return;
	}
	// Composed unconditionally, broadcast only on change: composing is a cheap
	// spread over a handful of keys, and making it conditional would leave the
	// pick map holding a microphone the refresh had already retracted whenever
	// the cache and the map were reset out of step.
	composeAudioDevices();
	if (!changed) return;
	await broadcastAudioSources();
	refreshResolvedAsrcPreview();
	syncAudioMeterPreference();
	pendingProbe?.wake?.();
}

// Dev/e2e seam merged into the list WITHOUT touching the real /sys/class/sound
// scan; injected at boot under shouldUseMocks(), unset (no-op) in production.
let mockAudioDevicesProvider: (() => Record<string, string>) | undefined;

export function setMockAudioDevicesProvider(
	provider: (() => Record<string, string>) | undefined,
): void {
	mockAudioDevicesProvider = provider;
}

export function getAudioDevices() {
	const mock = mockAudioDevicesProvider?.();
	if (mock && Object.keys(mock).length > 0) {
		return { ...mock, ...audioDevices };
	}
	return audioDevices;
}

// Warn-only (NEVER mutate): a real device may hotplug the named asrc later
// (see `asrcProbe`), so the operator's selection is preserved verbatim.
export function warnIfConfiguredAudioSourceUnavailable(
	asrc: string | undefined,
): void {
	if (!asrc) return;
	// The "Auto" sentinel is not a device — it resolves at start (auto-audio.ts).
	if (asrc === AUDIO_SOURCE_AUTO) return;
	const devices = getAudioDevices();
	if (asrc in devices) return;
	logger.warn(
		`Configured audio source '${asrc}' is not in the current device list; leaving config.asrc unchanged (a real device may hotplug it later).`,
		{ asrc, available: Object.keys(devices) },
	);
}

// Last resolved display/identity maps, so the pull-based `status` snapshots
// (status.ts, status.procedure.ts) serve the SAME labels/aliases as the push
// broadcast instead of falling back to the bare asrc key.
let lastAudioDisplays = new Map<string, AudioDeviceDisplay>();
let lastAudioIdentities = new Map<string, AudioDeviceIdentity>();
let displayedRoster: ReturnType<typeof getEngineAudioDevices> | undefined;
let cardLongnames = new Map<string, string>();

// asrc wire key → stable hardware identity, for every card seen this process
// lifetime. MONOTONIC on purpose (the mirror of `lastEngineVideoDevices` in
// sources.ts): a card leaving the list must not erase what we knew about it,
// because the case this exists for is a card that left and came back.
const rememberedAudioIdentities = new Map<string, string>();

function rememberAudioIdentities(): void {
	const roster = liveAudioIdentityEvidence();
	for (const asrc of Object.keys(scannedAudioCards)) {
		const evidence = roster.get(asrc);
		if (evidence?.kind === "physical")
			rememberedAudioIdentities.set(asrc, evidence.stableId);
		else rememberedAudioIdentities.delete(asrc);
	}
}

/** Drop the remembered audio identities (test isolation). */
export function resetRememberedAudioIdentities(): void {
	rememberedAudioIdentities.clear();
}

export type AudioIdentityEvidence =
	| { readonly kind: "physical"; readonly stableId: string }
	| {
			readonly kind: "address-only";
			readonly stableId: string;
			readonly scan: object;
	  }
	| { readonly kind: "unavailable" };

function isModelOrPortIdentity(stableId: string): boolean {
	return (
		stableId.startsWith("port:") || /^usb:[^:@]+:[^:@]+(?:@.*)?$/.test(stableId)
	);
}

/**
 * Is `card` the HDMI-RX port's audio half, which the engine recovers itself?
 *
 * On the PipeWire arm that card's node can be missing while its capture PCM is
 * there, so the roster omits it; the engine's Start re-enumerates that exact
 * card and refuses only if its node still does not appear. A fixed SoC port
 * cannot be swapped for another device, so its kernel card id needs no roster
 * row to vouch for it. With no capture PCM or on the ALSA arm it stays refused.
 */
function engineRecoversHdmiCard(card: string): boolean {
	const backend =
		getConfig().audio_backend ?? getLastCapabilities()?.audio_backends?.active;
	return (
		backend === "pipewire" &&
		HDMI_CARD_IDS.includes(card) &&
		scannedCaptureCardIds.has(card)
	);
}

/** Unavailable is known uncertainty, not permission to use a legacy address. */
export function liveAudioIdentityEvidence(): ReadonlyMap<
	string,
	AudioIdentityEvidence
> {
	const roster = new Map<string, AudioIdentityEvidence>();
	const rows = getObservedEngineAudioDevices();
	for (const [id, card] of Object.entries(scannedAudioCards)) {
		if (rows === undefined) {
			roster.set(id, { kind: "unavailable" });
			continue;
		}
		const matches = engineAudioDevicesForCard(card, rows, cardAliases);
		const match = matches[0];
		if (match === undefined && engineRecoversHdmiCard(card)) continue;
		const stableId = match?.stable_id;
		const scannedModel = scannedUsbModels.get(card);
		const reportedModel = /^usb:([\da-f]{4}:[\da-f]{4})(?:[:@]|$)/.exec(
			stableId ?? "",
		)?.[1];
		// Model disagreement can veto a row; a port move is not an identity change.
		const modelMismatch =
			scannedModel !== undefined &&
			reportedModel !== undefined &&
			scannedModel !== reportedModel;
		if (
			match === undefined ||
			matches.length > 1 ||
			modelMismatch ||
			rows.some(
				(row) =>
					row !== match &&
					((stableId && row.stable_id === stableId) ||
						row.input_id === match.input_id),
			)
		) {
			roster.set(id, { kind: "unavailable" });
		} else if (stableId && !stableId.startsWith("card:")) {
			roster.set(
				id,
				isModelOrPortIdentity(stableId)
					? { kind: "address-only", stableId, scan: scannedAudioCards }
					: { kind: "physical", stableId },
			);
		}
	}
	return roster;
}

export function audioAddressForEvidence(
	id: string,
	evidence: AudioIdentityEvidence,
	roster = liveAudioIdentityEvidence(),
): string | undefined {
	switch (evidence.kind) {
		case "unavailable":
			return undefined;
		case "address-only": {
			const present = roster.get(id);
			return present?.kind === "address-only" &&
				present.scan === evidence.scan &&
				present.stableId === evidence.stableId
				? id
				: undefined;
		}
		case "physical":
			for (const [address, present] of roster)
				if (
					present.kind === "physical" &&
					present.stableId === evidence.stableId
				)
					return address;
			return undefined;
	}
}

/** The live id of a card that re-enumerated under a new ALSA id. */
export function audioIdentitySuccessor(
	asrc: string,
	identities?: ReadonlyMap<string, AudioDeviceIdentity>,
	devices: Record<string, string> = audioDevices,
	remembered: ReadonlyMap<string, string> = rememberedAudioIdentities,
): string | undefined {
	if (asrc === AUDIO_SOURCE_AUTO || isPseudoAudioSource(asrc)) return undefined;
	if (asrc in devices) return undefined;

	const stableId = remembered.get(asrc);
	if (stableId === undefined || isModelOrPortIdentity(stableId))
		return undefined;
	if (identities === undefined)
		return audioAddressForEvidence(asrc, { kind: "physical", stableId });
	let successor: string | undefined;
	for (const [id, identity] of identities) {
		if (identity.stable_id !== stableId || !(id in devices)) continue;
		if (successor !== undefined) return undefined;
		successor = id;
	}
	return successor;
}

/**
 * Migrate a persisted `config.asrc` onto the live successor of a card that
 * re-enumerated under a new ALSA id, and PERSIST the migration.
 *
 * The kernel RECYCLES the card key `config.asrc` stores: replugging while the old
 * card is still held open yields a different id for the same hardware, so the
 * selection matches nothing and reads exactly like a genuine unplug — banner stuck,
 * label degraded to the raw key, and `resolveMeterPreference` aimed at a card that
 * no longer exists. Video has the same failure and the same fix
 * (`reconcileConfiguredSourceIdentity`). Only a STABLE-IDENTITY match migrates, so
 * a genuinely absent device is never swapped for whatever else is plugged in.
 */
export function reconcileConfiguredAudioIdentity(
	identities?: ReadonlyMap<string, AudioDeviceIdentity>,
	devices: Record<string, string> = audioDevices,
	remembered: ReadonlyMap<string, string> = rememberedAudioIdentities,
): boolean {
	const config = getConfig();
	const configured = config.asrc;
	if (configured === undefined) return false;
	const successor = audioIdentitySuccessor(
		configured,
		identities,
		devices,
		remembered,
	);
	if (successor === undefined) return false;

	config.asrc = successor;
	saveConfig();
	broadcastConfig(getConfig());
	logger.info(
		"audio: configured card re-enumerated under a new ALSA id — migrated by stable identity",
		{ from: configured, to: successor },
	);
	return true;
}

// `id` MUST equal the device-map key (the asrc wire string) so it stays byte-equal
// to the matching `asrcs` entry and `config.asrc` semantics are unchanged. Only the
// two pseudo-sources carry a `labelKey`; hardware device names are never translated.
function bluetoothAudioSourceEntry(source: BluetoothAudioSource): AudioSource {
	return {
		id: source.id,
		kind: "device",
		label: source.displayName,
		transport: "bluetooth",
		pcm_spec: source.pcmSpec,
		...(source.quality !== undefined ? { quality: source.quality } : {}),
		...(source.unavailableReason !== undefined
			? { unavailable_reason: source.unavailableReason }
			: {}),
	};
}

export function deriveAudioSources(
	devices: Record<string, string> = getAudioDevices(),
	displays: Map<string, AudioDeviceDisplay> | undefined = lastAudioDisplays,
	identities:
		| Map<string, AudioDeviceIdentity>
		| undefined = lastAudioIdentities,
	bluetooth: readonly BluetoothAudioSource[] = getBluetoothAudioSources(),
): AudioSource[] {
	const bluetoothById = new Map(bluetooth.map((source) => [source.id, source]));
	const entries = Object.keys(devices).map((name): AudioSource => {
		const bluetoothSource = bluetoothById.get(name);
		if (bluetoothSource !== undefined) {
			return bluetoothAudioSourceEntry(bluetoothSource);
		}
		if (name === NO_AUDIO_ID) {
			return { id: name, kind: "none", labelKey: "audio.sources.noAudio" };
		}
		if (name === DEFAULT_AUDIO_ID) {
			return {
				id: name,
				kind: "pipeline_default",
				labelKey: "audio.sources.pipelineDefault",
			};
		}
		const display = displays?.get(name);
		const label = display?.label;
		const identity = identities?.get(name);
		return {
			id: name,
			kind: "device",
			...(label !== undefined ? { label } : {}),
			...(display?.detail !== undefined ? { detail: display.detail } : {}),
			...(identity?.product_name !== undefined
				? { product_name: identity.product_name }
				: {}),
			...(identity?.transport !== undefined
				? { transport: identity.transport }
				: {}),
			...(identity?.stable_id !== undefined
				? { stable_id: identity.stable_id }
				: {}),
		};
	});

	// A gated Bluetooth row is absent from the picker MAP by design, so it is
	// appended here — LISTED, so the operator can see the microphone their board
	// really has and why it cannot be used, rather than having it silently
	// withheld (the disabled-with-reason house rule).
	const gated = bluetooth
		.filter(
			(source) =>
				source.unavailableReason !== undefined && !(source.id in devices),
		)
		.map(bluetoothAudioSourceEntry);
	return [...entries, ...gated];
}

function getAudioSrcName(id: string) {
	const name = getAudioSrcAliases()[id];
	if (name) return name;
	return id;
}

export function getAudioSrcId(name: string) {
	return getAudioSrcReverseAliases()[name] ?? name;
}

function addAudioCardById(list: Record<string, string>, id: string) {
	const name = getAudioSrcName(id);
	list[name] = id;
}

// The `/proc/asound/cards` read is isRealDevice()-gated and degrades to an empty
// longname map — `readTextFile` swallows read errors and `parseAsoundCards` never
// throws, so a garbled/absent/unreadable file never breaks the audio broadcast.
async function readCardLongnames(): Promise<Map<string, string>> {
	let longnames = new Map<string, string>();
	if (await isRealDevice()) {
		const text = await readTextFile(PROC_ASOUND_CARDS);
		if (text !== undefined) longnames = parseAsoundCards(text);
	}
	return longnames;
}

/** Re-resolve every audio label/detail and push the `status` audio surface. */
export async function broadcastAudioSources(
	current: () => boolean = () => true,
): Promise<void> {
	const scan = scannedAudioCards;
	const longnames = await readCardLongnames();
	if (!current() || scan !== scannedAudioCards) return;
	cardLongnames = longnames;
	publishAudioSources();
}

// A successful list wakes Start before its asynchronous display refresh.
// Join the accepted rows synchronously while dispatch still owns them. Never
// extend the lookup's permission to accept late replies past Stop or expiry.
export function audioSourcesAtDispatch(): AudioSource[] {
	const roster = getObservedEngineAudioDevices();
	if (roster && roster !== displayedRoster) return publishAudioSources();
	return deriveAudioSources();
}

function publishAudioSources(): AudioSource[] {
	const devices = getAudioDevices();
	displayedRoster = getEngineAudioDevices();
	lastAudioDisplays = resolveAudioDisplays(
		devices,
		displayedRoster,
		cardLongnames,
		cardAliases,
	);
	lastAudioIdentities = resolveAudioIdentities(
		devices,
		displayedRoster,
		cardAliases,
	);
	if (getObservedEngineAudioDevices() !== undefined) rememberAudioIdentities();
	const audio_sources = deriveAudioSources(
		devices,
		lastAudioDisplays,
		lastAudioIdentities,
	);
	refreshMixIds(getConfig());
	broadcastMsg("status", {
		asrcs: Object.keys(devices),
		audio_sources,
		audio_mix_excluded: excludedAudioInputs(getConfig(), audio_sources),
	});
	return audio_sources;
}

/**
 * Re-run the parts of `updateAudioDevices` that read the ENGINE's audio list,
 * after `sources.ts` commits a changed one.
 *
 * Deliberately NOT the whole of `updateAudioDevices()`: the sysfs card scan has
 * not changed (nothing was plugged), so re-walking `/sys/class/sound` would raise
 * a spurious lost-device verdict and re-blink the meter through
 * `noteMeterSelection`. What genuinely goes stale is the engine JOIN — the
 * label/identity maps and what "Auto" resolves to — so only those are redone.
 *
 * The meter preference IS one of those: "Auto" rule 5 joins the camera to its
 * same-`physical_group_id` audio card out of this very engine list, so a changed
 * list can move the resolved card without any sysfs change. Re-pushing costs
 * nothing when it did not — the bridge dedupes on the gap reason and preference,
 * so an unchanged pick broadcasts no gap.
 */
export async function reresolveAudioForEngineChange(
	current: () => boolean = () => true,
): Promise<void> {
	// `current` is the committing caller's guard (the engine-reconnect heal):
	// once it is torn down, no step below commits a cache or publishes. The
	// Bluetooth refresh checks it before its own commit.
	await refreshPipewireBluetoothAudioSourcesForEngineChange(current);
	if (!current()) return;
	composeAudioDevices();
	await broadcastAudioSources(current);
	if (!current()) return;
	refreshResolvedAsrcPreview();
	syncAudioMeterPreference();
	pendingProbe?.wake?.();
}

/**
 * Rebuild the audio-source list from the board's ALSA cards.
 *
 * `dir` is the TEST SEAM and is honoured verbatim; only the omitted (production)
 * argument is reconciled against the kernel by `resolveConfiguredAlsaCards`. The
 * drift that reconciliation exists for is between `setup.sound_device_dir` and
 * the kernel, so a caller that names a directory has already stated the answer —
 * second-guessing it would make every sysfs-shaped fixture report the HOST's own
 * sound cards instead.
 */
export async function updateAudioDevices(dir?: string) {
	const completeScan = beginAudioCardScan();
	// Ignore the onboard audio cards
	const exclude = [
		"tegrahda",
		"tegrasndt210ref",
		"rockchipdp0",
		"rockchiphdmi0",
		"rockchiphdmi1",
		"rockchiphdmi2",
		"rockchiphdmiind",
		"rockchipes8316",
	];
	// Devices to show at the top of the list. `hdmirx` is the mainline/edge-7.1
	// spelling of the same HDMI-RX capture card `rockchiphdmiin` names on the
	// vendor 6.1 BSP (see auto-audio.ts `HDMI_CARD_IDS`), so the port keeps its
	// top placement on either kernel track.
	const priority = [
		"HDMI",
		"rockchiphdmiin",
		"hdmirx",
		"rockchipes8388",
		"C4K",
		"usbaudio",
	];

	const cards =
		dir === undefined
			? await resolveConfiguredAlsaCards(deviceDir)
			: await scanAlsaCards(dir);

	const list: Record<string, true> = {};
	const captureCards = new Set<string>();
	const usbModels = new Map<string, string>();

	for (const card of cards) {
		// Skip over the IDs known not to be valid audio inputs, and over any card
		// the kernel proves is an output whatever the board happens to call it.
		if (exclude.includes(card.id)) continue;
		if (isPlaybackOnlyCard(card.entries)) continue;

		list[card.id] = true;
		if (hasCapturePcmNode(card.entries)) captureCards.add(card.id);
		if (card.usbModel !== undefined) usbModels.set(card.id, card.usbModel);
	}
	// First add any priority cards found
	const sortedList = {};
	for (const id of priority) {
		if (list[id]) addAudioCardById(sortedList, id);
		delete list[id];
	}

	// Then add the remaining cards in alphabetical order
	for (const id of Object.keys(list).sort()) {
		addAudioCardById(sortedList, id);
	}

	// Read alongside the card scan so the two vocabularies are always one pass
	// apart. Unreadable degrades to card-id-only aliases, i.e. the pre-existing
	// single-name behaviour — never a lost card.
	const aliases = buildCardAliases(
		cards,
		parseProcAsoundPcm(await readTextFile(PROC_ASOUND_PCM)),
	);
	if (!completeScan()) return;
	cardAliases = aliases;

	scannedAudioCards = sortedList;
	cardLongnames = new Map();
	displayedRoster = undefined;
	scannedCaptureCardIds = captureCards;
	scannedUsbModels = usbModels;
	composeAudioDevices();
	if (dir === undefined) await refreshEngineAudioDevices();
	if (!completeScan()) return;
	logger.debug("audio devices:", audioDevices);

	// Migrate BEFORE the lost verdict below: a card that only changed ALSA id is
	// not lost, and reporting it lost raises a persistent alert nothing can clear.
	reconcileConfiguredAudioIdentity();

	// Lifecycle indicator: the selected audio device vanishing mid-stream keeps
	// the stream running in SILENCE (Todo 17 failover — never a test tone); raise
	// a persistent notification so the operator knows the audio dropped.
	reportActiveAudioSource({
		isStreaming: getStreamingProcesses().length > 0,
		isDeviceLost: isSelectedAudioLost(
			getConfig().asrc,
			Object.keys(audioDevices),
		),
	});

	await broadcastAudioSources();

	// A re-enumeration may change what "Auto" resolves to; refresh the idle
	// preview (a no-op while streaming — the live value stays frozen).
	refreshResolvedAsrcPreview();

	// A re-enumeration can also change which ALSA card the operator's pick resolves
	// to (or bring it back after an unplug), so the idle meter is re-pointed too.
	syncAudioMeterPreference();

	// A hotplug re-enumeration may have brought in the device a stream start is
	// waiting on — wake the pending probe so it re-checks now instead of after
	// the next poll tick, beating the QW-J timeout (QW-E ↔ QW-J interaction).
	pendingProbe?.wake?.();
}

interface PendingProbe {
	readonly reject: () => void;
	readonly deadlineAt: number;
	wake?: () => void;
}
let pendingProbe: PendingProbe | undefined;

export function isAsrcProbeRejectResolved() {
	return pendingProbe !== undefined;
}

/**
 * Milliseconds the in-flight probe may still legitimately spend waiting for its
 * device, or 0 when none is pending. The start-retry runner defers its generic
 * per-attempt deadline by this much: without it the shorter generic deadline
 * preempts the probe and reports an absent audio device as an engine timeout.
 * Bounded by construction — never exceeds AUDIO_PROBE_TIMEOUT_MS.
 */
export function asrcProbeRemainingMs(now: number = Date.now()): number {
	if (pendingProbe === undefined) return 0;
	return Math.min(
		AUDIO_PROBE_TIMEOUT_MS,
		Math.max(0, pendingProbe.deadlineAt - now),
	);
}

export function clearAsrcProbeReject() {
	pendingProbe?.reject();
}

/**
 * The probe's failure detail for a Bluetooth microphone.
 *
 * ENRICHMENT ONLY — the terminal class stays the existing
 * `audio_source_unavailable`, because the fact is the same one: the selected
 * input could not be opened. What the message adds is which microphone it was
 * and whether BlueZ still sees it, so "the headset is off" and "Bluetooth audio
 * is not running" stop reading identically. The registry state is REPORTED here
 * and is never consulted to decide whether the probe passes.
 */
function audioProbeFailureDetail(asrc: string): string {
	if (!isBluetoothAudioSourceId(asrc)) return `Audio device '${asrc}'`;
	const target = describeBluetoothAudioTarget(asrc);
	if (target === undefined) return `Bluetooth microphone '${asrc}'`;
	const link = target.connected
		? "still connected, but it published no Bluetooth audio capture stream"
		: "no longer connected";
	return `Bluetooth microphone '${target.displayName}' (${link})`;
}

export class AudioProbeTimeoutError extends Error {
	constructor(public readonly device: string) {
		super(
			`${audioProbeFailureDetail(device)} did not appear within ${AUDIO_PROBE_TIMEOUT_MS}ms`,
		);
		this.name = "AudioProbeTimeoutError";
	}
}

export async function asrcProbe(
	asrc: string,
	evidence?: AudioIdentityEvidence,
): Promise<string> {
	if (evidence?.kind === "unavailable") throw new AudioProbeTimeoutError(asrc);
	const present = () => {
		const id =
			evidence === undefined
				? (audioIdentitySuccessor(asrc) ?? asrc)
				: audioAddressForEvidence(asrc, evidence);
		return id === undefined ? undefined : audioDevices[id];
	};
	if (isBluetoothAudioSourceId(asrc)) await refreshBluetoothAudioDevices();
	const available = present();
	if (available) return available;
	if (evidence?.kind === "address-only") throw new AudioProbeTimeoutError(asrc);

	return new Promise((res: (id: string) => void, rej: (err: Error) => void) => {
		// Cancel any prior pending probe before starting a new one
		clearAsrcProbeReject();
		// Each probe owns its timers: a settled one never settles the next.
		const settle = () => {
			clearTimeout(timeoutHandle);
			if (pendingProbe === probe) pendingProbe = undefined;
			probe.wake?.();
		};
		const probe: PendingProbe = {
			reject: () => {
				settle();
				rej(new AudioProbeTimeoutError(asrc));
			},
			deadlineAt: Date.now() + AUDIO_PROBE_TIMEOUT_MS,
		};
		pendingProbe = probe;

		// Set timeout for audio device probe (QW-J)
		const timeoutHandle = setTimeout(probe.reject, AUDIO_PROBE_TIMEOUT_MS);

		const poll = async () => {
			while (pendingProbe === probe) {
				// A BlueALSA PCM appears on D-Bus, not in `/sys/class/sound`, so no
				// udev hotplug can reveal it — the probe has to ask. Bounded by the
				// same grace window as every other selection.
				if (isBluetoothAudioSourceId(asrc)) {
					await refreshBluetoothAudioDevices();
				}
				if (pendingProbe !== probe) return;
				const audioSrcId = present();
				if (audioSrcId) {
					settle();
					res(audioSrcId);
					return;
				}
				const msg = `Selected audio input '${asrc}' is unavailable. Waiting for it before starting the stream...`;
				notificationBroadcast("asrc_not_found", "error", msg, 2, true, false);

				// Sleep one poll interval, but wake early if a hotplug re-enumeration
				// signals a device-list change (from updateAudioDevices).
				await new Promise<void>((r) => {
					const sleepHandle = setTimeout(r, AUDIO_SOURCE_POLL_DELAY);
					probe.wake = () => {
						clearTimeout(sleepHandle);
						delete probe.wake;
						r();
					};
				});
			}
		};

		void poll();
	});
}

let audioWatcher: AudioDeviceWatcher | undefined;

export function startAudioDeviceWatcher(isStreaming?: () => boolean) {
	if (audioWatcher) return audioWatcher;
	const opts = {
		dir: deviceDir,
		onChange: () => void updateAudioDevices(),
		...(isStreaming ? { isStreaming } : {}),
	};
	audioWatcher = createAudioDeviceWatcher(opts);
	return audioWatcher;
}

export function stopAudioDeviceWatcher() {
	audioWatcher?.stop();
	audioWatcher = undefined;
}
