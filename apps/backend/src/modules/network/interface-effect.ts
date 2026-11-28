import { wifiNetdevIncarnation } from "../wifi/wifi-interface-creation.ts";
import {
	netdevChanged,
	netdevLifetime,
	netdevWitness,
	readNetdevWitness,
} from "./netdev-lifetime.ts";

export class InterfaceReplacedError extends Error {
	override readonly name = "InterfaceReplacedError";
	constructor(options?: ErrorOptions) {
		super(
			"Network interface or its authority changed before publication",
			options,
		);
	}
}

/** Keep invalidation distinguishable even when undo itself fails. */
export function effectFailure(
	errors: readonly unknown[],
	message: string,
): unknown {
	if (errors.length === 1) return errors[0];
	const cause = new AggregateError(errors, message);
	return errors.some((error) => error instanceof InterfaceReplacedError)
		? new InterfaceReplacedError({ cause })
		: cause;
}

export type InterfaceCheck = () => boolean;

/** Capture with the observed data, not after an await that uses it. */
export function captureInterface(
	ifname: string,
	authorized: InterfaceCheck = () => true,
): InterfaceCheck {
	const incarnation = wifiNetdevIncarnation(ifname);
	const [present, index, phy]: [boolean, string | null, string | null] =
		JSON.parse(incarnation);
	const epoch = netdevLifetime(ifname);
	const recorded = netdevWitness(ifname);
	const issued = readNetdevWitness(ifname);
	return () => {
		const live = readNetdevWitness(ifname);
		const next = wifiNetdevIncarnation(ifname);
		const [nextPresent, nextIndex, nextPhy]: [
			boolean,
			string | null,
			string | null,
		] = JSON.parse(next);
		return (
			authorized() &&
			present === nextPresent &&
			epoch === netdevLifetime(ifname) &&
			!netdevChanged(recorded, issued) &&
			!netdevChanged(recorded, live) &&
			!netdevChanged(issued, live) &&
			(next === incarnation ||
				(issued.node !== undefined &&
					issued.node === live.node &&
					(index === null || nextIndex === null || index === nextIndex) &&
					(phy === null || nextPhy === null || phy === nextPhy)))
		);
	};
}

/**
 * Check in the same synchronous turn as dispatch, after all preparation awaits.
 * This cannot make a name-based command atomic with device removal. The owner
 * reconciles a replacement through a single pending reread, not one per effect.
 * Stable devices retain main's dispatch and readiness order. Detected replacement
 * is the exception: main's wired flap performed 1 read, 1 apply and 1 stale
 * ready without a reread; we withhold stale ready and reconcile the new device.
 */
export function interfaceEffect<T>(
	current: InterfaceCheck | undefined,
	dispatch: () => T,
): T {
	if (current?.() === false) throw new InterfaceReplacedError();
	return dispatch();
}

/** Use an existing owner timer where possible. One pending wake represents a burst. */
export function coalesceInterfaceReread(
	read: () => void | Promise<void>,
	delayMs: number,
): () => void {
	let pending: ReturnType<typeof setTimeout> | undefined;
	return () => {
		if (pending) return;
		pending = setTimeout(() => {
			pending = undefined;
			void read();
		}, delayMs).unref();
	};
}
