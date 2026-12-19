<script lang="ts">
import { directionFor, getLocale, m } from '@ceraui/i18n/svelte';
import { holdUpdateProgress } from '@ceraui/rpc/package-progress';
import type { UpdateOutcome, UpdateProgress, UpdateState, UpdateTarget } from '@ceraui/rpc/schemas';
import WifiOffIcon from '@lucide/svelte/icons/wifi-off';
import { setContext } from 'svelte';
import { OfflinePage, PWAStatus } from '$lib/components/custom/pwa';
import { Button } from '$lib/components/ui/button';
import * as Tooltip from '$lib/components/ui/tooltip';
import UpdatingOverlay from '$lib/components/updating-overlay.svelte';
import { publishHeight } from '$lib/layout';
import { rpc } from '$lib/rpc';
import { getSessionReady } from '$lib/rpc/session-epoch.svelte';
import { getUpdateState, getUpdating } from '$lib/rpc/subscriptions.svelte';
import {
	authenticateWithToken,
	authStatusStore,
	revokePersistentToken,
} from '$lib/stores/auth-status.svelte';
import {
	deriveConnectionSurfaceUx,
	getDisconnectedSince,
	getGraceNow,
} from '$lib/stores/connection-ux.svelte';
import { getShouldShowOfflinePage } from '$lib/stores/offline-state.svelte';

import { legacyInstall } from '$lib/updates/legacy-install';
import {
	announceLegacyInstallOutcome,
	announceMissedInstallOutcome,
	announceReadOutcome,
} from '$lib/updates/legacy-install-notice';
import { CONNECTION_DROPPED, createLiveProgress } from '$lib/updates/live-progress';

import Auth from './Auth.svelte';
import DisconnectedBanner from './DisconnectedBanner.svelte';
import LayoutToastHost from './layout/LayoutToastHost.svelte';
import UpdateBanner from './layout/UpdateBanner.svelte';
import UpdateOrchestratorBadge from './layout/UpdateOrchestratorBadge.svelte';
import Main from './MainView.svelte';

let isCheckingAuthStatus = $state(true);
// Explicit terminal state for a stalled auth check: instead of silently
// blanking to the auth/loading screen when the check never resolves (offline
// device, dropped socket), we surface a calm role="status" retry surface.
let authTimedOut = $state(false);

const connectionSurfaces = $derived(
	deriveConnectionSurfaceUx(
		{ authTimedOut, disconnectedSince: getDisconnectedSince() },
		getGraceNow(),
	),
);
// One debounced verdict, owned by the store: `getShouldShowOfflinePage()` folds
// the offline-page REQUEST through the same shared grace every other
// connection-loss surface reads. This used to be re-composed here against the
// UNDEBOUNCED request, which left the other two consumers of that request
// (App's boot-shell gate, DisconnectedBanner's precedence input) reading a raw
// flag the browser `offline` event could flip instantly.
const showOfflinePage = $derived(getShouldShowOfflinePage());

// The update and connection banners stick as ONE stack below the offline bar,
// and its published height is where the header sticks, so neither the header
// nor the bar can paint over a banner or its Retry once the page scrolls.
let topBands: HTMLDivElement | undefined = $state();
$effect(() => (topBands ? publishHeight(topBands, '--top-bands-height') : undefined));

// The overlay is DERIVED from the store, never mirrored into local state by an
// `$effect`. A mirror is a second copy of the same fact that only converges
// after the render that read it, so a re-mount or a reconnect renders the idle
// layout first and pops the overlay in afterwards. Reading the getter directly
// makes the mount trigger-agnostic AND flash-free by construction — see
// `Layout.updating-overlay.test.ts`. Only a RUNNING install takes over: the
// device's terminal object (success or failure) is the last `updating` frame the
// store keeps, so mounting on it would leave a takeover nobody can dismiss.
// What this tab last showed for the running install: a stale or empty frame
// after a reconnect or a backend restart never moves it back.
let shownInstall: UpdateProgress | undefined;
// The vector that install was launched with, from the first of its frames to
// carry one; never replaced inside the run.
let watched: UpdateTarget[] | undefined;
// The run's start, from the process that started it. A frame with another is
// another run; frames of a process that recovered the unit after a restart
// carry none and continue the run this tab holds.
let watchedRun: number | undefined;
// The install this tab showed ended with no result the device reported: its
// phase is held, without a number, until the device answers the tab's question.
let unanswered = false;
// Only the answer to the latest question counts; a new run or a running frame
// makes every earlier question stale.
let question = 0;
let answers = $state(0);
const reported = (state?: UpdateState) =>
	state?.kind === 'success' || state?.kind === 'failed' || state?.kind === 'update_preflight_failed';
