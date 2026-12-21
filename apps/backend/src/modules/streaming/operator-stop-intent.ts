let epoch = 0;
const owners = new Set<symbol>();
const observers = new Set<(pending: boolean) => void>();
const waiting = new Set<() => void>();

export function automaticStartPending(): boolean {
	return owners.size !== 0;
}

export function onAutomaticStartPendingChange(
	listener: (pending: boolean) => void,
): () => void {
	observers.add(listener);
	return () => observers.delete(listener);
}

function publish(pending: boolean): void {
	for (const listener of observers) {
		if (automaticStartPending() !== pending) break;
		try {
			listener(pending);
		} catch {
			// A failed status broadcast cannot veto admission or Stop.
		}
	}
}

/** A wait owns only its own slot, never another wait in the same epoch. */
export function beginAutomaticStartWait(
	current = captureOperatorStopIntent(),
	signal?: AbortSignal,
): () => void {
	if (!current() || signal?.aborted) return () => undefined;
	const owner = Symbol();
	const release = () => {
		signal?.removeEventListener("abort", release);
		if (owners.delete(owner) && !automaticStartPending()) publish(false);
	};
	signal?.addEventListener("abort", release, { once: true });
	owners.add(owner);
	if (owners.size === 1) publish(true);
	return release;
}

export function onOperatorStop(
	wake: () => void,
	signal?: AbortSignal,
): () => void {
	let active = true;
	const remove = () => {
		if (!active) return;
		active = false;
		waiting.delete(resume);
		signal?.removeEventListener("abort", resume);
	};
	const resume = () => {
		if (!active) return;
		remove();
		wake();
	};
	waiting.add(resume);
	signal?.addEventListener("abort", resume, { once: true });
	return remove;
}

export async function untilOperatorStop<T>(
	work: Promise<T>,
	current: () => boolean,
	signal?: AbortSignal,
): Promise<T | undefined> {
	const cut = Promise.withResolvers<undefined>();
	const wake = () => cut.resolve(undefined);
	const remove = onOperatorStop(wake, signal);
	try {
		if (!current() || signal?.aborted) wake();
		return await Promise.race([cut.promise, work]);
	} finally {
		remove();
	}
}

export function noteOperatorStopIntent(): void {
	epoch++;
	const pending = automaticStartPending();
	owners.clear();
	const wake = [...waiting];
	waiting.clear();
	for (const resume of wake) resume();
	if (pending) publish(false);
}

export function captureOperatorStopIntent(): () => boolean {
	const captured = epoch;
	return () => epoch === captured;
}
