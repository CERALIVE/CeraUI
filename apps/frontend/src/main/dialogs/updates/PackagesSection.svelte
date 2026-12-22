<!--
  PackagesSection.svelte — the package update controls (Task 26),
  extracted from UpdatesDialog; the summary is `PackagesSummary.svelte`.

  Install is destructive: it routes through a confirmation AppDialog before
  calling the surface's capability-selected package action. While an update runs, a progress indicator
  replaces the install action; the full-screen overlay (Layout, off
  `status.updating`) shows the phase and the percentage APT reports for it.

  Every conclusion is the device's (round-3 review C, C3-4): the start runs
  through the same action machine as the orchestrator controls (action
  `packages`). A `{ success: false }` reply is "didn't start" with the device's
  reason; a lost reply is "Outcome not confirmed" until a CHANGE of the update
  state settles it; a start the device ACCEPTED and then never reported
  progress for says exactly that, and never that nothing was installed.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import { holdUpdateProgress } from '@ceraui/rpc/package-progress';
import type { UpdateCheckClockSummary, UpdateProgress, UpdateTransportSummary } from '@ceraui/rpc/schemas';
import { AlertTriangle, Download, RefreshCw } from '@lucide/svelte';
import { getContext, untrack } from 'svelte';

import { AppDialog } from '$lib/components/dialogs';
import { Button } from '$lib/components/ui/button';
import { Progress } from '$lib/components/ui/progress';
import { confirmOperation, getOperationPhase } from '$lib/rpc/async-operation.svelte';
import { rpc } from '$lib/rpc/client';
import { NotSentError } from '$lib/rpc/rpc-error';
import { getUpdateState } from '$lib/rpc/subscriptions.svelte';
import { actionableCountOf, availableOf, checkedAtOf } from '$lib/updates/legacy-packages';
import { CONNECTION_DROPPED, createLiveProgress } from '$lib/updates/live-progress';
import type { UpdateSurface } from '$lib/updates/update-surface.svelte';

import ActionOutcomeBand from './ActionOutcomeBand.svelte';
import PackagesSummary from './PackagesSummary.svelte';

interface Props {
	combined?: boolean;
	surface: Pick<UpdateSurface, 'capabilitiesReady' | 'packagesReady' | 'packagesOutcome' | 'installPackages' | 'observeLegacy' | 'pending'>;
	clock?: UpdateCheckClockSummary;
	autoEnabled?: boolean;
	aptTransport?: UpdateTransportSummary;
	wifiRadioLabel?: ((ifname: string) => string | undefined) | undefined;
}

let { surface, clock, autoEnabled, aptTransport, wifiRadioLabel, combined = false }: Props = $props();

const updateState = $derived(getUpdateState());
const actionableCount = $derived(actionableCountOf(availableOf(updateState)));
const failed = $derived(updateState?.kind === 'failed');
const succeeded = $derived(updateState?.kind === 'success');
const preflightFailed = $derived(updateState?.kind === 'update_preflight_failed');
const lastCheckedAt = $derived(checkedAtOf(updateState));
// What this dialog last showed for the running install; a stale frame never moves it back.
// `inProgress` reads it on every state, so the hold also ends with the run.
let shownProgress: UpdateProgress | undefined;
let shownRun: number | undefined;
let liveProgress = createLiveProgress();
// Outside the layout (a test mount) the connection counts as up.
const connectionDropped = getContext<((field: string) => boolean) | undefined>(CONNECTION_DROPPED);
const progress = $derived.by(() => {
	const frame =
		updateState?.kind === 'downloading' || updateState?.kind === 'installing' ? updateState.progress : undefined;
	// A retry can arrive without the prior result. Recovered units omit run.
	if (frame?.run !== undefined && frame.run !== shownRun) {
		shownProgress = undefined;
		liveProgress = createLiveProgress();
		shownRun = frame.run;
	}
	if (!frame) shownRun = undefined;
	shownProgress = frame ? holdUpdateProgress(shownProgress, frame) : undefined;
	return liveProgress(shownProgress, frame, connectionDropped?.('update_state') ?? false);
});
const inProgress = $derived(progress !== undefined);
// APT restarts its percentage for the install, so the phase names which one it is.
const progressPercent = $derived(progress?.percent);
const phaseLabel = $derived(
	progress && (progress.unpacking > 0 || progress.setting_up > 0)
		? m['updatingOverlay.installing']()
		: progress && progress.downloading > 0
			? m['updatingOverlay.downloading']()
			: m['updatingOverlay.preparingOrDownloading']()
);

let confirmOpen = $state(false);

// `update` covers the start-dispatch window: pending from the dispatch until the
// first in-progress state confirms it, or the valve lapses.
const starting = $derived(getOperationPhase('update') === 'pending' || surface.pending('install'));

// Every legacy state the device pushes is evidence; only a CHANGE counts.
$effect(() => {
	const kind = updateState?.kind;
	untrack(() => surface.observeLegacy(kind));
});

