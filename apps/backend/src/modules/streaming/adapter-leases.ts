/*
  WHICH ADAPTER A LIVE SENDER SOCKET IS ACTUALLY BOUND TO.

  The sender reports, per socket, the device/inode of the interface's
  `/proc/.../net/dev_snmp6/<iface>` entry it observed at bind time and the
  sidecar generation in force when it opened the socket (`birth_map`). Those
  numbers alone prove nothing: an adapter replaced under the same name and index
  can reuse them once the old entry is gone.

  So CeraUI holds the entry open itself, BEFORE the map that names it becomes
  visible to the sender (`captureAdapterLeases`, called by the writer ahead of
  the sidecar rename). While that handle is held the kernel cannot recycle the
  inode, and a replacement shows up as a different inode at the same path.

  An adapter replugged faster than CeraUI republishes keeps its birth map, so a
  dead holder is replaced by one opened late, and a capture that failed at
  publication is retried the same way. A late holder is trusted only because the
  proof's interface number must equal the live one, and the kernel does not
  reissue a number unless software asks for it.

  A class is attached to a Live row only when:

    - a holder covers the row's birth map,
    - the held handle still matches the live path, the sender's proof and its
      interface number,
    - a fresh `get_stats` from the sender process this session launched repeats
      the exact proof for that `link_id`.

  Socket confirmation alone permits the existing display classifier, not
  rewriting a session title: that requires independent netdev class evidence.
  The raw bind evidence stays in the backend.
*/

