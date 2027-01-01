/**
 * Optimistic dirty-field registry — Task 6
 *
 * Implements the **Field-Lock Contract**: while a user-initiated config write is
 * in flight, the locally-typed ("intended") value wins over any stale server
 * echo of the *old* value, so the UI never flickers back-and-forth. A rejected
 * receiver Save immediately releases only its own remaining locks. Accepted
 * writes still follow the usual applied-value, echo and expiry rules. In strict
 * mode a differing echo does not release the lock.
 *
 * Architecture
 * ------------
 * The contract logic is a set of *pure* functions ({@link registryCore} plus the
 * top-level {@link shouldIgnoreEcho} / {@link reconcile} / {@link expire}) — none
 * of them touch Svelte runes, so they are fully unit-testable under a plain
 * (non-Svelte) vitest environment. The reactive layer ({@link createDirtyStore})
 * is created lazily on first selector access and is the only place that uses
 * runes; it is never executed by the unit tests.
 *
 * This module deliberately does NOT integrate with `subscriptions.svelte.ts` —
 * that wiring is Task 9. Here we only provide the registry + its API.
 */

// ============================================
// Constants
// ============================================

/**
 * Per-field lock lifetime (ms). A field locked longer than this — without its
 * owning RPC resolving and being echoed back — is force-released by {@link expire}.
 * This is the safety valve that guarantees a field can never stay locked forever.
 */
export const FIELD_LOCK_TTL_MS = 10_000;

/** How often the reactive store sweeps for expired locks (ms). */
const TICK_INTERVAL_MS = 1000;

/**
 * The active field-lock TTL: {@link FIELD_LOCK_TTL_MS}, unless a positive
 * `window.__ceraFieldLockTtlMs` overrides it. Read live by the reactive sweep
 * only — an e2e TTL-boundary test seam (mirrors `__ceraRebootCountdownSeconds`),
 * never set in production. The pure core keeps the constant as its default arg.
 */
export function resolveFieldLockTtlMs(): number {
	const override =
		typeof window !== "undefined"
			? (window as unknown as { __ceraFieldLockTtlMs?: number })
					.__ceraFieldLockTtlMs
			: undefined;
	return typeof override === "number" && override > 0
		? override
		: FIELD_LOCK_TTL_MS;
}

// ============================================
// Pure core (rune-free, unit-testable)
//
// Everything below this banner and above the "Reactive store" banner imports
// nothing from `svelte`, `svelte/store`, or any `$`-rune module. It operates on
// a plain {@link DirtyRegistry} object passed in as the first argument.
// ============================================

/** A single in-flight optimistic write for one config/status field. */
export interface FieldLock {
	/** Distinguishes overlapping writes even with identical values and timestamps. */
	readonly owner?: symbol;
	/** The value the user intends — wins over stale server echoes of the old value. */
	intendedValue: unknown;
	/** Timestamp (ms) of the most recent edit; drives the per-field TTL. */
	ts: number;
	/**
	 * Whether the owning RPC has resolved. A lock is only released by a server
	 * message once this is `true` (see the Field-Lock Contract).
	 */
	rpcResolved: boolean;
}

/** The dirty-field registry: a plain map of field name → {@link FieldLock}. */
export interface DirtyRegistry {
	locks: Record<string, FieldLock>;
}

/** Result of reconciling one incoming field value against the registry. */
export interface ReconcileResult {
	/** Whether the caller should apply `incomingValue` to its view state. */
	apply: boolean;
	/** Whether this reconcile released (deleted) the field's lock. */
	released: boolean;
}

/** Create an empty registry. */
export function createRegistry(): DirtyRegistry {
	return { locks: {} };
}

/** Whether `field` currently holds a lock. */
export function isLocked(registry: DirtyRegistry, field: string): boolean {
	return field in registry.locks;
}

/**
 * Record an optimistic write for `field`. Re-editing a field overwrites its
 * entry, which RESETS the per-field TTL (the lock does not accumulate). The
 * `rpcResolved` flag is reset to `false` because a fresh edit starts a new
 * in-flight write.
 */
function markPendingField(
	registry: DirtyRegistry,
	field: string,
	intendedValue: unknown,
	now: number,
	owner?: symbol,
): DirtyRegistry {
	registry.locks[field] = {
		intendedValue,
		ts: now,
		rpcResolved: false,
		...(owner === undefined ? {} : { owner }),
	};
	return registry;
}