let liveInstall = createLiveProgress();
// A field's number is stale from a drop until the status ingestion announces
// that field delivered again; an identical frame counts, though the store keeps
// the equal value's identity.
let stale: Record<string, boolean> = {};
let deliveries = $state(0);
$effect(() => {
	const delivered = (event: Event) => {
		stale[(event as CustomEvent<string>).detail] = false;
		deliveries = deliveries + 1;
	};
	addEventListener('ceralive:progress-delivered', delivered);
	return () => removeEventListener('ceralive:progress-delivered', delivered);
});
const dropped = (field: string) => {
	deliveries;
	if (getDisconnectedSince() !== null) stale = { updating: true, update_state: true };
	return stale[field] === true;
};
setContext(CONNECTION_DROPPED, dropped);
const updatingStatus = $derived.by(() => {
	answers;
	const updating = getUpdating();
	const install = legacyInstall(updating);
	unanswered = install.kind === 'none' && shownInstall !== undefined && !reported(getUpdateState());
	if (install.kind === 'running' && install.details) {
		const { run, targets } = install.details;
		question += 1;
		if (run !== undefined && run !== watchedRun) {
			shownInstall = undefined;
			liveInstall = createLiveProgress();
			watchedRun = run;
		}
		if (!shownInstall) watched = undefined;
		watched ??= targets;
		shownInstall = holdUpdateProgress(shownInstall, install.details);
	} else if (!unanswered) {
		shownInstall = undefined;
		watched = undefined;
		watchedRun = undefined;
	}
	return liveInstall(
		shownInstall,
		typeof updating === 'object' ? updating : undefined,
		dropped('updating'),
	);
});
// This tree receives the terminal frame, so it owns the announcement, once per
// outcome (`Layout.update-terminal.test.ts`). It reads the dedicated selector,
// whose object the store keeps for an unchanged `updating`: the aggregate
// status is a new object whenever any sibling field moves (FIX-16-FRONT3 R3).
$effect(() => {
	announceLegacyInstallOutcome(getUpdating());
});
// A tab told only that the install it showed is over (it missed the result
// while CeraUI restarted) says what the device reports; otherwise it asks
// whether that install's own vector is installed, holding the phase.
let showedInstall = false;
const told = (asked: number, outcome?: UpdateOutcome) => {
	if (asked !== question || !unanswered || outcome?.kind === 'running') return;
	shownInstall = undefined;
	watched = undefined;
	watchedRun = undefined;
	answers = answers + 1;
	announceReadOutcome(outcome);
};
$effect(() => {
	// The hold and the question are settled by the same frame.
	updatingStatus;
	const kind = legacyInstall(getUpdating()).kind;
	const state = getUpdateState();
	if (kind === 'none' && showedInstall)
		if (state && reported(state)) announceMissedInstallOutcome(state);
		else {
			const asked = ++question;
			rpc.system.updateOutcome({ targets: watched ?? [] }).then(
				(outcome) => told(asked, outcome),
				() => told(asked)
			);
		}
	showedInstall = kind === 'running';
});
// Environment probes computed once (used to size the auth-check timeout).
const isMobile = /iphone|ipad|ipod|android/i.test(navigator.userAgent);
const isPWA =
	window.matchMedia('(display-mode: standalone)').matches ||
	(typeof (window.navigator as unknown as { standalone?: boolean }).standalone === 'boolean' &&
		(window.navigator as unknown as { standalone?: boolean }).standalone) ||
	document.referrer.includes('android-app://');

// Very aggressive timeout for PWA launches to prevent blank screens.
const authTimeout = isPWA ? 500 : isMobile ? 1500 : 3000;

