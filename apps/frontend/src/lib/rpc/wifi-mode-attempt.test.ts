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
type Mode = WifiAdapterMode;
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
	const other = mode === "station" ? "hotspot" : "station";
	const distinct = mode === "hybrid" ? "hotspot" : "hybrid";
	return [
		{ name: "echo", frame: { device: 0, mode, pending: true } },
		{ name: "peerStart", frame: { device: 0, mode: distinct, pending: true } },
		{ name: "success", frame: { device: 0, mode, success: true } },
		{
			name: "peerSuccess",
			frame: { device: 0, mode: distinct, success: true },
		},
		{ name: "otherStart", frame: { device: 0, mode: other, pending: true } },
		{ name: "otherSuccess", frame: { device: 0, mode: other, success: true } },
		{ name: "publishedBusy", frame: { device: 0, ...busy } },
		// A failure has no mode on the wire. Any start can precede it.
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

// The specification consumes inputs only. Never consult the call, its verdict,
// the registry or the projected target to decide what a terminal closes.
type Turn = { mode?: Mode; end?: WifiAdapterModeResult };
function expected(mode: Mode, path: Event[]) {
	const turns: Turn[] = [];
	let resolution: "reply" | "timeout" | undefined;
	let refusal: string | undefined;
	let canPublish = false;
	let hidden = false;
	for (const event of path) {
		const last = turns.at(-1);
		const open = last && !last.end;
		if ("frame" in event) {
			const frame = event.frame;
			if (frame.pending) turns.push({ mode: frame.mode });
			else if (!open) turns.push({ mode: frame.mode, end: frame });
			else if (!frame.mode || frame.mode === last.mode) last.end = frame;
			else continue;
			if (canPublish && frame.error === refusal) refusal = undefined;
			canPublish = false;
		} else if ("reply" in event) {
			resolution = "reply";
			const reply = event.reply;
			const start = turns.find((t) => t.mode === mode);
			const candidate =
				start ??
				turns.find(
					(t) =>
						!t.mode &&
						t.end?.error &&
						(reply.accepted
							? t.end.error === "activation-failed" ||
								t.end.error === "not-confirmed"
							: t.end.error === reply.error && t.end.reason === reply.reason),
				);
			if (reply.error === "radio-changed" || reply.error === "DEVICE_BUSY") {
				const witness = reply.error === "radio-changed" ? candidate : start;
				if (
					witness?.end?.error !== reply.error ||
					witness.end.reason !== reply.reason
				) {
					refusal = reply.error;
					canPublish = open
						? start === last
						: !start && reply.error === "radio-changed";
					continue;
				}
			}
			if ((candidate && candidate !== last) || (open && last.mode !== mode))
				continue;
			if (!reply.success) turns.push({ mode, end: { device: 0, ...reply } });
			else if (!reply.accepted) turns.length = 0;
			else if (!candidate?.end) turns.push({ mode });
		} else if (event.name === "timeout") resolution = "timeout";
		else if (event.name === "hide") hidden = true;
		else if (event.name === "restore") hidden = false;
	}
	const last = turns.at(-1);
	const observation = !last
		? "idle"
		: !last.end
			? "pending"
			: last.end.error
				? "failed"
				: "confirmed";
	const privatePhase = refusal
		? "failed"
		: resolution === "timeout"
			? "timed_out"
			: undefined;
	const locked = !resolution || observation === "pending";
	return {
		resolution,
		hidden,
		observation,
		privatePhase,
		locked,
		phase: locked ? "pending" : (privatePhase ?? observation),
		target: resolution ? last?.mode : mode,
		reason: privatePhase ? refusal : last?.end?.error,
	};
}

function replay(mode: Mode, path: Event[]) {
	const want = expected(mode, path);
	store = core.createRegistry();
	const call = new WifiModeAttempt(
		"0",
		radio,
		mode,
		mode === "hotspot" ? "station" : "hotspot",
	);
	core.begin(store, local, call, 0, 90_000);
	for (const event of path) {
		if ("frame" in event) {
			const frame = event.frame;
			const target =
				core.getTarget(store, local) === call
					? call.observe(frame)
					: frame.mode;
			if (frame.pending) core.begin(store, radio, target, 0, 90_000);
			else {
				if (!core.isPending(store, radio))
					core.begin(store, radio, frame.mode, 0);
				const held = core.getTarget(store, radio);
				const targetMode = held instanceof WifiModeAttempt ? held.mode : held;
				if (frame.error) core.fail(store, radio, frame.error, 0);
				else if (!frame.mode || !targetMode || frame.mode === targetMode)
					core.confirm(store, radio, 0);
			}
		} else if ("reply" in event) {
			const verdict = call.classify(event.reply);
			if (!verdict.ok)
				core.fail(
					store,
					local,
					"reason" in verdict ? (verdict.reason ?? "failed") : "failed",
					0,
				);
			else if ("clear" in verdict && verdict.clear) core.clear(store, local);
			else core.confirm(store, local, 0);
		} else if (event.name === "timeout") core.timeout(store, local, 0);
	}
	const view = wifiModeOperation("0", "A");
	if (
		call.settledBy !== want.resolution ||
		core.isPending(store, local) !== !want.resolution
	)
		return "I/owner";
	if (view.target !== want.target) return "IV/target";
	if (want.hidden && wifiModeOperation("0").phase !== "idle") return "IV/key";
	if (view.failurePhase !== want.privatePhase) return "V/publication";
	if (view.failureReason !== want.reason) return "II/reason";
	if (
		view.phase !== want.phase ||
		core.getPhase(store, radio) !== want.observation
	)
		return "III/lock";
	core.sweep(store, 90_001);
	if (
		wifiModeOperation("0", "A").phase !== (want.locked ? "timed_out" : "idle")
	)
		return "III/deadline";
}
for (const mode of ["station", "hybrid", "hotspot"] as const) {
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