/**
 * Mark the owning RPC for `field` as resolved. This alone does NOT release the
 * lock — per the contract, release also requires the server to echo the field
 * (handled by {@link reconcile}). No-op if the field is not locked.
 */
function markResolved(registry: DirtyRegistry, field: string): DirtyRegistry {
	const lock = registry.locks[field];
	if (lock) lock.rpcResolved = true;
	return registry;
}

/**
 * Decide whether to ignore an incoming server echo for `field`.
 *
 * Returns `true` (ignore) only when the field is locked AND the incoming value
 * differs from the intended value — i.e. a stale echo of the pre-edit value.
 * Returns `false` (do not ignore) when the field is unlocked, or when the
 * incoming value already matches the user's intent.
 */
export function shouldIgnoreEcho(
	registry: DirtyRegistry,
	field: string,
	incomingValue: unknown,
): boolean {
	const lock = registry.locks[field];
	if (!lock) return false;
	return incomingValue !== lock.intendedValue;
}

/**
 * Whether `field`'s lock asked for a clear and `shown`, what view state holds
 * for it, is already cleared. Such a lock guards nothing: there is no pre-edit
 * value an echo could bring back, so a value the device lists is newer. The
 * device names no key that was absent all along, so nothing but the TTL would
 * ever release it.
 */
function clearIsShown(
	registry: DirtyRegistry,
	field: string,
	shown: unknown,
): boolean {
	const lock = registry.locks[field];
	return (
		lock !== undefined && isCleared(lock.intendedValue) && isCleared(shown)
	);
}

/**
 * Reconcile one incoming field value (present in a `config`/`status` message)
 * against the registry. Callers iterate only over fields the message actually
 * carries — so a message that omits a locked field can never release it.
 *
 * - Unlocked field → apply the value, nothing to release.
 * - Locked + `rpcResolved` → release the lock and accept the server value as
 *   truth (ANY value, including a hardware-clamped one).
 * - Locked + still pending: accept a matching echo, but ignore a stale echo of
 *   the old value (keeping the optimistic value on screen).
 */
export function reconcile(
	registry: DirtyRegistry,
	field: string,
	incomingValue: unknown,
	rpcResolved: boolean,
	_now: number,
	options?: { strict?: boolean },
): ReconcileResult {
	const lock = registry.locks[field];
	if (!lock) return { apply: true, released: false };

	if (rpcResolved) {
		// Strict mode holds the lock until a matching echo arrives: a
		// non-matching echo is neither applied nor released (TTL is the valve).
		if (options?.strict && incomingValue !== lock.intendedValue) {
			return { apply: false, released: false };
		}
		delete registry.locks[field];
		return { apply: true, released: true };
	}

	// RPC still in flight: keep the optimistic value, only accept matching echoes.
	if (incomingValue === lock.intendedValue) {
		return { apply: true, released: false };
	}
	return { apply: false, released: false };
}

/**
 * Reconcile a field-lock against the **server-applied** value carried by a
 * resolved command RPC (Task 10 returns applied state; Task 15 wires it here).
 *
 * This is the *fast path*: rather than waiting for the next periodic broadcast
 * echo to release the lock, we release it the instant the owning RPC resolves
 * with the authoritative applied value — which may differ from the user's
 * intended value when the server/hardware clamped it.
 *
 * Release rule (the chosen contract):
 *   1. Locked + `rpcResolved` → release the lock and accept `appliedValue` as
 *      truth (any value, including a clamped one). Caller should apply it.
 *   2. Locked + still pending → adopt `appliedValue` as the new intended value
 *      and mark the RPC resolved, so the *next* matching echo releases cleanly
 *      to the applied value. Meanwhile a stale echo of the OLD value is still
 *      ignored (the lock keeps guarding via {@link shouldIgnoreEcho}).
 *   3. NOT locked → **no-op** (idempotent). This is the deliberate resolution of
 *      the TTL(10s) < RPC-timeout(30s) gap: a slow RPC that resolves *after* the
 *      TTL safety valve ({@link expire}) already released the field must NEVER
 *      resurrect a stale lock. Applying applied-state late is therefore safe.
 *
 * Note the `now` parameter is accepted for signature symmetry with the other
 * pure functions (and forward-compatibility); release here is driven by lock
 * presence + `rpcResolved`, not by elapsed time — the TTL already governs that.
 */
