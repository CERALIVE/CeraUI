// @vitest-environment jsdom
import type {
	SetWifiAdapterModeOutput,
	WifiAdapterMode,
	WifiAdapterModeResult,
} from "@ceraui/rpc/schemas";
import { describe, expect, it, vi } from "vitest";
import { wifiModeOperation } from "$main/network/wifi-mode-operation";
import {
	asyncOpCore as core,
	wifiAdmissionFor,
} from "./async-operation.svelte";
import { WifiModeAttempt } from "./wifi-mode-attempt";

// Give each replay a fresh, clock-controlled production registry. No DOM or
// transport in this loop; the mounted consent suite covers those boundaries.
let store: ReturnType<typeof core.createRegistry>;
vi.mock("./async-operation.svelte", async (original) => {
	const mod = await original<typeof import("./async-operation.svelte")>();
	const ops = mod.asyncOpCore;
	return {
		...mod,
		getOperationPhase: (key: string) => ops.getPhase(store, key),
		getOperationReason: (key: string) => ops.getReason(store, key),
		getOperationTarget: (key: string) => ops.getTarget(store, key),
		beginOperation: (key: string, target: unknown, ttl?: number) =>
			ops.begin(store, key, target, 0, ttl),
		failOperation: (key: string, error: string) =>
			ops.fail(store, key, error, 0),
		clearOperation: (key: string) => ops.clear(store, key),
		revealOperationFailure: () => {}, // All messages arrive at t=0.
	};
});

const radio = "wifi-mode:0:A";
const local = wifiAdmissionFor(radio);
type Mode = "station" | "hybrid";
const activation = { success: false, error: "activation-failed" } as const;
const cleanup = { ...activation, reason: "cleanup-pending" };
const teardown = { success: false, error: "deactivation-failed" } as const;
const changed = { success: false, error: "radio-changed" } as const;
const busy = { success: false, error: "DEVICE_BUSY" } as const;
type Event =
	| { name: string; frame: WifiAdapterModeResult }
	| { name: string; reply: SetWifiAdapterModeOutput }
	| { name: "timeout" | "noEcho" | "hide" | "restore" | "dismiss" };

function alphabet(mode: Mode): Event[] {
	const peer = mode === "station" ? "hybrid" : "hotspot";
	return [
		{ name: "echo", frame: { device: 0, mode, pending: true } },
		{ name: "peerStart", frame: { device: 0, mode: peer, pending: true } },
		{ name: "success", frame: { device: 0, mode, success: true } },
		{ name: "peerSuccess", frame: { device: 0, mode: peer, success: true } },
		// A failure has no mode on the wire. Both starts can precede each failure.
		{ name: "activation", frame: { device: 0, ...activation } },
		{ name: "cleanup", frame: { device: 0, ...cleanup } },
		{ name: "teardown", frame: { device: 0, ...teardown } },
		{ name: "changed", frame: { device: 0, ...changed } },
		{
			name: "ok",
			reply:
				mode === "station"
					? { success: true }
					: { success: true, accepted: true },
		},
		{ name: "refused", reply: busy },
		{ name: "failed", reply: mode === "station" ? teardown : activation },
		{ name: "cleanupReply", reply: cleanup },
		{ name: "changedReply", reply: changed },
		{ name: "timeout" },
		{ name: "noEcho" },
		{ name: "hide" },
		{ name: "restore" },
		{ name: "dismiss" },
	];
}

// Independent oracle: partition the wire transcript into turns, then look
// backwards from the reply. No access to the attempt's ownership fields.
type Turn = { mode?: WifiAdapterMode; end?: WifiAdapterModeResult };
function checkReply(
	mode: Mode,
	turns: Turn[],
	reply: SetWifiAdapterModeOutput,
) {
	const last = turns.at(-1);
	const explicit = turns.find((turn) => turn.mode === mode);
	const match =
		explicit ??
		turns.find(
			({ mode: source, end }) =>
				!source &&
				end?.error &&
				(reply.accepted
					? end.error === "activation-failed"
					: end.error === reply.error && end.reason === reply.reason),
		);
	const published =
		match?.end?.error === reply.error && match?.end?.reason === reply.reason;
	const privateReply = reply === busy || (reply === changed && !published);
	if (privateReply !== (core.getPhase(store, local) === "failed"))
		return "V/publication";
	if (privateReply) return;
	const phase = core.getPhase(store, radio);
	if (
		last &&
		((match && last !== match) || (!last.end && last.mode !== mode))
	) {
		const expected = !last.end
			? "pending"
			: last.end.error
				? "failed"
				: "confirmed";
		if (phase !== expected || core.getReason(store, radio) !== last.end?.error)
			return "II/newer";
	} else if (reply.accepted) {
		if (!match?.end && phase !== "pending") return "IV/origin";
		if (match?.end && phase !== (match.end.error ? "failed" : "confirmed"))
			return "III/accepted";
	} else if (
		phase === "pending" ||
		core.getReason(store, radio) !== reply.error
	)
		return "III/settlement";
}

