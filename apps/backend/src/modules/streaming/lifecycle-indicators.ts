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

// Mid-stream lifecycle indicators (Todo 20).
//
// Four highest-value "something broke WHILE you're live" signals that were
// previously silent on the device path:
//
//   1. active video source disconnected mid-stream (devices.ts hotplug)
//   2. active audio device vanished mid-stream (audio watcher; the stream keeps
//      running in SILENCE — never a test tone, per Todo 17's failover semantics)
//   3. all bonded links down mid-stream (0 active of N>0, from the truthful
//      srtla link telemetry Todo 19 made honest)
//   4. streaming engine crashed / recovered (the control socket dropped while
//      streaming; the engine-reconnect loop + the passthrough bridge detect it)
//
// Each indicator is EMIT-ON-TRANSITION: entering the bad state raises ONE
// persistent error notification (deduped by name — a repeated "still bad" report
// never re-toasts); recovering removes that persistent notification and raises a
// single transient toast. Video discovery can only ask for a picture check.
// A stream stop clears any lingering
// indicator SILENTLY (no false "recovered" toast — the stream ended, it did not
// heal). Every effectful surface (notify / removeNotification) is injected so the
// transition machine is exercisable fixture-driven with no real broadcast.

import { emitEvent } from "../events/emit.ts";
import {
	notificationBroadcast,
	notificationRemove,
} from "../ui/notifications.ts";
import { currentStableId } from "./camera-identity.ts";

/** The four indicator identities. Notification NAME == the persistent key. */
export type LifecycleIndicator =
	| "active-source-lost"
	| "active-audio-lost"
	| "all-links-down"
	| "engine-crashed";

interface IndicatorCopy {
	/** Persistent error copy shown while the bad state holds. */
	lostKey: string;
	lostMsg: string;
	/** Transient copy shown once when the condition clears. */
	recoveredKey: string;
	recoveredMsg: string;
}

/**
 * Per-indicator copy. `*Key` is the dotted message key the frontend toast
 * host resolves via `m`; `*Msg` is the English wire fallback used when no
 * translation leaf exists. The audio copy deliberately names the SILENCE failover
 * (Todo 17) — the stream keeps running muted, never a beep.
 */
const INDICATOR_COPY: Record<LifecycleIndicator, IndicatorCopy> = {
	"active-source-lost": {
		lostKey: "notifications.activeSourceLost",
		lostMsg:
			"The video source you're streaming was lost. Your stream stays live, on another camera or a black picture. Check that the source is on and its cable is plugged in.",
		recoveredKey: "notifications.activeSourceDetected",
		recoveredMsg: "Video source detected again. Check the picture.",
	},
	"active-audio-lost": {
		lostKey: "notifications.activeAudioLost",
		lostMsg:
			"The audio device you're streaming was lost. Your stream continues in silence until it's reconnected.",
		recoveredKey: "notifications.activeAudioRecovered",
		recoveredMsg: "Audio device reconnected. Sound is back.",
	},
	"all-links-down": {
		lostKey: "notifications.allLinksDown",
		lostMsg:
			"All bonded links are down. Your stream can't send data until a link recovers.",
		recoveredKey: "notifications.linksRecovered",
		recoveredMsg: "Bonded links recovered.",
	},
	"engine-crashed": {
		lostKey: "notifications.engineCrashed",
		lostMsg: "The streaming engine stopped unexpectedly. Recovering\u2026",
		recoveredKey: "notifications.engineRecovered",
		recoveredMsg: "The streaming engine recovered.",
	},
};

/** Injected effectful surface (defaults wire the real broadcast path). */
export interface LifecycleIndicatorDeps {
	notify: typeof notificationBroadcast;
	removeNotification: typeof notificationRemove;
	emitEvent?: typeof emitEvent;
}

function defaultDeps(): Required<LifecycleIndicatorDeps> {
	return {
		notify: notificationBroadcast,
		removeNotification: notificationRemove,
		emitEvent,
	};
}

let indicatorDeps = defaultDeps();

/**
 * Test seam: swap the notify/remove surface (null restores production wiring).
 * Also clears all transition state so a suite starts from a clean slate.
 */