export function onRpcApplied(
	registry: DirtyRegistry,
	field: string,
	appliedValue: unknown,
	_now: number,
): ReconcileResult {
	const lock = registry.locks[field];
	// Case 3: TTL safety valve already released this field — do NOT resurrect it.
	// Accepting the applied value into view state is fine; releasing nothing.
	if (!lock) return { apply: true, released: false };

	// Case 1: the owning RPC has resolved — release to the server-applied value.
	if (lock.rpcResolved) {
		delete registry.locks[field];
		return { apply: true, released: true };
	}

	// Case 2: applied-state arrived before we observed the resolve flag. Adopt the
	// applied value as the new intent and mark resolved, so the next matching echo
	// releases to the applied value (and stale OLD-value echoes stay ignored).
	lock.intendedValue = appliedValue;
	lock.rpcResolved = true;
	return { apply: true, released: false };
}

/**
 * Whether `value` is no value at all: a write that intends it asks for a clear.
 * The empty text is one too, since the server dialog clears the selected slot
 * with it and the device stores that as absent. `0`, `false` and an empty list
 * are values.
 */
export function isCleared(value: unknown): boolean {
	return value === undefined || value === null || value === "";
}

/**
 * Whether `field`'s lock guards a value whose write is still in flight. A lock
 * whose write asked for a clear ({@link isCleared}), or was already answered,
 * guards nothing against a device that reports the field absent.
 */
function holdsValue(registry: DirtyRegistry, field: string): boolean {
	const lock = registry.locks[field];
	return (
		lock !== undefined && !isCleared(lock.intendedValue) && !lock.rpcResolved
	);
}

/**
 * Reconcile a field the device reported CLEARED (`config_clear`); the caller
 * deletes it from view state whatever this returns. The lock is released when
 * its write asked for that clear ({@link isCleared}) or has been answered; a
 * newer write still in flight for a value keeps its lock, so a stale echo of the
 * old value stays ignored until that write's own echo arrives. Returns whether
 * it released the lock.
 */
function reconcileClear(registry: DirtyRegistry, field: string): boolean {
	if (!isLocked(registry, field) || holdsValue(registry, field)) return false;
	delete registry.locks[field];
	return true;
}

/**
 * Release every lock older than {@link FIELD_LOCK_TTL_MS}. Returns the names of
 * the fields that were released (empty when nothing expired). This is the safety
 * valve guaranteeing a field can never stay locked forever.
 */
export function expire(
	registry: DirtyRegistry,
	now: number,
	ttlMs: number = FIELD_LOCK_TTL_MS,
): string[] {
	const released: string[] = [];
	for (const field of Object.keys(registry.locks)) {
		const lock = registry.locks[field];
		if (lock && now - lock.ts > ttlMs) {
			delete registry.locks[field];
			released.push(field);
		}
	}
	return released;
}

/**
 * The pure core grouped under one namespace so the canonical `markPending`
 * (which the reactive layer re-exports under the same name) stays reachable for
 * unit tests: `import { registryCore } from '...'`.
 */
export const registryCore = {
	createRegistry,
	isLocked,
	markPending: markPendingField,
	markResolved,
	shouldIgnoreEcho,
	clearIsShown,
	reconcile,
	holdsValue,
	reconcileClear,
	onRpcApplied,
	expire,
} as const;

// ============================================
// Reactive store (runes — never run by unit tests)
//
// Everything below is the thin Svelte wrapper. It is created lazily on first
// selector access; the rune-free unit tests exercise the pure core above and
// never touch this layer.
// ============================================

interface DirtyStore {
	isPending: (field: string) => boolean;
	markResolved: (field: string) => void;
	shouldIgnoreEcho: (field: string, incomingValue: unknown) => boolean;
	clearIsShown: (field: string, shown: unknown) => boolean;
	reconcile: (
		field: string,
		incomingValue: unknown,
		now?: number,
		options?: { strict?: boolean },
	) => ReconcileResult;
	onRpcApplied: (
		field: string,
		appliedValue: unknown,
		now?: number,
	) => ReconcileResult;
	holdsValue: (field: string) => boolean;
	reconcileClear: (field: string) => boolean;
	expire: (now?: number) => string[];
	getRegistry: () => DirtyRegistry;
	destroy: () => void;
}

/**
 * Create the reactive registry store. Uses runes, so this only ever runs inside
 * the Svelte app — never in the rune-free unit tests, which exercise the pure
 * functions above directly.
 */
