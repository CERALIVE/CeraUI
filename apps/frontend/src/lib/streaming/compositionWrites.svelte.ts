import { m, resolveMessageKey } from "@ceraui/i18n/svelte";
import type {
	CompositionRect,
	StreamingSetConfigInput,
	StreamingSetConfigOutput,
} from "@ceraui/rpc/schemas";
import { toast } from "svelte-sonner";

import { rpc } from "$lib/rpc/client";
import { NotSentError } from "$lib/rpc/rpc-error";
import { CallTimeoutError } from "$lib/rpc/rpc-timeouts";
import {
	getCompositionRevision,
	getLinkEpoch,
} from "$lib/rpc/session-epoch.svelte";
import {
	type ConfigChangeReport,
	configChangeReport,
} from "$lib/streaming/configChangeCopy";

/**
 * One ordered lane for this tab: every composition write (the layout card's
 * enable, presets, second input and opacity; the layout designer's placements)
 * and every Start it sends.
 *
 * Writes go out one at a time, in the order they were made, each after every
 * earlier entry's answer. A placement still waiting when a newer composition
 * write arrives is dropped unsent (its promise resolves `undefined`): sending it
 * later would undo the operator's newer choice. A Start waits for earlier writes.
 * Only canceling an automatic wait must go out immediately: deferring that
 * unscoped Stop could end a successor. It still applies the idle barrier.
 * Ordinary Stop waits for the in-flight write and saves the edits already waiting
 * without applying them live. At the RPC timeout Stop goes first, and
 * each queued save gets one attempt without holding up Stop.
 * Older queued transitions are canceled and newer ones queue behind Stop.
 *
 * For other writes, whether they change the running stream (`apply_now`) is
 * decided when they are SENT, from the session at that moment: a write
 * made idle but sent after a Start must reach the running stream, or the
 * device would only save it for the next Start while the engine keeps the
 * older one. A session that ends or starts by itself (an engine failure, a
 * dropped socket, another tab) reaches the lane through the device's status.
 */
type CompositionInput = Omit<
	StreamingSetConfigInput,
	"apply_now" | "composition_write"
>;
type EditBasis = {
	readonly link: number;
	readonly expected: string | undefined;
	readonly after: string | undefined;
};
type SessionTransition = "live" | "idle" | "stop-resend" | "cancel-wait";
type Write = {
	kind: "write";
	input: CompositionInput;
	readonly basis: EditBasis;
	readonly id: string | undefined;
	readonly saveOnly: boolean;
	readonly afterStopTimeoutLink?: number;
	streaming: () => boolean;
	resolve: (result: StreamingSetConfigOutput | undefined) => void;
	reject: (error: unknown) => void;
};
type Transition = {
	kind: "transition";
	readonly to: SessionTransition;
	launch: () => void;
	cancel: () => void;
};
type Entry = Write | Transition;

let waiting = $state.raw<Entry[]>([]);
let writing = $state.raw<Write | undefined>(undefined);
let transitions = 0;
// Cancel-wait can overtake a save, but a later Start must not inherit that
// priority. Keep its place until all transitions holding the edits settle.
let waitStopBarrier = false;
let transitionEpoch = 0;
let operatorStopEpoch = 0;
let lastDispatched: { readonly link: number; readonly id: string } | undefined;
// Set by a Start this lane had answered, until the device's status says it is
// streaming: that status can land after the answer, and a write in between
// still belongs to the running stream. `apply_now` to an idle device only saves.
let startedAhead = false;

const isPlacement = (entry: Entry | undefined): entry is Write =>
	entry?.kind === "write" && entry.input.composition_rect !== undefined;

/** The newest placement not yet answered, for the designer to show meanwhile. */
export function pendingPlacement(): CompositionRect | undefined {
	const newest =
		waiting.findLast(isPlacement) ??
		(isPlacement(writing) ? writing : undefined);
	return newest?.input.composition_rect;
}

/** An edit may not report an outcome after an operator Stop from this tab. */
export function captureStreamingEdit(): () => boolean {
	const epoch = operatorStopEpoch;
	return () => epoch === operatorStopEpoch;
}

