/*
    CeraUI - web UI for the CeraLive project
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

// Hotplug input discovery (Task 34). Scans v4l2 capture nodes + the unified
// audio device list (Task 13), de-duplicates by display name, and broadcasts a
// `devices` payload on every add/remove. Drives the cerastream hotplug picker
// and the live `switch-input` RPC. Engine-agnostic: the v4l2 scan is the source
// on both a real device and in dev/e2e (where modprobe v4l2loopback is real),
// while the actual gapless switch is delegated to the cerastream engine over IPC
// only when streaming on cerastream. Every effectful collaborator is injected so
// the registry is exercisable against an in-memory fixture with no hardware.

import fs from "node:fs";
import { readdir } from "node:fs/promises";

import type { CaptureDevice as CerastreamCaptureDevice } from "@ceraui/cerastream";
import {
	type CaptureDevice,
	type CaptureMode,
	captureModeSchema,
	type DeviceKind,
	type DevicesMessage,
	deviceKindSchema,
	type SourceSignal,
	type StreamingEngineKind,
	SWITCH_INPUT_ERRORS,
	type SwitchInputOutput,
} from "@ceraui/rpc/schemas";

import { logger as defaultLogger } from "../../helpers/logger.ts";
import { readTextFile } from "../../helpers/text-files.ts";
import { getConfig, saveConfig } from "../config.ts";
import { notificationBroadcast } from "../ui/notifications.ts";
import { getAudioDevices } from "./audio.ts";
import {
	currentStableId,
	deviceStableId,
	hasTwin,
	isSameCamera,
	usbPort,
} from "./camera-identity.ts";
import { layoutOnAir } from "./capture-resilience.ts";
import { captureWritePending } from "./config-change-staging.ts";
import {
	VIDEO_HOTPLUG_DEBOUNCE_MS,
	VIDEO_HOTPLUG_POLL_INTERVAL_MS,
	VIDEO_SIGNAL_RECHECK_INTERVAL_MS,
} from "./constants.ts";
import { releasesV4l2Node } from "./held-devices.ts";
import { reportActiveVideoSource } from "./lifecycle-indicators.ts";
import { applyOnboardVideoDisplayRule } from "./onboard-display-names.ts";
import { getStreamLifecycleState } from "./stream-lifecycle-status.ts";
import { getConfiguredEngine } from "./streaming-engine.ts";
import { getStreamingProcesses } from "./streamloop/process-runner.ts";

const VIDEO_DIR = "/sys/class/video4linux";
const DEV_DIR = "/dev";
const VIDEO_CARD_RE = /^video\d+$/;

// Audio sentinels from audio.ts that are pipeline pseudo-sources, not devices.
const AUDIO_PSEUDO_SOURCES = new Set(["No audio", "Pipeline default"]);

export interface DeviceRegistryDeps {
	listVideoCards: () => Promise<string[]>;
	readCardName: (card: string) => Promise<string | undefined>;
	getAudioSources: () => Record<string, string>;
	getEngine: () => StreamingEngineKind;
	isStreaming: () => boolean;
	engineSwitch: (inputId: string) => Promise<void>;
	// Engine device source: the engine's mapped device list when it is reachable
	// (a live control session), or `null` when unreachable — the registry then
	// falls back to the local v4l2 scan. Returning `null` is the reachability
	// signal, so the registry never needs a separate engine-liveness probe.
	getEngineDevices: () => Promise<CaptureDevice[] | null>;
	// Persisted operator video-input selection + a clearer, injected so the
	// engine-up reconciliation stays unit-testable without config singletons.
	getSelectedVideoInput: () => string | undefined;
	clearSelectedVideoInput: () => void;
	// The KIND `last_seen_devices` remembers for a persisted selection, matched
	// by current id or by a retired `previousIds` path. It is the only way to
	// ask whether an id that is ABSENT from the engine list is one whose absence
	// can even be evidence — see `reconcileSelectedInput`.
	getRememberedDeviceKind: (inputId: string) => DeviceKind | undefined;
	notify: (
		name: string,
		type: "success" | "warning" | "error",
		msg: string,
		duration: number,
		isPersistent: boolean,
		isDismissable: boolean,
		authedOnly: boolean,
		key: string,
	) => void;
	broadcast: (type: string, data: unknown) => void;
	// Fired on a video-device SET change, carrying the list this scan actually
	// observed, so the unified `sources` snapshot can be rebuilt. The default
	// still prefers a fresh authoritative engine `list-devices` probe (its typed
	// kinds beat the v4l2 scan's display-name heuristic) and only falls back to
	// the observed list when that probe fails — a retained-because-unreachable
	// cache would otherwise keep an unplugged device on screen.
	onDevicesChanged: (observed: readonly CaptureDevice[]) => void;
	// Fired on a fixed interval REGARDLESS of whether anything changed, because
	// the change it exists to catch is invisible to every detector above: a
	// device whose signal appears or disappears keeps its node and its place in
	// the set. Only the engine can answer it, so this hands the observed list to
	// a fresh `list-devices` probe.
	onSignalRecheck: (observed: readonly CaptureDevice[]) => void;
	reportActiveVideoSource: typeof reportActiveVideoSource;
	watch: typeof fs.watch;
	now: () => number;
	debounceMs: number;
	pollMs: number;
	signalRecheckMs: number;
	logger: Pick<typeof defaultLogger, "debug" | "warn" | "error">;
}

interface DeviceScan {
	devices: CaptureDevice[];
	engineListed: boolean;
}

export interface DeviceRegistry {
	scan(): Promise<CaptureDevice[]>;
	getMessage(): DevicesMessage;
	getDevices(): CaptureDevice[];
	getActiveInput(): string | undefined;
	rescan(): Promise<DevicesMessage>;
	switchInput(inputId: string): Promise<SwitchInputOutput>;
	start(): void;
	stop(): void;
}

/**
 * Group a discovered video node from its display name. The cerastream engine
 * supplies a richer kind on a real device (consumed verbatim via
 * {@link mapEngineDeviceKind}); this heuristic only drives picker grouping in
 * the v4l2-scan FALLBACK path, so a miss is cosmetic (lands in "other").
 *
 * ORDER MATTERS: the USB/UVC test runs BEFORE the HDMI test. A USB/UVC capture
 * dongle routinely carries "HDMI" in its product name (e.g. "RØDE HDMI to
 * USB-C") because it captures an HDMI signal over USB — it is a USB device, not
 * an HDMI-RX capture. Testing usb/uvc first stops such dongles being mislabeled
 * "hdmi". A genuine HDMI-RX node (e.g. "rk_hdmirx") carries none of the USB/UVC
 * tokens, so it still falls through to the hdmi test correctly.
 */
