/**
 * Notifications store — Task 10
 *
 * The single source of truth for *active* device notifications. The backend
 * pushes a `notifications` event (see `subscriptions.svelte.ts`); this store
 * folds each entry into a deduplicated, render-ready {@link ActiveNotification}
 * keyed by `name`. T13 wires the toast host (`LayoutToastHost`) to read from
 * here; T14 deletes the now-duplicate emitter in `subscriptions.svelte.ts`.
 *
 * This module owns *state + text resolution only* — it does NOT render toasts.
 * svelte-sonner rendering stays in `LayoutToastHost` (T13).
 *
 * Architecture (mirrors `hud.svelte.ts` / `connection-ux.svelte.ts`)
 * ------------------------------------------------------------------
 * All decision logic lives in *pure*, rune-free exported functions
 * ({@link resolveNotificationText}, {@link toActiveNotification},
 * {@link pushNotification}, {@link dismissNotification}) so they are fully
 * unit-testable under the plain (non-Svelte) vitest environment. The reactive
 * layer ({@link createNotificationStore}) is created lazily on first access and
 * is the only place that touches Svelte runes — the unit tests never run it.
 *
 * Text resolution (D4/D9/D10)
 * ---------------------------
 * Display text is resolved *once, at push time* via the message registry
 * (`@ceraui/i18n/svelte`): when `key` is present and exists in the translation
 * tree it is interpolated with `params`; otherwise the raw `msg` is used as the
 * fallback. Transient toasts keep this push-time text (D10). Persistent
 * surfaces resolve the retained key and params at render time so they follow
 * locale changes without replacing entries or replaying toasts.
 *
 * Duration (the LayoutToastHost `* 2500` bug)
 * -------------------------------------------
 * `duration` is seconds on the wire and is converted to milliseconds with
 * `* 1000` — never `* 2500`.
 */
import { m } from "@ceraui/i18n/svelte";
import type {
	Notification,
	NotificationAction,
	NotificationType,
} from "@ceraui/rpc/schemas";

import {
	UPDATE_REFUSED_NOTICE_KEY,
	updateRefusalReasonKey,
} from "../updates/update-refusal-notice";

// ============================================
// Types
// ============================================

/** A render-ready notification: text already resolved, duration in ms. */
export interface ActiveNotification
	extends Pick<Notification, "key" | "params" | "publisher" | "revision"> {
	/** Stable dedup key (== {@link Notification.name}). */
	name: string;
	/** Toast severity. */
	type: NotificationType;
	/** Push-time toast text, also the persistent surface's literal fallback. */
	text: string;
	/** Whether the operator may manually dismiss the toast. */
	isDismissable: boolean;
	/** Whether the toast persists until explicitly cleared. */
	isPersistent: boolean;
	/** Auto-dismiss duration in **milliseconds** (`duration` seconds × 1000). */
	durationMs: number;
	/** When this page first saw this revision (ms epoch); a replay keeps it. */
	receivedAt: number;
	/**
	 * Whether it arrived as it happened, not in the replay of standing notices a
	 * connection opens with: only then is {@link receivedAt} its moment.
	 */
	arrivedLive: boolean;
	/** Optional versioned deep-link affordance (Todo 24) — undefined for legacy notifications. */
	action?: NotificationAction;
}

/** A callable translation leaf as exposed by the `m` registry. */
type TranslateFn = (
	params?: Record<string, string | number | boolean>,
) => string;

// ============================================
// Pure logic (rune-free, unit-testable)
// ============================================

/**
 * Walk a dotted `key` (e.g. `"notifications.jetsonUndervoltage"`) into the
 * translation tree, returning the leaf translation function only when every
 * segment exists and the leaf is callable. Returns `undefined` for any missing
 * segment so the caller can fall back to `msg`.
 *
 * Uses an explicit `in` guard at each step so the live `m` Proxy (whose `has`
 * trap reports real key presence) cannot smuggle in its "missing key returns
 * the key string" fallback — an absent key resolves to `undefined` here, which
 * routes to the `msg` fallback rather than leaking a raw key into the UI.
 */