export function setLifecycleIndicatorDepsForTest(
	deps: LifecycleIndicatorDeps | null,
): void {
	indicatorDeps = { ...defaultDeps(), ...deps };
	resetLifecycleIndicatorState();
}

/** Drop all transition state (per-test isolation; also used on a fresh start). */
export function resetLifecycleIndicatorState(): void {
	indicatorStates.clear();
	lostVideoSources.clear();
	engineListedSource = undefined;
	isSourceLossTold = false;
}

/** "told": bad, but another notice tells the operator already, so this one is down. */
type IndicatorState = "ok" | "bad" | "told";

// Process-wide transition state. Absent == "ok" (never emitted). Only an EDGE
// emits, which is exactly the dedupe contract.
const indicatorStates = new Map<LifecycleIndicator, IndicatorState>();
let lostVideoSources = new Set<string>();
let engineListedSource: string | undefined;
let isSourceLossTold = false;

/**
 * Whether a notice about what the engine reports covers the loss of the chosen camera.
 * One loss has one notice, so this module's own is down for that time. When the engine
 * stops reporting the loss and the camera is still away, the next camera list raises it.
 */
export function noteSourceLossTold(isTold: boolean): void {
	isSourceLossTold = isTold;
	if (isTold && indicatorStates.get("active-source-lost") === "bad")
		evaluateIndicator("active-source-lost", true, true);
}

/**
 * Core emit-on-transition machine. `isStreaming` gates every indicator — an
 * indicator only fires while a stream is requested. When not streaming, a
 * lingering bad state is cleared SILENTLY (the stream ended, it did not recover).
 *
 * Returns the action taken (`"lost" | "recovered" | "cleared" | "none"`) purely
 * so tests can assert the edge without inspecting the notify spy.
 */
export function evaluateIndicator(
	indicator: LifecycleIndicator,
	isStreaming: boolean,
	isBad: boolean,
	deps: LifecycleIndicatorDeps = indicatorDeps,
): "lost" | "recovered" | "cleared" | "none" {
	const prev = indicatorStates.get(indicator) ?? "ok";

	if (!isStreaming) {
		// Not streaming: a bad indicator from a prior stream is cleared without a
		// recovered toast (the stream stopped — nothing "recovered").
		if (prev !== "ok") {
			indicatorStates.set(indicator, "ok");
			deps.removeNotification(indicator);
			return "cleared";
		}
		return "none";
	}

	const isTold = indicator === "active-source-lost" && isSourceLossTold;
	const badState: IndicatorState = isTold ? "told" : "bad";
	const next = isBad ? badState : "ok";
	if (next === prev) return "none"; // dedupe: only edges emit

	indicatorStates.set(indicator, next);
	const copy = INDICATOR_COPY[indicator];

	if (next === "told") {
		if (prev === "ok") return "lost";
		deps.removeNotification(indicator);
		return "none";
	}
	if (next === "bad") {
		// Persistent, non-dismissable error toast; duration 0 = never auto-expires.
		deps.notify(
			indicator,
			"error",
			copy.lostMsg,
			0,
			true,
			false,
			true,
			copy.lostKey,
		);
		return "lost";
	}

	// Device discovery proves presence, not that the camera sends pictures.
	deps.removeNotification(indicator);
	const detected = indicator === "active-source-lost";
	deps.notify(
		detected ? "active-source-detected" : `${indicator}-recovered`,
		detected ? "warning" : "success",
		copy.recoveredMsg,
		5,
		false,
		true,
		true,
		copy.recoveredKey,
	);
	return "recovered";
}

/**
 * Indicator 1 — active video source disconnected mid-stream. Bad iff the applied
 * source id is set and absent from the reported device set. An empty set is
 * unknown (startup, reconnect, engine unavailable) unless the engine itself
 * listed that source earlier in this stream without an unavailable scan since.
 * `activeSourceUnknown`: the list cannot tell whether that source is there. That is
 * neither a loss nor a return.
 */