export function deriveKind(name: string): DeviceKind {
	const n = name.toLowerCase();
	if (/usb|uvc|cam|webcam|c4k|camlink|decklink/.test(n)) return "usb";
	if (/hdmi/.test(n)) return "hdmi";
	if (/rtmp|srt|ingest|network/.test(n)) return "network";
	if (/test|loopback|dummy|pattern/.test(n)) return "test";
	return "other";
}

/**
 * Map the cerastream engine's typed capture `kind`
 * (including non-streamable `raw_video` and capless `unknown`) onto the CeraUI
 * {@link DeviceKind}. When the engine reports a `kind` it is AUTHORITATIVE — the
 * heuristic {@link deriveKind} is skipped entirely; an unknown/unrecognized
 * engine kind (a future engine value) collapses to `"other"`. When `kind` is
 * absent (a legacy engine, or the v4l2 fallback scan), the display-name
 * heuristic is used instead.
 */
export function mapEngineDeviceKind(
	kind: string | undefined,
	displayName: string,
): DeviceKind {
	if (kind !== undefined) {
		const parsed = deviceKindSchema.safeParse(kind);
		return parsed.success ? parsed.data : "other";
	}
	return deriveKind(displayName);
}

/**
 * The engine-video join record derives from the in-repo @ceraui/cerastream device
 * shape — the VIDEO twin of `audio-naming.ts`'s `EngineAudioDevice` (#312), so
 * the producer's schema version IS the compile-time boundary.
 *
 * `modes` is now the producer's TYPED `CaptureMode[]` rather than the loose
 * `readonly unknown[]` it was hand-declared as, so mode-family drift is a
 * compile error. RUNTIME behaviour is unchanged: {@link engineModes} still
 * `safeParse`s each family and drops the ones this build does not know rather
 * than rejecting the whole device.
 *
 * `stable_id` is reboot-stable hardware identity (cerastream Todo 20), carried
 * verbatim so sources reconciliation migrates a re-enumerated device by identity
 * rather than node path (Todo 34). `physical_group_id` is the
 * `usb:<topology-token>` shared by every row of ONE physical device (cerastream
 * ADR-0008) — the join key the "Auto" audio resolver matches on.
 */