/**
 * Kick off (or re-run) the stored-token auth check. Called once on mount and
 * again from the timed-out retry surface. Dispatches a typed `rpc.auth.login`
 * via the auth-status store's `authenticateWithToken()` — the SINGLE auth-state mutation
 * path — then handles its typed result without treating transport loss as a
 * credential rejection.
 */
function runAuthCheck() {
	authTimedOut = false;
	const auth = localStorage.getItem('auth');
	if (auth) {
		isCheckingAuthStatus = true;
		void authenticateWithToken(auth).then((attempt) => {
			switch (attempt.kind) {
				case 'ok':
					isCheckingAuthStatus = false;
					return;
				case 'rejected':
					if (localStorage.getItem('auth') === auth) localStorage.removeItem('auth');
					isCheckingAuthStatus = false;
					authStatusStore.set(false);
					return;
				case 'unreachable':
					isCheckingAuthStatus = false;
					authTimedOut = true;
					return;
				case 'cancelled':
					return;
			}
		});
	} else {
		isCheckingAuthStatus = false;
	}
}

/** Retry the auth check from the timed-out surface. */
function retryAuthCheck() {
	runAuthCheck();
}

/**
 * Escape hatch from the timed-out surface for a STALE saved credential (device
 * password changed / storage carries a dead token): Retry alone would only
 * re-loop. Mirrors the existing session-expiry credential-clear at :115 —
 * removes the stored token and drops to the password screen. Only touches
 * localStorage + local Layout state; the sole auth-mutation owner
 * (auth-status.svelte) is untouched. `removeItem` is idempotent, so this is
 * safe with no stored credential.
 */
function clearSavedSession() {
	const stored = localStorage.getItem('auth');
	localStorage.removeItem('auth');
	authTimedOut = false;
	isCheckingAuthStatus = false;
	authStatusStore.set(false);
	// Retire it on the device too, so a credential this browser is giving up on
	// does not stay valid in auth_tokens.json forever. Deliberately not awaited:
	// the local clear is the operator's actual request.
	if (stored) void revokePersistentToken(stored);
}

runAuthCheck();

// Timeout for the auth check in case we're offline: wrapped in $effect so the
// timer is cleared on unmount (no post-unmount state mutation, no leaked timer)
// and re-armed whenever a retry flips isCheckingAuthStatus back to true. On
// expiry we surface an explicit authTimedOut state instead of silently blanking.
$effect(() => {
	if (!isCheckingAuthStatus) return;
	const id = setTimeout(() => {
		if (isCheckingAuthStatus) {
			isCheckingAuthStatus = false;
			authTimedOut = true;
		}
	}, authTimeout);
	return () => clearTimeout(id);
});

// Reconnect re-authentication + safety hydrate now lives in the RPC layer
// (subscriptions.svelte `handleConnectionChange` → reconnect.ts), so it routes
// through the canonical handleMessage path and is unit-tested in isolation.

// Derived, not mirrored — same rule as `updatingStatus` above: a mirror lags the
// store by one render, which is a flash of the pre-auth shell on every re-mount.
const authStatus = $derived(authStatusStore.value);

$effect(() => {
	if (!authStatus || !getSessionReady()) return;
	const sendHeartbeat = () => {
		if (getSessionReady() && document.visibilityState === 'visible' && document.hasFocus()) {
			void rpc.ui.heartbeat().catch(() => undefined);
		}
	};
	sendHeartbeat();
	const interval = setInterval(sendHeartbeat, 30_000);
	window.addEventListener('focus', sendHeartbeat);
	document.addEventListener('visibilitychange', sendHeartbeat);
	return () => {
		clearInterval(interval);
		window.removeEventListener('focus', sendHeartbeat);
		document.removeEventListener('visibilitychange', sendHeartbeat);
	};
});

// Aggressive fallback for mobile/PWA: if we're stuck in any loading state, assume offline with NaN safety
const userAgent = navigator.userAgent || '';
const isMobileDevice = /iphone|ipad|ipod|android/i.test(userAgent);
const isPWAApp =
	(window.matchMedia?.('(display-mode: standalone)').matches) ||
	(typeof (window.navigator as unknown as { standalone?: boolean }).standalone === 'boolean' &&
		!!(window.navigator && (window.navigator as unknown as { standalone?: boolean }).standalone)) ||
	(document.referrer?.includes('android-app://'));