export function reportActiveVideoSource(p: {
	isStreaming: boolean;
	activeSourceId: string | undefined;
	presentSourceIds: readonly string[];
	activeSourceUnknown?: boolean;
	engineListed?: boolean;
}): void {
	const activeSourceId = p.activeSourceId;
	if (!p.isStreaming) {
		lostVideoSources.clear();
		engineListedSource = undefined;
		evaluateIndicator("active-source-lost", false, false);
		return;
	}
	// A camera has another identity once CeraUI has met its twin.
	lostVideoSources = new Set(
		[...lostVideoSources].map((id) => currentStableId(id)),
	);
	engineListedSource &&= currentStableId(engineListedSource);
	// Switching away retracts the warning silently. An empty scan is unknown.
	if (activeSourceId === undefined || !lostVideoSources.has(activeSourceId))
		evaluateIndicator("active-source-lost", false, false);
	if (!p.engineListed) engineListedSource = undefined;
	else if (
		activeSourceId !== undefined &&
		p.presentSourceIds.includes(activeSourceId)
	)
		engineListedSource = activeSourceId;
	const lastDeviceLeft =
		activeSourceId !== undefined && engineListedSource === activeSourceId;
	if (p.presentSourceIds.length === 0 && !lastDeviceLeft) return;
	for (const id of lostVideoSources) {
		if (!p.presentSourceIds.includes(id)) continue;
		lostVideoSources.delete(id);
		if (id === activeSourceId)
			evaluateIndicator("active-source-lost", true, false);
		indicatorDeps.emitEvent("capture_source_detected", {});
	}
	if (
		activeSourceId !== undefined &&
		!p.activeSourceUnknown &&
		!p.presentSourceIds.includes(activeSourceId)
	) {
		evaluateIndicator("active-source-lost", true, true);
		if (lostVideoSources.has(activeSourceId)) return;
		lostVideoSources.add(activeSourceId);
		indicatorDeps.emitEvent("capture_source_lost", {});
	}
}

/**
 * Indicator 2 — active audio device vanished mid-stream. The caller (audio.ts)
 * owns the pseudo/auto-source knowledge and passes the resolved `isDeviceLost`
 * verdict; this keeps the module free of the audio device-map vocabulary.
 */
export function reportActiveAudioSource(p: {
	isStreaming: boolean;
	isDeviceLost: boolean;
}): void {
	const edge = evaluateIndicator(
		"active-audio-lost",
		p.isStreaming,
		p.isDeviceLost,
	);
	if (edge === "lost") indicatorDeps.emitEvent("audio_source_lost", {});
	else if (edge === "recovered")
		indicatorDeps.emitEvent("audio_source_recovered", {});
}

/**
 * Indicator 3 — all bonded links down mid-stream. Bad iff at least one link is
 * configured (`linkCount > 0`) and none of them are active. A partial drop
 * (`0 < activeLinks < linkCount`) is the health module's "degraded" reason, NOT
 * this distinct all-down banner.
 */
export function reportAllLinksDown(p: {
	isStreaming: boolean;
	linkCount: number;
	activeLinks: number | null;
}): void {
	// Neither silence nor an empty roster proves recovery. Only an active
	// link can clear an outage while the session is running.
	if (p.activeLinks === null || p.linkCount === 0) {
		if (!p.isStreaming) evaluateIndicator("all-links-down", false, false);
		return;
	}
	const bad = p.activeLinks === 0;
	const action = evaluateIndicator("all-links-down", p.isStreaming, bad);
	if (action === "lost") {
		emitEvent("bond_all_links_down", { linkCount: p.linkCount });
	} else if (action === "recovered") {
		emitEvent("bond_links_recovered", { linkCount: p.linkCount });
	}
}

/**
 * Indicator 4 — streaming engine crashed / recovered. Bad iff the engine control
 * socket is unreachable while streaming. Driven both by the engine-reconnect loop
 * (boot / periodic recheck transitions) and by the passthrough bridge's live
 * socket close/reconnect (the real-time mid-stream detector).
 */
export function reportEngineState(p: {
	isStreaming: boolean;
	reachable: boolean;
}): void {
	const edge = evaluateIndicator("engine-crashed", p.isStreaming, !p.reachable);
	if (edge === "lost") {
		try {
			emitEvent("engine_lost", { streaming: p.isStreaming });
		} catch {
			// Event history must not alter stream control.
		}
	}
	if (edge === "recovered") reportEngineRecovery(p.isStreaming);
}

export function reportEngineRecovery(streaming: boolean): void {
	try {
		emitEvent("engine_recovered", { streaming });
	} catch {
		// Event history must not alter stream control.
	}
}