export type EngineCaptureDevice = Pick<
	CerastreamCaptureDevice,
	| "input_id"
	| "device_path"
	| "display_name"
	| "media_class"
	| "kind"
	| "caps"
	| "modes"
	| "stable_id"
	| "physical_group_id"
>;

/** Map one engine device onto a CeraUI {@link CaptureDevice}: ids are carried
 *  verbatim (path-preferred, the single id namespace) and the engine's typed
 *  `kind` wins when present (see {@link mapEngineDeviceKind}).
 *
 *  `display_name` is the ONE field this seam rewrites: a known ONBOARD driver id
 *  (`rk_hdmirx`) is replaced by its static operator-facing name. This is the
 *  single seam every consumer of the engine device list flows through — the
 *  `sources` broadcast, the legacy `devices` broadcast, and the persisted
 *  last-seen snapshots alike — so the raw id never reaches a UI surface. Ids and
 *  routing (`input_id` / `device_path`) are UNTOUCHED; this is display-only.
 *  The RAW name still drives {@link mapEngineDeviceKind}, so the kind heuristic
 *  sees exactly what the engine reported. */
export function fromEngineDevice(device: EngineCaptureDevice): CaptureDevice {
	return {
		input_id: device.input_id,
		device_path: device.device_path,
		display_name: applyOnboardVideoDisplayRule(device.display_name),
		media_class: device.media_class,
		kind: mapEngineDeviceKind(device.kind, device.display_name),
		...(device.caps !== undefined ? { caps: device.caps } : {}),
		...(engineModes(device.modes) ?? {}),
		...(device.stable_id !== undefined ? { stable_id: device.stable_id } : {}),
		...(device.physical_group_id !== undefined
			? { physical_group_id: device.physical_group_id }
			: {}),
		signal: engineSignal(device),
	};
}

/**
 * The signal verdict for a device the ENGINE answered for. Zero caps is a real
 * finding here, not a gap: the engine listed the device, so it probed it, and it
 * projected nothing usable — the idle-HDMI-RX case. Verified on a real Rock 5B+
 * where cerastream OMITS `caps` entirely for the severed-link node while the
 * live UVC device beside it carries 64 of them, so an absent array and an empty
 * one mean the same thing on this path and both read `absent`.
 *
 * This is exactly why the verdict is stamped HERE and nowhere else: only this
 * seam knows the engine is the author of the row. `buildDeviceList`'s v4l2
 * fallback scan carries no caps because nothing probed for them, and stamping
 * `absent` there would report every device as signal-less whenever the engine is
 * down. It leaves the field unset, which reads as `unknown`.
 */