// Aggressive fallback for mobile/PWA to prevent blank screens: wrapped in
// $effect so the timer is cleared on unmount and re-armed on retry. On expiry
// we surface the explicit authTimedOut state rather than silently blanking.
$effect(() => {
	if (!(isMobileDevice || isPWAApp)) return;
	if (!isCheckingAuthStatus || authStatus || showOfflinePage) return;
	const fallbackTimeout = isPWAApp ? 300 : 1000; // Even more aggressive for PWA
	const id = setTimeout(() => {
		// If we're still in a loading state and no offline page is shown, time out.
		if (isCheckingAuthStatus && !authStatus && !showOfflinePage) {
			isCheckingAuthStatus = false;
			authTimedOut = true;
		}
	}, fallbackTimeout);
	return () => clearTimeout(id);
});

// Apply <html lang> and dir using runes-style effect
$effect(() => {
	// Update document language and direction for RTL support
	const active = getLocale();
	document.documentElement.lang = active;
	document.documentElement.dir = directionFor(active);
});
</script>

<Tooltip.Provider>
	{#if !authStatus && !connectionSurfaces.showAuthTimeout && !isCheckingAuthStatus}
		<!-- Stable owner through the offline presentation; only one active surface and one main landmark. -->
		<div role={showOfflinePage ? undefined : 'main'} hidden={showOfflinePage} inert={showOfflinePage} aria-hidden={showOfflinePage}>
			<Auth offline={showOfflinePage} />
		</div>
	{/if}
	{#if showOfflinePage}
		<OfflinePage />
	{:else if authStatus}
		{#if updatingStatus}
			<UpdatingOverlay details={updatingStatus}><DisconnectedBanner /></UpdatingOverlay>
		{/if}
		<div bind:this={topBands} class="bg-background sticky top-(--offline-bar-height) z-40" data-testid="top-bands">
			<UpdateBanner />
			{#if !updatingStatus}<DisconnectedBanner />{/if}
		</div>
		<UpdateOrchestratorBadge />
		<Main></Main>
	{:else if connectionSurfaces.showAuthTimeout}
		<!-- Auth check stalled (offline device / dropped socket): a calm retry
		     surface instead of a blank screen, mirroring DisconnectedBanner. -->
		<main class="flex min-h-room items-center justify-center p-4">
			<div
				class="bg-status-warning/10 border-status-warning/30 text-foreground flex max-w-sm flex-col items-center gap-3 rounded-lg border px-6 py-5 text-center text-sm backdrop-blur-sm"
				data-testid="auth-timeout"
				role="status"
			>
				<WifiOffIcon class="text-status-warning size-6 shrink-0" />
				<span class="font-medium">{m['connection.authTimedOut']()}</span>
				<div class="flex w-full flex-col items-stretch gap-2 sm:w-auto sm:flex-row sm:items-center sm:justify-center">
					<Button
						class="border-status-warning/40 text-status-warning hover:bg-status-warning/10 min-h-[44px]"
						onclick={retryAuthCheck}
						size="sm"
						variant="outline"
					>
						{m['connection.retry']()}
					</Button>
					<Button
						class="text-muted-foreground hover:text-foreground min-h-[44px]"
						data-testid="clear-saved-session"
						onclick={clearSavedSession}
						size="sm"
						variant="ghost"
					>
						{m['connection.clearSavedSession']()}
					</Button>
				</div>
			</div>
		</main>
	{:else if isCheckingAuthStatus}
		<!-- Loading state while checking auth - show a basic loading indicator -->
		<main class="flex min-h-room items-center justify-center">
			<div class="text-center">
				<div
					class="border-primary mx-auto mb-4 h-8 w-8 rounded-full border-4 border-t-transparent motion-safe:animate-spin"
					data-testid="auth-check-spinner"
				></div>
				<p class="text-muted-foreground">Loading...</p>
			</div>
		</main>
	{/if}

	<!-- PWA Status and Notifications -->
	<PWAStatus />

	<LayoutToastHost />
</Tooltip.Provider>