function replay(mode: Mode, path: Event[]) {
	store = core.createRegistry();
	const call = new WifiModeAttempt("0", radio, mode, "hotspot");
	core.begin(store, local, call, 0, 90_000);
	const turns: Turn[] = [];
	let hidden = false;
	let settled = false;
	let refusal: string | undefined;
	let awaitingPublication = false;
	let recovered = false;
	for (const event of path) {
		if ("frame" in event) {
			const frame = event.frame;
			const current = turns.at(-1);
			const target =
				core.getTarget(store, local) === call
					? call.observe(frame)
					: frame.mode;
			if (frame.pending) {
				awaitingPublication = false;
				recovered = false;
				turns.push({ mode: frame.mode });
				core.begin(store, radio, target, 0, 90_000);
			} else {
				// A synchronous RPC may already have retired the echo. As in
				// subscriptions, a sequenced terminal then rearms the radio key.
				if (!core.isPending(store, radio)) {
					turns.push({ mode: frame.mode, end: frame });
					core.begin(store, radio, frame.mode, 0);
				} else {
					const held = core.getTarget(store, radio);
					const targetMode = held instanceof WifiModeAttempt ? held.mode : held;
					if (frame.mode && targetMode && frame.mode !== targetMode) continue;
					if (current) current.end = frame;
				}
				if (frame.error) {
					if (awaitingPublication && frame.error === refusal)
						refusal = undefined;
					core.fail(store, radio, frame.error, 0);
					recovered = false;
				} else {
					core.confirm(store, radio, 0);
					recovered = settled;
				}
				awaitingPublication = false;
			}
		} else if ("reply" in event) {
			settled = true;
			const verdict = call.classify(event.reply);
			if (!verdict.ok) {
				refusal = event.reply.error;
				const start = turns.find((turn) => turn.mode === mode);
				awaitingPublication =
					event.reply === changed &&
					!!start &&
					!start.end &&
					start === turns.at(-1);
				core.fail(store, local, refusal ?? "failed", 0);
			} else if ("clear" in verdict && verdict.clear) core.clear(store, local);
			else core.confirm(store, local, 0);
			const violation = checkReply(mode, turns, event.reply);
			if (violation) return violation;
		} else if (event.name === "timeout") {
			settled = true;
			core.timeout(store, local, 0);
		} else if (event.name === "hide") hidden = true;
		else if (event.name === "restore") hidden = false;
		// Dismissal and a missing echo deliver no message to the operation.
	}
	if (
		Boolean(call.settledBy) !== settled ||
		core.isPending(store, local) === settled
	)
		return "I/owner";
	const view = wifiModeOperation("0", "A");
	if (hidden && wifiModeOperation("0").phase !== "idle") return "IV/key";
	if (refusal && view.failureReason !== refusal) return "V/private";
	if (!refusal && core.getPhase(store, local) === "failed")
		return "V/late-publication";
	if (!refusal && recovered && view.failureReason) return "V/recovery";
	if ((view.phase === "pending") !== (!settled || core.isPending(store, radio)))
		return "III/lock";
	core.sweep(store, 90_001);
	if (wifiModeOperation("0", "A").phase === "pending") return "III/deadline";
}

for (const mode of ["station", "hybrid"] as const) {
	const events = alphabet(mode);
	describe(`${mode} ownership`, () => {
		// One correlated resolution per dispatch. Every peer and UI event may
		// repeat. Each nonempty prefix is itself checked, not just depth five.
		for (const first of events)
			it(first.name, () => {
				let checked = 0;
				let failed = 0;
				const samples = new Map<string, string>();
				const path: Event[] = [];
				function visit(event: Event, resolved: boolean, prior?: string) {
					const resolves = "reply" in event || event.name === "timeout";
					if (resolved && resolves) return;
					path.push(event);
					checked++;
					const violation = replay(mode, path) ?? prior;
					if (violation) {
						failed++;
						const sample = path.map((step) => step.name).join(" ");
						if (sample.length < (samples.get(violation)?.length ?? Infinity))
							samples.set(violation, sample);
					}
					if (path.length < 5)
						for (const next of events)
							visit(next, resolved || resolves, violation);
					path.pop();
				}
				visit(first, false);
				const resolves = "reply" in first || first.name === "timeout";
				// For each remaining position choose any repeatable observation,
				// or put the sole settlement at one of those positions.
				const observations = events.filter(
					(e) => !("reply" in e) && e.name !== "timeout",
				).length;
				const resolutions = resolves ? 0 : events.length - observations;
				let expected = 1;
				for (let n = 1; n <= 4; n++)
					expected +=
						observations ** n + n * resolutions * observations ** (n - 1);
				expect(checked).toBe(expected);
				if (failed)
					console.info(
						"REPLAY",
						mode,
						first.name,
						checked,
						failed,
						JSON.stringify([...samples]),
					);
				expect(failed, JSON.stringify([...samples])).toBe(0);
			});
	});
}