function engineSignal(device: EngineCaptureDevice): SourceSignal {
	return (device.caps?.length ?? 0) > 0 ? "present" : "absent";
}

/**
 * The mode families this build can actually route, parsed one at a time.
 *
 * Per-family rather than per-device on purpose: cerastream may add an
 * `InputKind` before CeraUI knows it, and refusing the whole device over one
 * unrecognised family would lose the camera entirely — the none-cap policy the
 * capability layer already follows. An entirely absent or entirely unparseable
 * list omits the field, which reads as "no split reported".
 */
function engineModes(
	modes: readonly unknown[] | undefined,
): { modes: CaptureMode[] } | undefined {
	if (modes === undefined) return undefined;
	const parsed = modes
		.map((mode) => captureModeSchema.safeParse(mode))
		.filter((result) => result.success)
		.map((result) => result.data);
	return parsed.length > 0 ? { modes: parsed } : undefined;
}

/** Preserve node membership; equal display names do not identify a capture node. */
export function buildDeviceList(
	videoCards: Array<{ card: string; name: string }>,
	audioSources: Record<string, string>,
): CaptureDevice[] {
	const devices: CaptureDevice[] = [];
	for (const { card, name } of videoCards) {
		if (!VIDEO_CARD_RE.test(card)) continue;
		const display = name.trim() || card;
		devices.push({
			// Path-form id (`/dev/<card>`) matches the engine's path-preferred id
			// scheme, so a device switched by id from this fallback scan uses the
			// SAME id the engine itself would report — no engine-up/down mismatch.
			input_id: `/dev/${card}`,
			device_path: `/dev/${card}`,
			// Same rule as fromEngineDevice, so engine-down never shows a raw id.
			display_name: applyOnboardVideoDisplayRule(display),
			media_class: "video",
			kind: deriveKind(display),
		});
	}
	for (const [name, id] of Object.entries(audioSources)) {
		if (AUDIO_PSEUDO_SOURCES.has(name)) continue;
		devices.push({
			input_id: `audio:${id}`,
			device_path: `alsa:${id}`,
			display_name: name,
			media_class: "audio",
			kind: "audio",
		});
	}
	return devices;
}

function defaultEngineSwitch(inputId: string): Promise<void> {
	// Lazy import keeps the cerastream control-IPC graph out of this module's
	// load path; it is only needed for a real on-device gapless switch.
	return import("./cerastream-backend.ts").then(({ cerastreamBackend }) =>
		cerastreamBackend
			.switchInput({ input_id: inputId, mode: "manual" })
			.then(() => undefined),
	);
}

async function defaultGetEngineDevices(): Promise<CaptureDevice[] | null> {
	// Reachable == a live control session holds a client (during a stream); when
	// idle CeraUI holds no connection, so the engine is treated as unreachable and
	// the local v4l2 scan is the truthful source. No per-poll connect churn.
	//
	// It is deliberately NOT redirected to the scenario device list under
	// MOCK_SCENARIO: this scan is also `switchInput`'s reachability gate, and a
	// device the scenario makes VISIBLE in the picker still has no engine or
	// v4l2 node behind it on a dev host, so the honest answer to a live switch
	// there is SOURCE_LOST. The `sources` rebuild reads the scenario instead —
	// see `observedForSourcesRebuild` in sources.ts.
	try {
		const { cerastreamBackend } = await import("./cerastream-backend.ts");
		const result = await cerastreamBackend.listDevicesIfActive();
		if (result === null) return null;
		return result.devices.map((d) =>
			fromEngineDevice({
				input_id: d.input_id,
				device_path: d.device_path,
				display_name: d.display_name,
				media_class: d.media_class,
				kind: d.kind,
				caps: d.caps,
				modes: d.modes,
				stable_id: d.stable_id,
				physical_group_id: d.physical_group_id,
			}),
		);
	} catch (err) {
		defaultLogger.debug("device discovery: engine device fetch failed", {
			err,
		});
		return null;
	}
}