/** A draft must not adopt a newer device revision when it is finally sent. */
export function captureCompositionEdit(): EditBasis {
	const link = getLinkEpoch();
	const ahead = waiting.findLast(
		(entry) =>
			entry.kind === "write" && entry.input.composition_rect === undefined,
	);
	return {
		link,
		expected: getCompositionRevision(),
		after:
			ahead?.kind === "write" && ahead.basis.link === link
				? ahead.id
				: lastDispatched?.link === link
					? lastDispatched.id
					: undefined,
	};
}

/**
 * Send one composition write in order. `streaming` reads whether the device
 * reports a live stream (`getIsStreaming`), and is read when the write is sent.
 */
export function sendCompositionWrite(
	input: CompositionInput,
	streaming: () => boolean,
	basis = captureCompositionEdit(),
): Promise<StreamingSetConfigOutput | undefined> {
	const id =
		basis.expected === undefined
			? undefined
			: crypto.getRandomValues(new Uint32Array(4)).join("-");
	for (const entry of waiting) if (isPlacement(entry)) entry.resolve(undefined);
	return new Promise((resolve, reject) => {
		waiting = [
			...waiting.filter((entry) => !isPlacement(entry)),
			{
				kind: "write",
				input,
				basis,
				id,
				saveOnly: false,
				streaming,
				resolve,
				reject,
			},
		];
		pump();
	});
}

/** Keep session transitions ordered with the composition writes in this tab. */
export function sendSessionTransition<T>(
	to: SessionTransition,
	run: () => Promise<T>,
): Promise<T>;
/** Returning undefined from dispatch cancels the intent without a device transition. */
export function sendSessionTransition<T>(
	to: SessionTransition,
	run: () => Promise<T> | undefined,
): Promise<T | undefined>;
export function sendSessionTransition<T>(
	to: SessionTransition,
	run: () => Promise<T> | undefined,
): Promise<T | undefined> {
	const held =
		to !== "cancel-wait" &&
		writing !== undefined &&
		writing.afterStopTimeoutLink === undefined;
	if (to === "idle" || to === "cancel-wait") {
		const answer = held ? undefined : run();
		if (!held && answer === undefined) return Promise.resolve(undefined);
		operatorStopEpoch += 1;
		startedAhead = false;
		waiting = waiting.flatMap((entry) => {
			if (entry.kind === "write") return [{ ...entry, saveOnly: true }];
			entry.cancel();
			return [];
		});
		if (answer !== undefined) return observeTransition(to, answer);
	}
	// A save can still be queued after the in-flight placement has answered.
	const behindSave = to === "live" && waitStopBarrier && waiting.length > 0;
	if ((writing === undefined && !behindSave) || (!held && to !== "live"))
		return launchTransition(to, run);
	return new Promise<T | undefined>((resolve, reject) => {
		waiting = [
			...waiting,
			{
				kind: "transition",
				to,
				launch: () => {
					launchTransition(to, run).then(resolve, reject);
				},
				cancel: () => resolve(undefined),
			},
		];
	});
}

function launchTransition<T>(
	to: SessionTransition,
	run: () => Promise<T> | undefined,
): Promise<T | undefined> {
	const answer = run();
	if (answer === undefined) return Promise.resolve(undefined);
	return observeTransition(to, answer);
}

function observeTransition<T>(
	to: SessionTransition,
	answer: Promise<T>,
): Promise<T> {
	const epoch = ++transitionEpoch;
	transitions += 1;
	if (to === "cancel-wait") waitStopBarrier = true;
	answer.then(
		(result) => {
			if (epoch === transitionEpoch)
				startedAhead =
					to === "live" &&
					(result as { success?: boolean } | undefined)?.success !== false;
			transitionDone();
		},
		(error) => {
			if (epoch === transitionEpoch && !(error instanceof NotSentError))
				startedAhead = to === "live";
			transitionDone();
		},
	);
	return answer;
}

function transitionDone(): void {
	transitions -= 1;
	if (transitions === 0) waitStopBarrier = false;
	pump();
}