const outcome = $derived(surface.packagesOutcome);
// A newer update state supersedes the last start's band.
const superseded = $derived(inProgress || failed || succeeded || preflightFailed);

// "Accepted, never reported progress" needs an ACCEPTED reply (the derived
// below): the valve also lapses while a reply is still on the wire, which
// proves nothing. The lapse is latched per call, because its phase decays a
// few seconds later.
let stalledCall = $state<number | undefined>();
$effect(() => {
	if (outcome !== undefined && getOperationPhase('update') === 'timed_out') stalledCall = outcome.call;
});
const stalled = $derived(!superseded && outcome?.state === 'accepted' && outcome.call === stalledCall);
const refused = $derived(!superseded && outcome?.state === 'refused' ? outcome : undefined);
const unconfirmed = $derived(!superseded && outcome?.state === 'unconfirmed' ? outcome : undefined);

function startRefusalCopy(reason: string | undefined): string {
	switch (reason) {
		case 'updates_disabled':
			return m["general.updateReasonDisabled"]();
		case 'streaming':
			return m["general.updateReasonStreamingUnconfirmed"]();
		case 'already_updating':
			return m["general.updateReasonAlreadyUpdating"]();
		case 'check_unavailable':
			return m["general.updateReasonCheckUnavailable"]();
		case 'repair_pending':
			return m["settings.updates.spareCopyUnfinished"]();
		case 'not_connected':
			return m["settings.updates.refusal.notConnected"]();
		default:
			return m["general.updateReasonUnknown"]();
	}
}

// A fast preflight refusal can replace progress before the browser paints it.
$effect(() => {
	if (getOperationPhase('update') !== 'pending') return;
	if (inProgress || preflightFailed) confirmOperation('update');
});

// A check the device declined to run at all — separate from `check_failed`,
// which is a check that ran and could not reach a verdict.
let checkRefusal = $state<string | undefined>();

const checkRefusalMessage = $derived.by(() => {
	if (checkRefusal === undefined) return undefined;
	switch (checkRefusal) {
		case 'updates_disabled':
			return m["general.updateReasonDisabled"]();
		case 'check_unavailable':
			return m["general.updateCheckReasonBusy"]();
		case 'not_connected':
			return m["settings.updates.refusal.notConnected"]();
		default:
			return m["general.updateReasonUnknown"]();
	}
});

let checking = $state(false);
const checkBlocked = $derived(checking || surface.pending('check'));
let checkAttempt = 0;
let checkTimeout: ReturnType<typeof setTimeout> | undefined;
let checkedAtOnDispatch = $state<number | undefined>();

function stopChecking(): void {
	checking = false;
	clearTimeout(checkTimeout);
}

// The shared check starts with packages. An older package reply must not
// put its refusal back after that new attempt.
$effect(() => {
	if (surface.pending('check')) {
		checkAttempt++;
		checkRefusal = undefined;
		stopChecking();
	}
});

async function doCheck() {
	if (checkBlocked || inProgress) return;
	const attempt = ++checkAttempt;
	checkRefusal = undefined;
	checkedAtOnDispatch = lastCheckedAt;
	checking = true;
	clearTimeout(checkTimeout);
	checkTimeout = setTimeout(() => {
		checking = false;
	}, 30_000);
	let res: { success: boolean; error?: string };
	try {
		res = await rpc.system.checkForUpdates();
	} catch (error) {
		// Only a request never sent proves the check did not run; a lost reply
		// leaves the spinner to the device's completed-check stamp.
		if (attempt === checkAttempt && error instanceof NotSentError) {
			stopChecking();
			checkRefusal = 'not_connected';
		}
		return;
	}
	if (attempt === checkAttempt && !res.success) {
		stopChecking();
		checkRefusal = res.error ?? 'unknown';
	}
}

// The device confirms a COMPLETED check by stamping a new `checked_at`:
// `available` outranks `checking`, so a device that already knows about an
// update never publishes a `checking` frame at all.
$effect(() => {
	if (!checking) return;
	if (lastCheckedAt !== undefined && lastCheckedAt !== checkedAtOnDispatch) stopChecking();
});

$effect(() => () => clearTimeout(checkTimeout));
</script>