function defaultClearSelectedVideoInput(): void {
	const config = getConfig();
	if (config.selected_video_input === undefined) return;
	config.selected_video_input = undefined;
	// The save itself publishes the clear (rpc/config-broadcast.ts).
	saveConfig();
}

/** The saved identity of the camera on this number, if that is the chosen one. */
function chosenIdentity(inputId: string | undefined): string | undefined {
	const { source, source_stable_id: saved } = getConfig();
	return saved && source === inputId ? currentStableId(saved) : undefined;
}

/** The identity of a listed camera. Its microphone has the same one. */
const videoIdentity = (device: CaptureDevice): string | undefined =>
	device.media_class === "video" ? deviceStableId(device) : undefined;

/**
 * The selected source by its identity: another camera can have had its number before, or
 * have it now. Without an identity, the last camera seen on the number.
 */
function defaultRememberedDeviceKind(inputId: string): DeviceKind | undefined {
	const { last_seen_devices: seen = [] } = getConfig();
	const stableId = chosenIdentity(inputId);
	const remembered =
		(stableId && seen.find((d) => d.stableId === stableId)) ||
		seen.find((d) => d.id === inputId) ||
		seen.find((d) => d.previousIds?.includes(inputId));
	return remembered?.kind;
}

function defaultDeps(): DeviceRegistryDeps {
	return {
		listVideoCards: () => readdir(VIDEO_DIR).catch(() => []),
		readCardName: (card) => readTextFile(`${VIDEO_DIR}/${card}/name`),
		getAudioSources: getAudioDevices,
		getEngine: getConfiguredEngine,
		isStreaming: () => getStreamingProcesses().length > 0,
		engineSwitch: defaultEngineSwitch,
		getEngineDevices: defaultGetEngineDevices,
		getSelectedVideoInput: () => getConfig().selected_video_input,
		clearSelectedVideoInput: defaultClearSelectedVideoInput,
		getRememberedDeviceKind: defaultRememberedDeviceKind,
		notify: notificationBroadcast,
		broadcast: (type, data) => {
			void import("../ui/websocket-server.ts").then(({ broadcastMsg }) =>
				broadcastMsg(type, data),
			);
		},
		onDevicesChanged: (observed) => {
			void import("./sources.ts").then(({ refreshSourcesForHotplug }) =>
				refreshSourcesForHotplug(observed),
			);
		},
		onSignalRecheck: (observed) => {
			void import("./sources.ts").then(({ recheckSourceSignals }) =>
				recheckSourceSignals(observed),
			);
		},
		reportActiveVideoSource,
		watch: fs.watch,
		now: () => performance.now(),
		debounceMs: VIDEO_HOTPLUG_DEBOUNCE_MS,
		pollMs: VIDEO_HOTPLUG_POLL_INTERVAL_MS,
		signalRecheckMs: VIDEO_SIGNAL_RECHECK_INTERVAL_MS,
		logger: defaultLogger,
	};
}

/**
 * The selected source and the listed devices, each by its identity: a lost camera is
 * the same one under another number, also when the operator has switched away since,
 * and another camera that takes its number is not. A selected source saved without an
 * identity goes by its number. For one that has an identity, a device on its number
 * that has none tells nothing: CeraUI's own scan never knows which camera it sees.
 * Nor does its absence there when the engine takes it from the kernel (`hidden`).
 * In another USB port the selected one can have another identity (`isSameCamera`). The
 * engine takes one without a serial back there under its old number only, and one that
 * shares its serial with another camera under any number. With that other one in the
 * layout, one camera is not both: the only one that can be the second is the second.
 */
function videoPresence(
	devices: readonly CaptureDevice[],
	selected: string | undefined,
	hidden: boolean,
): Pick<
	Parameters<typeof reportActiveVideoSource>[0],
	"activeSourceId" | "presentSourceIds" | "activeSourceUnknown"
