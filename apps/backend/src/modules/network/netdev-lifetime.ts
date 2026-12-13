import { readFileSync, readlinkSync, statSync } from "node:fs";
import { basename } from "node:path";
import { logger } from "../../helpers/logger.ts";
import { run } from "../../helpers/run.ts";
import { advanceNetifTopologyGeneration } from "./netif-topology-generation.ts";
import { SAFE_IFNAME_RE } from "./safe-ifname.ts";

// An operating-system refusal is unknown evidence about the netdev; any other
// exception is a fault in this process and must not be reported as evidence.
function readSysfs<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch (error) {
		if (error instanceof Error && "code" in error) return undefined;
		throw error;
	}
}

export const netdevPresence = {
	/** `false` only when sysfs reports the name absent; `undefined` when unreadable. */
	inSysfs(name: string): boolean | undefined {
		return readSysfs(
			() =>
				statSync(`/sys/class/net/${name}`, { throwIfNoEntry: false }) !==
				undefined,
		);
	},
	ifindex(name: string): number | undefined {
		const text = readSysfs(() =>
			readFileSync(`/sys/class/net/${name}/ifindex`, "utf8").trim(),
		);
		const index = Number(text);
		return text !== undefined &&
			/^\d+$/.test(text) &&
			Number.isSafeInteger(index) &&
			index > 0
			? index
			: undefined;
	},
	/** Positive kernel class evidence, not an interface name or a cached scan. */
	physicalKind(
		name: string,
		netRoot = "/sys/class/net",
	): "ethernet" | "cellular" | undefined {
		if (!SAFE_IFNAME_RE.test(name) || name === "." || name === "..")
			return undefined;
		const path = `${netRoot}/${name}`;
		const link = (suffix: string) =>
			readSysfs(() => basename(readlinkSync(`${path}/${suffix}`)));
		// A dedicated driver identifies this USB function, not its siblings.
		switch (link("device/driver")) {
			case "qmi_wwan":
			case "cdc_mbim":
				return "cellular";
			case "r8152":
			case "asix":
			case "ax88179_178a":
				return "ethernet";
		}
		if (link("phydev/subsystem") === "mdio_bus") return "ethernet";
		if (
			link("device/subsystem") === "pci" &&
			readSysfs(() => readFileSync(`${path}/device/class`, "utf8").trim()) ===
				"0x020000"
		)
			return "ethernet";
		return undefined;
	},
};

export type NetdevWitness = {
	readonly ifindex: number | undefined;
	readonly node?: string | undefined;
	readonly mac?: string | undefined;
	/**
	 * Sysfs listed the name (`true`) or confirmed it absent (`false`). A recorded
	 * witness keeps the last confirmed answer across unreadable reads.
	 */
	readonly present?: boolean | undefined;
};

function readNode(name: string): string | undefined {
	return readSysfs(() => {
		const stat = statSync(`/sys/class/net/${name}`, {
			bigint: true,
			throwIfNoEntry: false,
		});
		return stat && `${stat.dev}:${stat.ino}`;
	});
}

export function readNetdevWitness(name: string): NetdevWitness {
	const present = netdevPresence.inSysfs(name);
	const node = readNode(name);
	const ifindex = netdevPresence.ifindex(name);
	return node === readNode(name)
		? { ifindex, node, present }
		: { ifindex: undefined, present };
}

export function netdevRunning(name: string): boolean {
	return (
		readSysfs(() =>
			readFileSync(`/sys/class/net/${name}/operstate`, "utf8").trim(),
		) === "up"
	);
}

const witnesses = new Map<string, NetdevWitness>();
const epochs = new Map<string, number>();
type RetirementListener = (
	name: string,
	epoch: number,
	fencePoll: boolean,
) => void;
const listeners = new Set<RetirementListener>();

export const netdevWitness = (name: string) => witnesses.get(name);
export const netdevLifetime = (name: string) => epochs.get(name);

function sameKernelNetdev(
	before: NetdevWitness | undefined,
	after: NetdevWitness,
): boolean {
	return (
		before?.node !== undefined &&
		before.node === after.node &&
		before.ifindex !== undefined &&
		before.ifindex === after.ifindex
	);
}

export function netdevChanged(
	before: NetdevWitness | undefined,
	after: NetdevWitness,
): boolean {
	if (before?.present === true && after.present === false) return true;
	if (sameKernelNetdev(before, after)) return false;
	return (["ifindex", "node", "mac"] as const).some((key) => {
		const old = before?.[key];
		const next = after[key];
		return old !== undefined && next !== undefined && old !== next;
	});
}

export function netdevMatches(
	before: NetdevWitness | undefined,
	after: NetdevWitness,
): boolean {
	return (
		(before?.node !== undefined && before.node === after.node) ||
		(before?.ifindex !== undefined && before.ifindex === after.ifindex)
	);
}

export function hasNetdevWitness(witness: NetdevWitness | undefined): boolean {
	return witness?.ifindex !== undefined || witness?.node !== undefined;
}