function lookupTranslation(
	translations: unknown,
	key: string,
): TranslateFn | undefined {
	// The paraglide registry is FLAT — the whole dotted key IS one property —
	// while the legacy adapter exposed a nested tree. Both are accepted so the
	// rune-free unit suites can keep passing a plain nested fixture.
	if (
		translations !== null &&
		typeof translations === "object" &&
		key in translations
	) {
		const flat = (translations as Record<string, unknown>)[key];
		if (typeof flat === "function") return flat as TranslateFn;
	}
	let current: unknown = translations;
	for (const segment of key.split(".")) {
		if (
			current === null ||
			typeof current !== "object" ||
			!(segment in current)
		) {
			return undefined;
		}
		current = (current as Record<string, unknown>)[segment];
	}
	return typeof current === "function" ? (current as TranslateFn) : undefined;
}

/**
 * Coerce arbitrary `params` (`Record<string, unknown>`) into the
 * `string | number | boolean` shape the message interpolator expects. Non-scalar
 * values are stringified rather than dropped.
 */
function toInterpolationParams(
	params: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> {
	const out: Record<string, string | number | boolean> = {};
	if (!params) return out;
	for (const [name, value] of Object.entries(params)) {
		out[name] =
			typeof value === "string" ||
			typeof value === "number" ||
			typeof value === "boolean"
				? value
				: String(value);
	}
	return out;
}

/**
 * The params a notification is interpolated with. A refusal's `reason` is a
 * device token, so it is replaced by its localized sentence first
 * (`update-refusal-notice.ts`); every other notification's params pass through.
 */
function displayParams(
	notification: Pick<Notification, "key" | "params">,
	translations: unknown,
): Record<string, unknown> | undefined {
	if (notification.key !== UPDATE_REFUSED_NOTICE_KEY)
		return notification.params;
	const reasonKey = updateRefusalReasonKey(notification.params?.reason);
	return {
		...notification.params,
		reason: lookupTranslation(translations, reasonKey)?.() ?? "",
	};
}

/**
 * Resolve the display text for a notification: prefer the localized `key`
 * (interpolated with `params`), falling back to the raw `msg` when `key` is
 * absent or not present in the `translations` tree.
 */
export function resolveNotificationText(
	notification: Pick<Notification, "key" | "params" | "msg">,
	translations: unknown,
): string {
	if (notification.key) {
		const translate = lookupTranslation(translations, notification.key);
		if (translate)
			return translate(
				toInterpolationParams(displayParams(notification, translations)),
			);
	}
	return notification.msg;
}

/**
 * Project a wire {@link Notification} into a render-ready
 * {@link ActiveNotification}: resolve text against `translations` and convert
 * `duration` seconds → ms (`* 1000`).
 */
export function toActiveNotification(
	notification: Notification,
	translations: unknown,
	now: number,
): ActiveNotification {
	return {
		name: notification.name,
		type: notification.type,
		text: resolveNotificationText(notification, translations),
		...(notification.key !== undefined ? { key: notification.key } : {}),
		...(notification.params !== undefined
			? { params: notification.params }
			: {}),
		...(notification.revision !== undefined
			? { revision: notification.revision }
			: {}),
		...(notification.publisher !== undefined
			? { publisher: notification.publisher }
			: {}),
		isDismissable: notification.is_dismissable,
		isPersistent: notification.is_persistent,
		durationMs: notification.duration * 1000,
		receivedAt: now,
		arrivedLive: true,
		...(notification.action !== undefined
			? { action: notification.action }
			: {}),
	};
}

// A replay of a revision from the same process is not a new arrival.
export function activeNotificationId(
	entry: Pick<ActiveNotification, "name" | "params">,
): string {
	const attempt = entry.params?.attemptId;
	return entry.name === "stream_start_failed" && typeof attempt === "string"
		? `${entry.name}:${attempt}`
		: entry.name;
}

function fold(
	active: ReadonlyMap<string, ActiveNotification>,
	entry: ActiveNotification,
): Map<string, ActiveNotification> {
	const id = activeNotificationId(entry);
	const prior = active.get(id);
	const next = new Map(active);
	next.set(
		id,
		prior !== undefined &&
			entry.revision !== undefined &&
			prior.revision === entry.revision &&
			prior.publisher === entry.publisher
			? {
					...entry,
					receivedAt: prior.receivedAt,
					arrivedLive: prior.arrivedLive,
				}
			: entry,
	);
	return next;
}

/**
 * Fold a notification that arrived as it happened into the active map,
 * deduplicated by `name` (a repeat name replaces the prior entry rather than
 * appending). Returns a new map; the input is never mutated.
 */
export function pushNotification(
	active: ReadonlyMap<string, ActiveNotification>,
	notification: Notification,
	translations: unknown,
	now: number,
): Map<string, ActiveNotification> {
	return fold(active, toActiveNotification(notification, translations, now));
}

/**
 * Fold a notification from the replay a connection opens with: like
 * {@link pushNotification}, but an entry this page had not seen did not arrive
 * live, so its arrival is not its moment.
 */
export function replayNotification(
	active: ReadonlyMap<string, ActiveNotification>,
	notification: Notification,
	translations: unknown,
	now: number,
): Map<string, ActiveNotification> {
	return fold(active, {
		...toActiveNotification(notification, translations, now),
		arrivedLive: false,
	});
}

/**
 * Fold the whole replay a connection opens with. A full list names its
 * `publisher`: an earlier notice of that same device process which it leaves out
 * ended while this page was away. One of an earlier process stays, because a
 * restarted device has not raised its notices again yet, until it says that it knows:
 * see {@link endEarlierNotifications}.
 */
export function replayNotifications(
	active: ReadonlyMap<string, ActiveNotification>,
	standing: readonly Notification[],
	publisher: string | undefined,
	translations: unknown,
	now: number,
): Map<string, ActiveNotification> {
	const names = new Set(standing.map((notification) => notification.name));
	let next = new Map(
		[...active].filter(
			([, entry]) =>
				entry.publisher === undefined ||
				entry.publisher !== publisher ||
				names.has(entry.name),
		),
	);
	for (const notification of standing)
		next = replayNotification(next, notification, translations, now);
	return next;
}

/**
 * End what an earlier device process said about `kinds`, which are name prefixes:
 * `publisher` knows by now. What it raised as well has replaced the earlier entry.
 */
export function endEarlierNotifications(
	active: ReadonlyMap<string, ActiveNotification>,
	kinds: readonly string[],
	publisher: string,
): Map<string, ActiveNotification> {
	return new Map(
		[...active].filter(
			([, entry]) =>
				entry.publisher === publisher ||
				!kinds.some((kind) => entry.name.startsWith(kind)),
		),
	);
}

/**
 * Remove the entry named `name`. Returns a new map; the input is never mutated.
 * A no-op for an unknown name (still returns a fresh equivalent map).
 */
export function dismissNotification(
	active: ReadonlyMap<string, ActiveNotification>,
	name: string,
): Map<string, ActiveNotification> {
	const next = new Map(active);
	next.delete(name);
	return next;
}

// ============================================
// Reactive store (runes — lazily created)
// ============================================

interface NotificationStore {
	push(notification: Notification): void;
	replay(standing: readonly Notification[], publisher?: string): void;
	endEarlier(kinds: readonly string[], publisher: string): void;
	dismiss(name: string): void;
	getActive(): ActiveNotification[];
	getPersistent(): ActiveNotification[];
	clear(): void;
	destroy(): void;
}

/**
 * Filter the active list down to the *persistent* notifications (the ones the
 * dedicated panel surfaces, distinct from the transient toast stream), newest
 * first. Pure + rune-free so it is unit-testable without the Svelte runtime.
 */
export function selectPersistent(
	active: Iterable<ActiveNotification>,
): ActiveNotification[] {
	return Array.from(active)
		.filter((n) => n.isPersistent)
		.sort((a, b) => b.receivedAt - a.receivedAt);
}

/**
 * Create the reactive notification store. Uses runes, so this only ever runs
 * inside the Svelte app — never in the rune-free unit tests, which exercise the
 * pure functions above directly.
 */
function createNotificationStore(): NotificationStore {
	let active = $state.raw<Map<string, ActiveNotification>>(new Map());
	const activeList = $derived(Array.from(active.values()));
	const persistentList = $derived(selectPersistent(active.values()));

	return {
		push: (notification) => {
			active = pushNotification(active, notification, m, Date.now());
		},
		replay: (standing, publisher) => {
			active = replayNotifications(active, standing, publisher, m, Date.now());
		},
		endEarlier: (kinds, publisher) => {
			active = endEarlierNotifications(active, kinds, publisher);
		},
		dismiss: (name) => {
			active = dismissNotification(active, name);
		},
		getActive: () => activeList,
		getPersistent: () => persistentList,
		clear: () => {
			active = new Map();
		},
		destroy: () => {
			active = new Map();
		},
	};
}

// Held on `globalThis` (global-registry symbol) AND created eagerly at module
// load — two deliberate choices that together make notifications render in Vite
// dev:
//   1. globalThis/`Symbol.for`: in dev this `.svelte.ts` module is served under
//      two browser URLs ("…notifications.svelte" for `.svelte` importers like
//      LayoutToastHost vs "…notifications.svelte.ts" for `.ts`/`.svelte.ts`
//      importers like subscriptions), so it evaluates twice. The shared key gives
//      both copies ONE store, so the producer and the toast host agree.
//   2. Eager module-scope creation: the reactive `$state` must be created in
//      module scope (like `relaysState` in subscriptions.svelte.ts), NOT lazily
//      inside the first consumer's `$effect`. A `$state` first created inside the
//      toast host's effect is not tracked when a later `push` mutates it, so the
//      host runs once (empty) and never re-renders.
const STORE_KEY = Symbol.for("ceraui.notificationStore");
type GlobalWithStore = typeof globalThis & { [STORE_KEY]?: NotificationStore };

const singletonStore: NotificationStore = ((): NotificationStore => {
	const g = globalThis as GlobalWithStore;
	const existing = g[STORE_KEY] ?? createNotificationStore();
	g[STORE_KEY] = existing;
	return existing;
})();

function store(): NotificationStore {
	return singletonStore;
}

// ============================================
// Public selectors / actions
// ============================================

/** Push a notification, resolving its text now and deduping by `name`. */
export function push(notification: Notification): void {
	store().push(notification);
}

/** Take over the replay of standing notices a connection opens with. */
export function replay(
	standing: readonly Notification[],
	publisher?: string,
): void {
	store().replay(standing, publisher);
}

/** End the notices of these kinds that an earlier device process raised. */
export function endEarlier(kinds: readonly string[], publisher: string): void {
	store().endEarlier(kinds, publisher);
}

/** Dismiss the active notification with the given `name`. */
export function dismiss(name: string): void {
	store().dismiss(name);
}

/** The current ordered list of active notifications. */
export function getActive(): ActiveNotification[] {
	return store().getActive();
}

/** The persistent notifications only, newest first — drives the panel + badge. */
export function getPersistent(): ActiveNotification[] {
	return store().getPersistent();
}

/** Clear every active notification (e.g. on stream start/stop). */
export function clearNotifications(): void {
	store().clear();
}

/** Tear down the reactive store. For tests/HMR. */
export function destroyNotificationStore(): void {
	const g = globalThis as GlobalWithStore;
	g[STORE_KEY]?.destroy();
	g[STORE_KEY] = undefined;
}