> {
	const wanted = chosenIdentity(selected);
	const active = wanted ?? selected;
	const second = layoutOnAir()?.secondary_stable_id;
	// The engine lists a pulled camera for some seconds, but its USB port is empty.
	const [only, ...others] = devices.filter(
		(device) =>
			isSameCamera(second, videoIdentity(device)) &&
			usbPort(device.physical_group_id) !== undefined,
	);
	const isSecond = (device: CaptureDevice) =>
		device === only && others.length === 0 && !isSameCamera(second, wanted);
	const present = devices.map((device) => {
		const { input_id: number } = device;
		if (wanted === undefined && number === selected) return number;
		const id = videoIdentity(device);
		const isTakenBack =
			number === selected || (hasTwin(wanted ?? "") && !isSecond(device));
		if (wanted && isTakenBack && isSameCamera(wanted, id)) return wanted;
		return id || number;
	});
	const unknown =
		active !== undefined &&
		!present.includes(active) &&
		(hidden || (selected !== undefined && present.includes(selected)));
	return {
		activeSourceId: active,
		presentSourceIds: present,
		...(unknown && { activeSourceUnknown: true }),
	};
}

export function createDeviceRegistry(
	overrides: Partial<DeviceRegistryDeps> = {},
): DeviceRegistry {
	const deps: DeviceRegistryDeps = { ...defaultDeps(), ...overrides };

	let devices: CaptureDevice[] = [];
	let activeInput: string | undefined;
	let lastSerialized = "";
	let lastDeviceSetSerialized = "";
	let debounceHandle: ReturnType<typeof setTimeout> | undefined;
	let pollHandle: ReturnType<typeof setInterval> | undefined;
	let signalRecheckHandle: ReturnType<typeof setInterval> | undefined;
	let devWatcher: fs.FSWatcher | undefined;
	let stopped = false;
	let engineWasReachable = false;
	let unconfirmedAbsentSelection: string | undefined;

	async function v4l2Scan(): Promise<CaptureDevice[]> {
		const cards = (await deps.listVideoCards()).sort();
		const named: Array<{ card: string; name: string }> = [];
		for (const card of cards) {
			if (!VIDEO_CARD_RE.test(card)) continue;
			const name = (await deps.readCardName(card)) ?? card;
			named.push({ card, name });
		}
		return buildDeviceList(named, deps.getAudioSources());
	}

	// A persisted `selected_video_input` that the engine's freshly-reported device
	// list no longer contains is stale; clear it (never keep an invalid stale
	// number silently) and surface a broadcast + user-facing notification. Only the
	// number goes: the chosen `source` stays, and names the camera at the next Start.
	//
	// EXCEPT for a kind that RELEASES its v4l2 node. This runs on the
	// unreachable→reachable EDGE, and for a libuvc-driven camera that edge IS the
	// engine letting go of the device: the session's control socket closes, and
	// the node is re-registered only after libuvc reattaches `uvcvideo` (measured
	// 0.4-2.0 s). The first list the engine answers with in that window
	// truthfully omits a camera that is perfectly healthy — so clearing on it
	// DESTROYS a working selection, and the operator is then locked out with
	// "your selected video input is no longer available" plus a start that can
	// never succeed. Observed on the board after every failed start.
	//
	// Absence at this edge is therefore not evidence for such a kind; it takes a
	// SECOND consecutive engine-authored observation to become one. Every other
	// kind keeps the byte-identical clear-on-first-absence behaviour, because for
	// them a missing node genuinely is a disconnect.
	//
	// A camera that is listed under another number is not absent. It can drop out just
	// after Start and be back by this check, before the source list has moved the number.
	// In another USB port one with a twin has to be chosen again, so there it is absent.
	function reconcileSelectedInput(engineDevices: CaptureDevice[]): void {
		const selected = deps.getSelectedVideoInput();
		if (!selected || captureWritePending()) return;
		const chosen = chosenIdentity(selected);
		if (
			engineDevices.some(
				(d) =>
					d.input_id === selected || (chosen && videoIdentity(d) === chosen),
			)
		) {
			unconfirmedAbsentSelection = undefined;
			return;
		}
		if (releasesV4l2Node(deps.getRememberedDeviceKind(selected))) {
			if (unconfirmedAbsentSelection !== selected) {
				unconfirmedAbsentSelection = selected;
				deps.logger.debug(
					"device discovery: selected input absent while the engine may still be releasing it — awaiting confirmation before clearing",
					{ selected },
				);
				return;
			}
		}
		unconfirmedAbsentSelection = undefined;
		deps.clearSelectedVideoInput();
		deps.logger.warn(
			"device discovery: persisted selected_video_input is absent from the engine device list — clearing stale selection",
			{ selected },
		);
		deps.notify(
			"video-input-reset",
			"warning",
			"The selected source isn't available right now. Choose another source or check its settings, then try again.",
			5,
			false,
			true,
			true,
			"live.startFailed.source_unavailable",
		);
	}

	/** The chosen source, if it is a camera. */
	function chosenCamera(): string | undefined {
		const { source } = getConfig();
		return source !== undefined &&
			deps.getRememberedDeviceKind(source) !== undefined
			? source
			: undefined;
	}

	async function observe(): Promise<DeviceScan> {
		const engineDevices = await deps.getEngineDevices();
		if (engineDevices !== null) {
			// Engine reachable → authoritative source (engine ids + typed kinds).
			// On the unreachable→reachable transition, reconcile the persisted
			// selection against the engine's newly-reported device list.
			if (!engineWasReachable) {
				engineWasReachable = true;
				reconcileSelectedInput(engineDevices);
			}
			return { devices: engineDevices, engineListed: true };
		}
		engineWasReachable = false;
		return { devices: await v4l2Scan(), engineListed: false };
	}

	async function scan(): Promise<CaptureDevice[]> {
		return (await observe()).devices;
	}

	function getMessage(): DevicesMessage {
		return {
			engine: deps.getEngine(),
			...(activeInput ? { active_input: activeInput } : {}),
			devices,
		};
	}

	function applyAndBroadcast(next: DeviceScan): DevicesMessage {
		devices = next.devices;
		const message = getMessage();
		const serialized = JSON.stringify(message);
		if (serialized !== lastSerialized) {
			lastSerialized = serialized;
			deps.broadcast("devices", message);
		}
		// Trigger a unified-sources rebuild ONLY on a genuine device-SET change —
		// keyed on the device array alone, so a live active_input switch (same set)
		// never re-probes the engine, and the very first scan (boot seed, already
		// covered by main.ts) is not treated as a hotplug.
		const deviceSetSerialized = JSON.stringify(devices);
		if (deviceSetSerialized !== lastDeviceSetSerialized) {
			const isInitialScan = lastDeviceSetSerialized === "";
			lastDeviceSetSerialized = deviceSetSerialized;
			if (!isInitialScan) deps.onDevicesChanged(devices);
		}
		// Lifecycle indicator: the applied video source vanishing from the device
		// set WHILE streaming raises a persistent notification (the idle
		// SourceSection banner never mounts live, so this was previously silent).
		// Evaluated on every apply (not just a set change) so a re-plug clears it.
		// Stop closes the camera before discovery lists it again: not a loss.
		if (getStreamLifecycleState() !== "stopping") {
			// Not `activeInput`: a live switch is saved, and only the saved number
			// follows the camera. `reconcileSelectedInput` can have emptied that number,
			// in an earlier stream too, but the camera is still the chosen one.
			const selected = deps.getSelectedVideoInput() ?? chosenCamera();
			const hidden =
				!next.engineListed &&
				selected !== undefined &&
				releasesV4l2Node(deps.getRememberedDeviceKind(selected));
			deps.reportActiveVideoSource({
				isStreaming: deps.isStreaming(),
				...videoPresence(devices, selected, hidden),
				engineListed: next.engineListed,
			});
		}
		return message;
	}

	async function rescan(): Promise<DevicesMessage> {
		try {
			return applyAndBroadcast(await observe());
		} catch (err) {
			deps.logger.warn("device discovery: scan failed", { err });
			return getMessage();
		}
	}

	async function switchInput(inputId: string): Promise<SwitchInputOutput> {
		const started = deps.now();
		// Re-scan fresh so a device yanked since the last broadcast is caught.
		let observed: DeviceScan;
		try {
			observed = await observe();
		} catch (err) {
			deps.logger.error("device switch: rescan failed", { err });
			return { success: false, error: SWITCH_INPUT_ERRORS.SWITCH_FAILED };
		}
		applyAndBroadcast(observed);

		const target = observed.devices.find((d) => d.input_id === inputId);
		if (!target) {
			return {
				success: false,
				error: SWITCH_INPUT_ERRORS.SOURCE_LOST,
				...(activeInput ? { active_input: activeInput } : {}),
			};
		}

		try {
			if (deps.getEngine() === "cerastream" && deps.isStreaming()) {
				await deps.engineSwitch(inputId);
			}
		} catch (err) {
			deps.logger.error("device switch: engine switch failed", { err });
			return {
				success: false,
				error: SWITCH_INPUT_ERRORS.SWITCH_FAILED,
				...(activeInput ? { active_input: activeInput } : {}),
			};
		}

		activeInput = inputId;
		const gap_ms = Math.max(0, Math.round(deps.now() - started));
		applyAndBroadcast(observed);
		return { success: true, active_input: inputId, gap_ms };
	}

	function fireDebounced(): void {
		if (debounceHandle) clearTimeout(debounceHandle);
		debounceHandle = setTimeout(() => {
			debounceHandle = undefined;
			void rescan();
		}, deps.debounceMs);
	}

	function start(): void {
		stopped = false;
		void rescan();
		try {
			devWatcher = deps.watch(DEV_DIR, (_event, filename) => {
				if (!filename || String(filename).startsWith("video")) fireDebounced();
			});
			devWatcher.on("error", (err: unknown) => {
				deps.logger.warn("device discovery: dev watch error", { err });
				devWatcher?.close();
				devWatcher = undefined;
			});
		} catch (err) {
			deps.logger.warn("device discovery: cannot watch /dev", { err });
		}
		// The poll is the reliable detector (sysfs/devtmpfs inotify is flaky);
		// fs.watch above is only the fast path.
		pollHandle = setInterval(() => {
			if (!stopped) void rescan();
		}, deps.pollMs);
		signalRecheckHandle = setInterval(() => {
			if (!stopped) deps.onSignalRecheck(devices);
		}, deps.signalRecheckMs);
	}

	function stop(): void {
		stopped = true;
		if (debounceHandle) {
			clearTimeout(debounceHandle);
			debounceHandle = undefined;
		}
		if (pollHandle) {
			clearInterval(pollHandle);
			pollHandle = undefined;
		}
		if (signalRecheckHandle) {
			clearInterval(signalRecheckHandle);
			signalRecheckHandle = undefined;
		}
		devWatcher?.close();
		devWatcher = undefined;
	}

	return {
		scan,
		getMessage,
		getDevices: () => devices,
		getActiveInput: () => activeInput,
		rescan,
		switchInput,
		start,
		stop,
	};
}

// Process-wide singleton wired with the real collaborators; main.ts starts it.
export const deviceRegistry: DeviceRegistry = createDeviceRegistry();

export function startDeviceDiscovery(): void {
	deviceRegistry.start();
}

export function getDevicesMessage(): DevicesMessage {
	return deviceRegistry.getMessage();
}