import { AsyncLocalStorage } from "node:async_hooks";
import { constants, fstatSync, statSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import type { UplinkKind } from "@ceraui/rpc/schemas";
import type { SenderStats } from "@ceraui/srtla-send/control";
import type { BindObservation } from "@ceraui/srtla-send/telemetry";

import { logger } from "../../helpers/logger.ts";
import { netdevPresence } from "../network/netdev-lifetime.ts";
import {
	getNetworkInterfaces,
	isBondIdentityPending,
} from "../network/network-interfaces.ts";
import { resolveUplinkIdentity } from "../network/uplink-identity.ts";
import { publishedWifiIncarnation } from "../wifi/wifi-radio-publication.ts";
import type { BondEntry } from "./bind-map.ts";

export interface ObservedRow {
	readonly link_id?: string | undefined;
	readonly iface?: string | undefined;
	readonly bind_observation?: BindObservation | undefined;
}

const UNAVAILABLE = new Set([
	"ENOENT",
	"ENODEV",
	"EACCES",
	"EPERM",
	"EMFILE",
	"ENFILE",
	"EBADF",
	"EIO",
]);

function ioUnavailable(error: unknown): boolean {
	return (
		error instanceof Error &&
		"code" in error &&
		typeof error.code === "string" &&
		UNAVAILABLE.has(error.code)
	);
}

const PROC_DIR = "/proc/thread-self/net/dev_snmp6";
let procDir = PROC_DIR;

/** Test seam: stand in entries a test can replace (null restores procfs). */
export function setAdapterProcDirForTest(dir: string | null): void {
	procDir = dir ?? PROC_DIR;
}

/** One proc entry held open from before a socket could bind against it. */
export class HeldAdapter {
	private retired = false;
	private closing: Promise<void> | undefined;

	private constructor(
		private readonly file: FileHandle,
		private readonly path: string,
		readonly iface: string,
	) {}

	static async capture(iface: string): Promise<HeldAdapter | undefined> {
		if (!/^[!-~]{1,15}$/.test(iface) || iface.includes("/")) return undefined;
		if (iface === "." || iface === "..") return undefined;
		const path = `${procDir}/${iface}`;
		try {
			const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
			return new HeldAdapter(file, path, iface);
		} catch (error) {
			if (ioUnavailable(error)) return undefined;
			throw error;
		}
	}

	currentKey(): { dev: string; inode: string } | undefined {
		if (this.retired) return undefined;
		try {
			const held = fstatSync(this.file.fd, { bigint: true });
			const live = statSync(this.path, { bigint: true });
			if (held.ino !== live.ino || held.dev !== live.dev) return undefined;
			return { dev: String(held.dev), inode: String(held.ino) };
		} catch (error) {
			if (ioUnavailable(error)) return undefined;
			throw error;
		}
	}

	matches(proof: BindObservation): boolean {
		const key = this.currentKey();
		if (key?.dev !== proof.dev || key.inode !== proof.inode) return false;
		// Read after the key: numbers are not reissued, so a match here means the
		// entry above belonged to that same interface.
		return netdevPresence.ifindex(this.iface) === Number(proof.ifindex);
	}

	close(): Promise<void> {
		if (this.closing) return this.closing;
		this.retired = true;
		this.closing = this.file.close().catch((error: unknown) => {
			// A consumed descriptor cannot be retried by number or by path.
			// Neither a reused number nor a no-op close proves our release.
			if (this.file.fd >= 0) this.closing = undefined;
			throw error;
		});
		return this.closing;
	}
}

interface Span {
	readonly linkId: string;
	readonly start: bigint;
	end: bigint;
	holder: HeldAdapter;
}

// shortcut: a fixed cap on live holders; a link's passed spans are pruned and an
// unlisted link keeps its own, so raise it if a board ever sees more adapters.
const MAX_SPANS = 16;

const missKey = (generation: bigint, linkId: string, iface: string) =>
	JSON.stringify([linkId, String(generation), iface]);

interface Miss {
	readonly linkId: string;
	readonly generation: bigint;
}

/** One sender session's holders, keyed by the publications they covered. */
export class PublicationLeases {
	private latest = 0n;
	private closed = false;
	private readonly spans: Span[] = [];
	// A span may be pruned or replaced while its exact file is still open.
	private readonly owned = new Set<HeldAdapter>();
	private readonly failed = new Set<HeldAdapter>();
	private readonly withdrawals = new Set<() => void | Promise<void>>();
	private closing: Promise<void> | undefined;
	private closeFault: { error: unknown } | undefined;
	// Publications whose capture failed; only these may gain a holder later.
	private readonly missed = new Map<string, Miss>();
	private tail: Promise<void> = Promise.resolve();
	senderPid: number | undefined;

	/** The publication's producers must stop as well as its files. */
	retain(withdraw: () => void | Promise<void>): void {
		if (this.closed) throw new Error("publication already withdrawn");
		this.withdrawals.add(withdraw);
	}

	prepare(
		generation: bigint,
		rows: readonly { readonly iface: string; readonly linkId: string }[],
	): Promise<void> {
		return this.serialize(() => this.prepareNext(generation, rows));
	}

	/** Open a holder the writer never could: after a replug or a failed capture. */
	recover(row: ObservedRow): Promise<void> {
		return this.serialize(() => this.recoverNext(row));
	}

	/** Drop spans no socket can still name: a link only moves to a later birth. */
	prune(rows: readonly ObservedRow[]): Promise<void> {
		return this.serialize(async () => {
			const births = new Map(
				rows.map((row) => [row.link_id, row.bind_observation?.birth_map]),
			);
			// A birth this session never published says nothing about its holders.
			const passed = (linkId: string, generation: bigint) => {
				const birth = births.get(linkId);
				if (birth === undefined) return false;
				return generation < BigInt(birth) && BigInt(birth) <= this.latest;
			};
			for (const [key, { linkId, generation }] of this.missed) {
				if (passed(linkId, generation)) this.missed.delete(key);
			}
			// A link the sender does not list may still be on its way: keep it.
			for (const span of [...this.spans]) {
				if (!passed(span.linkId, span.end)) continue;
				this.spans.splice(this.spans.indexOf(span), 1);
				await this.dispose(span.holder);
			}
		});
	}

	private serialize(step: () => Promise<void>): Promise<void> {
		if (this.closed) return Promise.resolve();
		const next = this.tail.then(step);
		this.tail = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	private async dispose(holder: HeldAdapter): Promise<void> {
		try {
			await holder.close();
			this.owned.delete(holder);
		} catch (error) {
			// serialize() deliberately recovers its queue tail. The sweep
			// which was waiting on that tail still needs the first failure.
			if (this.closed) {
				this.failed.add(holder);
				this.closeFault ??= { error };
			}
			throw error;
		}
	}

	private async recoverNext(row: ObservedRow): Promise<void> {
		if (this.closed) return;
		const proof = row.bind_observation;
		if (!proof?.birth_map || !row.link_id || !row.iface) return;
		const birth = BigInt(proof.birth_map);
		const span = this.span(row);
		if (span?.holder.currentKey()) return;
		const miss = missKey(birth, row.link_id, row.iface);
		if (!span && !this.missed.has(miss)) return;
		// Only a swap needs both holders at once. A failed close keeps its slot.
		const limit = span ? MAX_SPANS + 1 : MAX_SPANS;
		if (this.owned.size >= limit) return;
		const holder = await HeldAdapter.capture(row.iface);
		if (!holder) return;
		this.owned.add(holder);
		if (this.closed || !holder.matches(proof)) {
			await this.dispose(holder);
			return;
		}
		if (!span) {
			this.missed.delete(miss);
			this.spans.push({
				linkId: row.link_id,
				start: birth,
				end: birth,
				holder,
			});
			return;
		}
		const replaced = span.holder;
		span.holder = holder;
		await this.dispose(replaced);
	}

	private async prepareNext(
		generation: bigint,
		rows: readonly { readonly iface: string; readonly linkId: string }[],
	): Promise<void> {
		// A generation is issued once; an earlier one can never acquire a holder.
		if (this.closed || generation <= this.latest) return;
		this.latest = generation;
		for (const { linkId, iface } of rows) {
			if (this.closed) return;
			// A live holder pinned its adapter throughout, so it also covers the
			// publications in between that left this link out.
			const held = this.spans.find(
				(span) =>
					span.linkId === linkId &&
					span.holder.iface === iface &&
					span.holder.currentKey(),
			);
			if (held) {
				held.end = generation;
				continue;
			}
			const holder =
				this.owned.size < MAX_SPANS
					? await HeldAdapter.capture(iface)
					: undefined;
			if (!holder) {
				const miss = { linkId, generation };
				this.missed.set(missKey(generation, linkId, iface), miss);
				continue;
			}
			this.owned.add(holder);
			if (this.closed) {
				await this.dispose(holder);
				return;
			}
			this.spans.push({ linkId, start: generation, end: generation, holder });
		}
	}

	lookup(row: ObservedRow): HeldAdapter | undefined {
		return this.span(row)?.holder;
	}

	private span(row: ObservedRow): Span | undefined {
		const birth = row.bind_observation?.birth_map;
		if (this.closed || birth === undefined || !row.link_id) return undefined;
		const generation = BigInt(birth);
		return this.spans.find(
			({ linkId, start, end, holder }) =>
				linkId === row.link_id &&
				holder.iface === row.iface &&
				start <= generation &&
				generation <= end,
		);
	}

	private checkDisposal(): void {
		if (this.closeFault) throw this.closeFault.error;
	}

	close(): Promise<void> {
		if (this.closing) return this.closing;
		this.closed = true;
		this.spans.length = 0;
		this.closeFault = undefined;
		this.failed.clear();
		const sweep = this.tail.then(async () => {
			// In-flight acquisition may itself have just failed to retire.
			// Do not retry it in this sweep, or skip the other holders.
			await Promise.allSettled(
				[...this.owned]
					.filter((holder) => !this.failed.has(holder))
					.map((holder) => this.dispose(holder)),
			);
		});
		const withdraw = async (release: () => void | Promise<void>) => {
			try {
				await release();
				this.withdrawals.delete(release);
			} catch (error) {
				this.closeFault ??= { error };
			}
		};
		this.closing = Promise.all([sweep, ...[...this.withdrawals].map(withdraw)])
			.then(() => this.checkDisposal())
			.catch((error: unknown) => {
				this.closing = undefined;
				throw error;
			});
		return this.closing;
	}
}

const proofKey = (row: ObservedRow, proof: BindObservation) =>
	JSON.stringify([
		row.link_id,
		row.iface,
		proof.generation,
		proof.dev,
		proof.inode,
		proof.ifindex,
		proof.birth_map,
	]);

// A USB adapter's name says nothing until the scan has read it.
function adapterKind(iface: string): UplinkKind {
	const int = getNetworkInterfaces()[iface];
	if (int && isBondIdentityPending(iface, int)) return "other";
	return resolveUplinkIdentity(iface).kind;
}

let resolveKind = adapterKind;

/** Test seam: classify the loopback fixture (null restores the real resolver). */
export function setAdapterKindResolverForTest(
	fn: ((iface: string) => UplinkKind) | null,
): void {
	resolveKind = fn ?? adapterKind;
}

function classOf(iface: string): UplinkKind | undefined {
	const kind = resolveKind(iface);
	return kind === "other" ? undefined : kind;
}

let leases: PublicationLeases | null = null;
let retiring: PublicationLeases | undefined;
let disposal: Promise<void> | undefined;
let adapterFault: Error | undefined;
// Counts closes, so a publication requested before one cannot reopen holders.
let closes = 0;
// Capture the epoch before preparation, not only when the writer is reached.
// A delayed resolver can first reach capture after its launch was cut.
const publishers = new AsyncLocalStorage<() => boolean>();
export function withPublication<T>(current: () => boolean, work: () => T): T {
	return publishers.run(current, work);
}
let confirmed = new Map<string, { key: string; holder: HeldAdapter }>();
// Object identity distinguishes a returning proof from one never withdrawn.
let observed = new Map<string, { readonly key: string }>();
// Links whose class has been shown to a page this session.
const shown = new Set<string>();
const inFlight = new Set<string>();

// The last map captured: what a sender started without a new publication reads.
let published: [number, readonly BondEntry[]] | undefined;

/** Writer hook: hold every mapped adapter before the sidecar is visible. */
export async function captureAdapterLeases(
	generation: number,
	entries: readonly BondEntry[],
): Promise<void> {
	if (publishers.getStore()?.() === false) return;
	if (retiring) throw new Error("previous adapter release unconfirmed");
	published = [generation, entries];
	leases ??= new PublicationLeases();
	await leases.prepare(
		BigInt(generation),
		entries.flatMap(({ iface, linkId }) =>
			linkId === undefined ? [] : [{ iface, linkId }],
		),
	);
}

/** Hold the published map's adapters again after a rollback released them. */
export async function recaptureAdapterLeases(): Promise<void> {
	if (retiring) throw new Error("previous adapter release unconfirmed");
	try {
		if (published) await captureAdapterLeases(...published);
	} catch (error) {
		logger.debug("adapter-leases: holders not reopened", { error });
	}
}

/** The writer hook for one publication request. */
export function adapterCaptureHook(): typeof captureAdapterLeases {
	const requested = closes;
	return async (generation, entries) => {
		if (requested === closes) await captureAdapterLeases(generation, entries);
	};
}

/** Only the sender this session launched may confirm a held adapter. */
export function bindAdapterLeasesToSender(pid: number | undefined): void {
	if (leases) leases.senderPid = pid;
}

export function adapterReleasePending(): boolean {
	return retiring !== undefined;
}

export function retainPublicationResource(release: () => void | Promise<void>) {
	if (retiring) throw new Error("previous adapter release unconfirmed");
	leases ??= new PublicationLeases();
	leases.retain(release);
}

export function currentPublication(): () => boolean {
	const epoch = closes;
	return () => epoch === closes;
}

/** Only this exact rejection has a second witness outside the transaction. */
export function ownsAdapterFailure(error: unknown): boolean {
	return adapterFault !== undefined && adapterFault === error;
}

/** Retry only the detached owner. Never touch a subsequent publication. */
export function retryAdapterRelease(): Promise<void> | undefined {
	if (disposal) return disposal;
	const owner = retiring;
	if (!owner) return;
	const result = Promise.withResolvers<void>();
	disposal = result.promise.then(
		() => {
			// Publish vacancy and retire this flight in the same turn. No
			// new owner may join a promise for a previous publication.
			disposal = undefined;
			retiring = undefined;
			adapterFault = undefined;
		},
		(error: unknown) => {
			disposal = undefined;
			adapterFault =
				error instanceof Error
					? error
					: new Error("adapter retirement failed", { cause: error });
			throw adapterFault;
		},
	);
	// A listener can re-enter Stop synchronously. Publish the join first.
	try {
		result.resolve(owner.close());
	} catch (error) {
		result.reject(error);
	}
	return disposal;
}

/** A late publication failure must not detach a successor's listeners or files. */
export function adapterReleaseHook(): (held?: () => void) => Promise<void> {
	const requested = closes;
	return async (held) => {
		if (leases || requested !== closes) held?.();
		if (requested === closes) await closeAdapterLeases(true);
	};
}

/** End of the sender session: withdraw classes now, retain files until closed. */
export async function closeAdapterLeases(
	requireRelease = false,
): Promise<void> {
	if (!retiring) {
		retiring = leases ?? undefined;
		closes++;
		leases = null;
		confirmed = new Map();
		observed.clear();
		shown.clear();
		inFlight.clear();
	}
	try {
		await retryAdapterRelease();
	} catch (error) {
		if (requireRelease) throw error;
		logger.debug("adapter-leases: holder close failed", { error });
	}
}

function isConfirmed(row: ObservedRow): boolean {
	const proof = row.bind_observation;
	if (!leases || !proof || !row.link_id) return false;
	const entry = confirmed.get(row.link_id);
	return (
		entry?.key === proofKey(row, proof) &&
		leases.lookup(row) === entry.holder &&
		entry.holder.matches(proof)
	);
}

function publishKind(linkId: string | undefined, kind: UplinkKind | undefined) {
	if (!linkId) return kind;
	if (kind) shown.add(linkId);
	return kind ?? (shown.has(linkId) ? null : undefined);
}

/** Publish null when a previously shown class can no longer be proved. */
export function wireLinkPresentation(row: ObservedRow, stale: boolean) {
	const iface = row.iface;
	const proof = row.bind_observation;
	if (!stale && iface !== undefined && proof && isConfirmed(row)) {
		const incarnation = publishedWifiIncarnation(iface, Number(proof.ifindex));
		const classified = incarnation === undefined ? classOf(iface) : "wifi";
		const summaryKind =
			incarnation === undefined
				? netdevPresence.physicalKind(iface)
				: undefined;
		// Neither a class nor a roster token survives a holder lost during the read.
		if (isConfirmed(row)) {
			const verified = publishKind(row.link_id, classified);
			return {
				...(verified === undefined ? {} : { verified_kind: verified }),
				...(incarnation === undefined ? {} : { wifi_incarnation: incarnation }),
				...(summaryKind === undefined ? {} : { summary_kind: summaryKind }),
			};
		}
	}
	const verified = publishKind(row.link_id, undefined);
	return verified === undefined ? {} : { verified_kind: verified };
}

/**
 * Confirm each uninterrupted socket proof with a fresh reply from the launched
 * sender. A withdrawal invalidates even an in-flight reply; a returning proof
 * must confirm again.
 */
export async function confirmAdapterLeases(
	rows: readonly ObservedRow[],
	getStats: (() => Promise<SenderStats | null>) | undefined,
): Promise<void> {
	const next = new Map<string, { readonly key: string }>();
	for (const row of rows) {
		if (row.link_id === undefined || row.bind_observation === undefined)
			continue;
		const key = proofKey(row, row.bind_observation);
		const prior = observed.get(row.link_id);
		next.set(row.link_id, prior?.key === key ? prior : { key });
	}
	for (const linkId of confirmed.keys()) {
		if (observed.get(linkId) !== next.get(linkId)) confirmed.delete(linkId);
	}
	observed = next;
	const session = leases;
	if (!session?.senderPid || !getStats) return;
	await session.prune(rows);
	// Stop may have run meanwhile; claiming now would block the next session.
	if (leases !== session) return;
	const candidates = rows.filter((row) => {
		if (
			row.link_id === undefined ||
			row.bind_observation?.birth_map === undefined
		)
			return false;
		return (
			observed.get(row.link_id) === next.get(row.link_id) &&
			!inFlight.has(row.link_id) &&
			!isConfirmed(row)
		);
	});
	if (candidates.length === 0) return;
	for (const row of candidates) if (row.link_id) inFlight.add(row.link_id);
	try {
		const replugged = candidates.filter(
			(row) => !session.lookup(row)?.currentKey(),
		);
		if (replugged.length > 0) {
			await Promise.all(replugged.map((row) => session.recover(row)));
		}
		const pending = candidates.filter(
			(row) =>
				row.bind_observation &&
				session.lookup(row)?.matches(row.bind_observation),
		);
		if (pending.length === 0) return;
		const fresh = await getStats().catch(() => null);
		if (leases !== session || fresh?.sender_pid !== session.senderPid) return;
		for (const row of pending) {
			const proof = row.bind_observation;
			const holder = session.lookup(row);
			if (
				!proof ||
				!row.link_id ||
				!holder ||
				observed.get(row.link_id) !== next.get(row.link_id)
			)
				continue;
			const matched = fresh.links.filter((l) => l.link_id === row.link_id);
			const echo = matched.length === 1 ? matched[0] : undefined;
			const again = echo?.bind_observation;
			if (
				echo?.iface !== row.iface ||
				again?.generation !== proof.generation ||
				again.birth_map !== proof.birth_map ||
				again.dev !== proof.dev ||
				again.inode !== proof.inode ||
				again.ifindex !== proof.ifindex ||
				!holder.matches(proof)
			) {
				continue;
			}
			confirmed.set(row.link_id, { key: proofKey(row, proof), holder });
		}
	} finally {
		if (leases === session) {
			for (const row of candidates) {
				if (row.link_id) inFlight.delete(row.link_id);
			}
		}
	}
}