<section aria-labelledby="updates-packages-heading" class="space-y-2" data-testid="updates-packages">
	<div class="flex flex-wrap items-center justify-between gap-2">
		<h3 class="font-semibold" id="updates-packages-heading">{m['settings.updates.packages.title']()}</h3>
		{#if combined && !inProgress && !starting && !failed && !preflightFailed}
			<Button
				aria-busy={checking}
				class="text-muted-foreground min-h-11 gap-2 px-2 text-sm"
				disabled={checkBlocked}
				onclick={doCheck}
				variant="ghost"
			>
				<RefreshCw aria-hidden="true" class="size-4 {checking ? 'motion-safe:animate-spin' : ''}" />
				{checking ? m['general.checkingForUpdates']() : m['settings.updates.packages.check']()}
			</Button>
		{/if}
	</div>
	<PackagesSummary {aptTransport} {clock} {autoEnabled} {checking} {updateState} {wifiRadioLabel} />

	{#if inProgress}
		<div class="space-y-2" aria-live="polite">
			<div class="flex items-center gap-2 text-sm font-medium">
				<RefreshCw class="text-primary size-4 motion-safe:animate-spin" />
				{m["settings.dialogs.updating"]()}
			</div>
			<p class="text-muted-foreground text-sm" data-testid="update-package-phase">
				{phaseLabel}{progressPercent === undefined ? '' : ` · ${progressPercent}%`}
			</p>
			<Progress
				class="package-update-progress"
				aria-label={m["updatingOverlay.progress"]()}
				aria-valuetext={progressPercent === undefined ? undefined : `${progressPercent}%`}
				max={100}
				value={progressPercent ?? null}
			/>
		</div>
	{:else if starting}
		<div class="flex items-center gap-2 text-sm font-medium" aria-live="polite">
			<RefreshCw class="text-primary size-4 motion-safe:animate-spin" />
			{m["network.os.applying"]()}
		</div>
	{:else}
		<!-- A start the device refused, or accepted and then never reported, leaves
		     a standing explanation; a start nobody can confirm says so. -->
		{#if refused || stalled}
			<div
				class="border-status-warning/60 bg-status-warning/10 flex items-start gap-2 rounded-lg border p-3"
				data-testid="update-start-refused"
				role="status"
			>
				<AlertTriangle class="text-status-warning mt-0.5 size-4 shrink-0" />
				<div class="min-w-0 space-y-0.5">
					<p class="text-sm font-medium break-words">
						{stalled ? m["general.updateAcceptedNoProgress"]() : m["general.updateStartRefused"]()}
					</p>
					{#if refused}
						<p class="text-muted-foreground text-sm break-words" data-testid="update-start-refused-reason">
							{startRefusalCopy(refused.reason)}
						</p>
					{/if}
				</div>
			</div>
		{:else if unconfirmed}
			<ActionOutcomeBand
				cause={unconfirmed.cause}
				label={m["general.updateButton"]()}
				refusal={undefined}
				unconfirmed="packages"
			/>
		{/if}

		{#if checkRefusal}
			<div
				class="border-status-warning/60 bg-status-warning/10 flex items-start gap-2 rounded-lg border p-3"
				data-testid="update-check-refused"
				role="status"
			>
				<AlertTriangle class="text-status-warning mt-0.5 size-4 shrink-0" />
				<div class="min-w-0 space-y-0.5">
					<p class="text-sm font-medium">{m["general.updateCheckRefused"]()}</p>
					{#if checkRefusalMessage}
						<p class="text-muted-foreground text-sm break-words" data-testid="update-check-refused-reason">
							{checkRefusalMessage}
						</p>
					{/if}
				</div>
			</div>
		{/if}

		{#if failed || preflightFailed}
			<Button
				aria-busy={checking}
				class="w-full gap-2"
				data-testid="update-retry"
				disabled={checkBlocked}
				onclick={doCheck}
				variant="outline"
			>
				<RefreshCw class="size-4 {checking ? 'motion-safe:animate-spin' : ''}" />
				{m["general.retryUpdateCheck"]()}
			</Button>
		{:else}
			{#if actionableCount > 0}
				<Button class="w-full gap-2" data-testid="update-install" disabled={!surface.packagesReady} onclick={() => (confirmOpen = true)} variant={surface.packagesReady ? 'default' : 'secondary'}>
					<Download class="size-4" />
					{m["general.updateButton"]()}
					<span aria-hidden="true" class="opacity-50">·</span>
					<span>
						{actionableCount}
						{actionableCount === 1 ? m["general.package"]() : m["general.packages"]()}
					</span>
				</Button>
			{/if}
			{#if !combined}
				<Button aria-busy={checking} class="w-full gap-2" disabled={checkBlocked || !surface.capabilitiesReady} onclick={doCheck} variant="outline">
					<RefreshCw aria-hidden="true" class="size-4 {checking ? 'motion-safe:animate-spin' : ''}" />
					{checking ? m["general.checkingForUpdates"]() : m["general.checkForUpdates"]()}
				</Button>
			{/if}
		{/if}
	{/if}
</section>

<!-- Destructive confirmation: installing interrupts streaming and reboots services. -->
<AppDialog
	bind:open={confirmOpen}
	destructive
	onPrimary={() => void surface.installPackages()}
	primaryDisabled={!surface.packagesReady}
	primaryLabel={m["general.updateButton"]()}
	title={m["general.areYouSure"]()}
>
	<p class="text-muted-foreground text-sm leading-relaxed">{m["general.updateConfirmation"]()}</p>
</AppDialog>