function createDirtyStore(): DirtyStore {
	const registry = $state<DirtyRegistry>(createRegistry());

	// The TTL sweep lives inside an $effect so its interval is torn down by the
	// effect's cleanup — no leaked timers under HMR or test teardown.
	const stopRoot = $effect.root(() => {
		$effect(() => {
			const tick = setInterval(() => {
				expire(registry, Date.now(), resolveFieldLockTtlMs());
			}, TICK_INTERVAL_MS);
			return () => clearInterval(tick);
		});
	});

	return {
		isPending: (field) => isLocked(registry, field),
		markResolved: (field) => {
			markResolved(registry, field);
		},
		shouldIgnoreEcho: (field, incomingValue) =>
			shouldIgnoreEcho(registry, field, incomingValue),
		clearIsShown: (field, shown) => clearIsShown(registry, field, shown),
		reconcile: (field, incomingValue, now = Date.now(), options?) =>
			reconcile(
				registry,
				field,
				incomingValue,
				registry.locks[field]?.rpcResolved ?? false,
				now,
				options,
			),
		onRpcApplied: (field, appliedValue, now = Date.now()) =>
			onRpcApplied(registry, field, appliedValue, now),
		holdsValue: (field) => holdsValue(registry, field),
		reconcileClear: (field) => reconcileClear(registry, field),
		expire: (now = Date.now()) =>
			expire(registry, now, resolveFieldLockTtlMs()),
		getRegistry: () => registry,
		destroy: () => {
			stopRoot();
		},
	};
}

let singleton: DirtyStore | null = null;

function store(): DirtyStore {
	singleton ??= createDirtyStore();
	return singleton;
}

// ============================================
// Public selectors
// ============================================

/** Whether `field` currently holds an optimistic lock. */
export function isPending(field: string): boolean {
	return store().isPending(field);
}

/**
 * Record an optimistic write for `field`, resetting its per-field TTL. Call this
 * the moment the user commits an edit, before the RPC resolves.
 */
export function markPending(
	field: string,
	intendedValue: unknown,
	now = Date.now(),
	owner?: symbol,
): void {
	markPendingField(store().getRegistry(), field, intendedValue, now, owner);
}

/**
 * Accepted writes wait for an echo or expiry. A refused write has nothing
 * to confirm. Neither outcome belongs to a replacement lock.
 */
export function onRpcResolved(
	field: string,
	outcome?: { readonly owner: symbol; readonly accepted: boolean },
): void {
	const dirty = singleton;
	if (!dirty) return;
	const { locks } = dirty.getRegistry();
	if (locks[field]?.owner !== outcome?.owner) return;
	if (outcome?.accepted === false) delete locks[field];
	else dirty.markResolved(field);
}

/** Whether an incoming server echo for `field` should be ignored as stale. */
export function shouldIgnoreEchoReactive(
	field: string,
	incomingValue: unknown,
): boolean {
	return store().shouldIgnoreEcho(field, incomingValue);
}

/** Whether `field`'s lock is a clear that already shows. See {@link clearIsShown}. */
export function clearIsShownReactive(field: string, shown: unknown): boolean {
	return store().clearIsShown(field, shown);
}

/** Reconcile an incoming field value against the live registry. */
export function reconcileReactive(
	field: string,
	incomingValue: unknown,
	now?: number,
	options?: { strict?: boolean },
): ReconcileResult {
	return store().reconcile(field, incomingValue, now, options);
}

/**
 * Reconcile the live registry against the server-applied value returned by a
 * resolved command RPC (Task 15). Releases the field-lock to the authoritative
 * applied value immediately, instead of waiting for the next broadcast echo.
 * Idempotent when the TTL has already released the lock. See {@link onRpcApplied}.
 */
export function onRpcAppliedReactive(
	field: string,
	appliedValue: unknown,
	now?: number,
): ReconcileResult {
	return store().onRpcApplied(field, appliedValue, now);
}

/** Whether `field`'s lock guards an in-flight value. See {@link holdsValue}. */
export function holdsValueReactive(field: string): boolean {
	return store().holdsValue(field);
}

/** Reconcile a field the device reported cleared. See {@link reconcileClear}. */
export function reconcileClearReactive(field: string): boolean {
	return store().reconcileClear(field);
}

/**
 * Force-release every lock past its {@link FIELD_LOCK_TTL_MS} TTL on the live
 * registry, returning the released field names. The reactive store self-sweeps
 * on its own internal interval; this export lets the socket-ingestion layer
 * (`subscriptions.svelte.ts`) drive the same safety valve from its own tick.
 */
export function expireReactive(now?: number): string[] {
	return store().expire(now);
}

/** Tear down the reactive store (TTL timer + effect root). For tests/HMR. */
export function destroyDirtyRegistry(): void {
	singleton?.destroy();
	singleton = null;
}