// Sends whatever may go now: nothing while a write is in flight; a write only
// when no Start or Stop is in flight either; a Start or a Stop past writes that
// are themselves waiting for one.
function pump(): void {
	while (writing === undefined && waiting.length > 0) {
		const head = waiting[0] as Entry;
		const next =
			head.kind === "write" &&
			head.afterStopTimeoutLink === undefined &&
			transitions > 0
				? waiting.find(
						(entry) =>
							entry.kind === "transition" &&
							(entry.to !== "live" || !waitStopBarrier),
					)
				: head;
		if (next === undefined) return;
		waiting = waiting.filter((entry) => entry !== next);
		if (next.kind === "transition") next.launch();
		else void write(next);
	}
}

function releaseStopAtTimeout(link: number): void {
	const stop = waiting.find(
		(entry): entry is Transition =>
			entry.kind === "transition" && entry.to === "idle",
	);
	if (stop === undefined) return;
	waiting = waiting.flatMap((entry) => {
		if (entry === stop) return [];
		return [
			entry.kind === "write" && entry.saveOnly
				? { ...entry, afterStopTimeoutLink: link }
				: entry,
		];
	});
	stop.launch();
}

async function write(entry: Write): Promise<void> {
	writing = entry;
	const link = getLinkEpoch();
	const afterStopTimeoutLink = entry.afterStopTimeoutLink;
	const current = captureStreamingEdit();
	try {
		if (
			entry.basis.link !== link ||
			(afterStopTimeoutLink !== undefined && afterStopTimeoutLink !== link)
		)
			throw new NotSentError();
		const streaming = entry.streaming();
		if (streaming) startedAhead = false;
		const input =
			!entry.saveOnly && (streaming || startedAhead)
				? { ...entry.input, apply_now: true }
				: entry.input;
		const { expected, after } = entry.basis;
		const next = entry.id;
		if (next !== undefined) lastDispatched = { link, id: next };
		const result = await rpc.streaming.setConfig({
			...input,
			...(expected !== undefined && next !== undefined
				? { composition_write: { expected, after, next } }
				: {}),
		});
		if (
			result.error === "composition_stale" ||
			(afterStopTimeoutLink !== undefined && !result.success)
		) {
			// The preview may already be closed when this save answers.
			toast.error(m["live.composition.layout"](), {
				description: m["settings.modemCapabilities.saveFailed"](),
			});
			entry.resolve(undefined);
		} else entry.resolve(current() ? result : undefined);
	} catch (error) {
		if (afterStopTimeoutLink !== undefined) {
			toast.error(m["live.composition.layout"](), {
				description:
					error instanceof NotSentError
						? m["settings.modemCapabilities.saveFailed"]()
						: m["settings.updates.save.unconfirmedBody"](),
			});
			entry.resolve(undefined);
		} else {
			if (error instanceof CallTimeoutError) releaseStopAtTimeout(link);
			if (current()) entry.reject(error);
			else entry.resolve(undefined);
		}
	} finally {
		writing = undefined;
		pump();
	}
}

const REFUSAL_TOKENS = new Set([
	"composition_off",
	"composition_unsupported",
	"composition_geometry_unsupported",
	"composition_rect_invalid",
	"composition_running_unknown",
	"picture_shape_needs_one_camera",
]);

/** The keyed copy for a composition write the device or the engine did not apply. */
export function compositionRefusal(
	result: StreamingSetConfigOutput,
): Readonly<Pick<ConfigChangeReport, "message" | "reasonKey">> | undefined {
	const change = result.configChange;
	if (change !== undefined && change.result !== "applied")
		return configChangeReport(change, m);
	if (result.success) return undefined;
	// Another camera has the number the second one had.
	if (result.error === "source_taken_over")
		return { message: m["live.startFailed.source_taken_over"]() };
	return {
		message:
			result.error !== undefined && REFUSAL_TOKENS.has(result.error)
				? resolveMessageKey(`live.layout.error.${result.error}`)
				: m["notifications.saveFailed"](),
	};
}