export function netdevContinues(
	before: NetdevWitness | undefined,
	after: NetdevWitness,
): boolean {
	return netdevMatches(before, after) && !netdevChanged(before, after);
}

/**
 * Whether a request bound to the interface NAME still reaches the netdev it was
 * issued for. Continuity must be shown, not assumed: the issuing read must share
 * a matching index or node with the recorded witness, and every check re-reads
 * the live witness and requires the same of it. Missing, unreadable or
 * non-overlapping evidence refuses. This runs in this process before the
 * transport binds the name, so it narrows, not closes, the check-to-bind window;
 * a request that must reach only this netdev binds {@link netdevBindName}.
 */
export function netdevLifetimeFence(
	name: string,
	durable?: NetdevWitness,
): (() => boolean) & { readonly issued: NetdevWitness } {
	const epoch = epochs.get(name);
	const issued = readNetdevWitness(name);
	// A previous process's retirement epoch is not recoverable.
	const comparable = (before: NetdevWitness | undefined, live: NetdevWitness) =>
		(durable === undefined ||
			(before?.node !== undefined &&
				before.ifindex !== undefined &&
				live.present === true &&
				live.node !== undefined &&
				live.ifindex !== undefined)) &&
		netdevContinues(before, live);
	const recorded = durable ?? witnesses.get(name);
	const valid = comparable(recorded, issued);
	return Object.assign(
		() => {
			if (!valid || epochs.get(name) !== epoch) return false;
			const live = readNetdevWitness(name);
			// A partial issuing read cannot supply a positive match for a missing
			// field, but it must not erase a previously known contradiction.
			return comparable(issued, live) && !netdevChanged(recorded, live);
		},
		{ issued },
	);
}

/** Both ip steps together, on the monotonic clock; a slower proof refuses instead of delaying. */
const BIND_NAME_BUDGET_MS = 1_000;

/**
 * A name that reaches the witnessed netdev or nothing (#731).
 *
 * `SO_BINDTODEVICE` resolves its name when the child binds, after the fence's
 * last check. A kernel alternative name on the witnessed ifindex is never
 * inherited by a replacement and goes away with the netdev, so a bind to it
 * reaches this netdev or fails. It is derived from the ifindex, which the kernel
 * reuses only on an explicit CAP_NET_ADMIN request. Each call attempts the
 * same add before proving the name. The add names the ifindex itself (iproute2's
 * `if<N>`), never the interface name: resolved by name, a concurrent sign-in
 * could re-create this name on the netdev that took the interface name after
 * this one unregistered, under a login already bound to it. The proof, not the
 * add's result, is the verdict: "already exists" is the normal answer.
 */
export async function netdevBindName(
	name: string,
	witness: NetdevWitness,
): Promise<string> {
	const handle = `cera-${witness.ifindex}`;
	if (witness.ifindex === undefined || !SAFE_IFNAME_RE.test(handle))
		throw new Error(`no witnessed netdev to bind for ${name}`);
	const deadline = performance.now() + BIND_NAME_BUDGET_MS;
	const budgetSpent = `${BIND_NAME_BUDGET_MS} ms ip budget spent`;
	const ip = (args: string[]) => {
		const timeout = deadline - performance.now();
		return timeout > 0
			? run("ip", args, { timeout })
			: Promise.reject(new Error(budgetSpent));
	};
	const added = await ip([
		"link",
		"property",
		"add",
		"dev",
		`if${witness.ifindex}`,
		"altname",
		handle,
	]).then(
		() => undefined,
		(error: unknown) => error,
	);
	try {
		const links: unknown = JSON.parse(
			await ip(["-j", "link", "show", "dev", handle]),
		);
		// A child can finish before its timer runs even after the shared deadline.
		if (performance.now() >= deadline) throw new Error(budgetSpent);
		if (
			Array.isArray(links) &&
			links.length === 1 &&
			links[0]?.ifindex === witness.ifindex
		)
			return handle;
		throw new Error(`${handle} is not on ifindex ${witness.ifindex}`);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		logger.warn(
			`Not sending to ${name}: ${handle} is not proven on that netdev (${reason})`,
			{ add: added instanceof Error ? added.message : added },
		);
		throw new Error(`${handle} unproven for ${name}: ${reason}`, {
			cause: added ?? error,
		});
	}
}

export function noteNetdevWitness(name: string, next: NetdevWitness): void {
	const old = witnesses.get(name);
	witnesses.set(name, {
		ifindex: next.ifindex ?? old?.ifindex,
		node: next.node ?? old?.node,
		mac: next.mac ?? old?.mac,
		present: next.present ?? old?.present,
	});
}

export function retireNetdev(name: string, fencePoll = true): void {
	witnesses.delete(name);
	const epoch = advanceNetifTopologyGeneration();
	epochs.set(name, epoch);
	for (const listener of listeners) listener(name, epoch, fencePoll);
}

export function onNetdevRetired(listener: RetirementListener): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function resetNetdevLifetimesForTest(): void {
	witnesses.clear();
	epochs.clear();
}
