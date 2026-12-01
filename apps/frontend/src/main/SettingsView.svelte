<!--
  SettingsView.svelte — the Settings destination.

  A lightweight, grouped index of device/system/developer settings. Each entry
  opens an AppDialog (the shared dialog chrome). For Wave 1 the dialog bodies are
  placeholders ("coming soon"); Wave 2 (Tasks 25-27) replaces them with the real
  password / cloud-remote / SSH / logs / updates / power / versions content.

  One concern per dialog — never a mega-dialog.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import {
	Blocks,
	ChevronRight,
	Cloud,
	Gauge,
	Globe,
	Info,
	KeyRound,
	Languages,
	Monitor,
	Palette,
	Power,
	Radio,
	RadioTower,
	RefreshCw,
	Rocket,
	ScrollText,
	SquareTerminal,
	Usb,
} from '@lucide/svelte';
import { type Component, onDestroy, tick } from 'svelte';
import { MediaQuery } from 'svelte/reactivity';

import AsyncSwitch from '$lib/components/custom/async-switch.svelte';
import LowDiskBanner from '$lib/components/custom/LowDiskBanner.svelte';
import LocaleSelector from '$lib/components/custom/locale-selector.svelte';
import ModeToggle from '$lib/components/custom/mode-toggle.svelte';
import { AppDialog, LazyDialog, lazyDialog } from '$lib/components/dialogs';
import { Button } from '$lib/components/ui/button';
import { Skeleton } from '$lib/components/ui/skeleton';
import { osCommand } from '$lib/rpc/async-operation.svelte';
import { rpc } from '$lib/rpc/client';
import { getConfig, getKiosk, getStatus } from '$lib/rpc/subscriptions.svelte';
import {
	clearRequestedDialog,
	getRequestedDialog,
	getRequestedDialogContext,
	type LogsDialogContext,
} from '$lib/stores/dialog-request.svelte';
import { getLinkNames } from '$lib/stores/link-names.svelte';
import { currentNavigation } from '$lib/stores/navigation.svelte';
import { cn } from '$lib/utils';
import { deviceCountSentence } from './network/device-counts';
import { devicesSummary } from './network/devices-model';
import { consumeDevicesOpen, type DevicesOrigin } from './network/devices-open.svelte';

import DeviceStatsSection from './settings/DeviceStatsSection.svelte';
import PreviewEncodeSetting from './settings/PreviewEncodeSetting.svelte';
import RemoteControlStatus from './settings/RemoteControlStatus.svelte';
import { reloadApp } from './settings/reload-app';

// Every settings surface below opens as a dialog, so none of them is on the
// path to first paint — each is its own chunk, fetched on first open.
const PasswordDialog = lazyDialog(() => import('./dialogs/PasswordDialog.svelte'));
const CloudRemoteDialog = lazyDialog(() => import('./dialogs/CloudRemoteDialog.svelte'));
const NetworkIngestDialog = lazyDialog(() => import('./dialogs/NetworkIngestDialog.svelte'));
const SshDialog = lazyDialog(() => import('./dialogs/SshDialog.svelte'));
const LogsDialog = lazyDialog(() => import('./dialogs/LogsDialog.svelte'));
const UpdatesDialog = lazyDialog(() => import('./dialogs/UpdatesDialog.svelte'));
const PowerDialog = lazyDialog(() => import('./dialogs/PowerDialog.svelte'));
const VersionsDialog = lazyDialog(() => import('./dialogs/VersionsDialog.svelte'));
const DeviceHealthDialog = lazyDialog(() => import('./dialogs/DeviceHealthDialog.svelte'));
const OnDeviceDisplaySection = lazyDialog(() => import('./settings/OnDeviceDisplaySection.svelte'));
const AddonsSection = lazyDialog(() => import('./settings/AddonsSection.svelte'));
const WifiCountryDialog = lazyDialog(() => import('./dialogs/WifiCountryDialog.svelte'));
const ModemCapabilitiesDialog = lazyDialog(
	() => import('./dialogs/ModemCapabilitiesDialog.svelte'),
);
// Devices is a page, not a dialog: it replaces the index while open. The same
// registry caches its chunk and reports a slow or failed fetch.
const DevicesSubpage = lazyDialog(() => import('./settings/DevicesSubpage.svelte'));

interface Entry {
	key: string;
	title: string;
	desc: string;
	icon: Component;
	destructive?: boolean;
}

interface Group {
	id: string;
	label: string;
	entries: Entry[];
}

// The "Network ingest" entry is retitled "Sources" (test-pattern + rtmp/srt
// ingest live in one dialog). Same entry key + testids; only the copy changes.

// On-Device Display entry desc tracks the live DC-2 state for at-a-glance
// status; falls back to the static description before the first kiosk push.
const kiosk = $derived(getKiosk());
const displayDesc = $derived.by(() => {
	const state = kiosk?.state;
	switch (state) {
		case 'disabled':
			return m["settings.onDeviceDisplay.states.disabled"]();
		case 'enabled-stopped':
			return m["settings.onDeviceDisplay.states.enabledStopped"]();
		case 'enabled-running':
			return m["settings.onDeviceDisplay.states.enabledRunning"]();
		case 'enabled-failed':
			return m["settings.onDeviceDisplay.states.enabledFailed"]();
		case 'failed-no-display':
			return m["settings.onDeviceDisplay.states.failedNoDisplay"]();
		default:
			return m["settings.onDeviceDisplay.description"]();
	}
});

// Autostart streaming. The switch is pessimistic (AsyncSwitch never flips
// optimistically): `autostart` follows the authoritative config broadcast, and
// the RPC result is adopted from `applied` (the persisted value), not the
// intended one. A failed call leaves `autostart` untouched, so AsyncSwitch
// reverts to the prior position.
// Derived, never mirrored into `$state` by an `$effect`: a mirror is a second
// copy of the same fact that only converges after the render that read it, so a
// re-mount paints the stale position first. `handleAutostartChange` still
// assigns the applied value — a derived is writable, and the authoritative
// broadcast that follows re-derives it.
let autostart = $derived(getConfig()?.autostart ?? false);

// Autostart routes through the keyed async-operation machine (key 'autostart'),
// which owns the re-entry guard + in-flight `pending` phase + the single failure
// toast (the default `{success}` classifier flags a refused write; a thrown RPC
// uses `failMessage`). On any non-applied outcome we reject so the pessimistic
// AsyncSwitch reverts to the prior position; otherwise we adopt the persisted
// `applied` value.
async function handleAutostartChange(next: boolean) {
	const result = await osCommand({
		key: 'autostart',
		target: next,
		rpc: () => rpc.system.setAutostart({ autostart: next }),
		confirmOnResolve: true,
		failMessage: () => m["settings.index.autostartError"](),
	});
	// undefined → re-entry no-op, a thrown RPC, or a refused write (osCommand
	// already toasted). Reject so AsyncSwitch reverts to the prior value.
	if (!result?.success) throw new Error('autostart_failed');
	autostart = result.applied.autostart;
}

let autostartAfterUpdate = $derived(getConfig()?.autostart_after_update ?? false);

async function handleAutostartAfterUpdateChange(next: boolean) {
	const result = await osCommand({
		key: 'autostart-after-update',
		target: next,
		rpc: () => rpc.system.setAutostartAfterUpdate({ autostart_after_update: next }),
		confirmOnResolve: true,
		failMessage: () => m["settings.index.autostartError"](),
	});
	if (!result?.success) throw new Error('autostart_after_update_failed');
	autostartAfterUpdate = result.applied.autostart_after_update;
}

// Language + theme live in the header toolbar on desktop (lg+). On mobile the
// header is kept uncluttered, so they surface here in an Appearance group.
// Mobile-only (mirrors AppDialog's `(min-width: 1024px)` query / Tailwind `lg`).
const isDesktop = new MediaQuery('(min-width: 1024px)');

// Settings › Devices. Network's Devices card opens it from elsewhere; the
// origin decides where its Back leads.
// The page replaces the index, so it opens at the top and Back returns to the
// row it was opened from.
let devicesOrigin = $state<DevicesOrigin | null>(null);
let indexScroll = 0;
function openDevices(origin: DevicesOrigin): void {
	const page = document.scrollingElement;
	indexScroll = page?.scrollTop ?? 0;
	DevicesSubpage.request();
	devicesOrigin = origin;
	if (page) page.scrollTop = 0;
}
// Each row's button, by entry key, so closing Devices can hand focus back.
const entryButtons: Record<string, HTMLButtonElement | undefined> = $state({});
// `toIndex` is false when Back leaves Settings: the page it goes to takes focus.
async function closeDevices(toIndex = true): Promise<void> {
	devicesOrigin = null;
	await tick();
	const page = document.scrollingElement;
	if (page) page.scrollTop = indexScroll;
	// Back to the index lands on the Devices row.
	if (toIndex) entryButtons.devices?.focus();
}
$effect(() => {
	const origin = consumeDevicesOpen();
	if (origin !== null) openDevices(origin);
});
const devicesDesc = $derived.by(() => {
	const counts = devicesSummary(getStatus()?.usb_devices);
	return counts === null ? m['network.devices.lede']() : deviceCountSentence(counts);
});

// Logical grouping (not alphabetical): least-destructive first, power last.
const groups = $derived<Group[]>([
	{
		id: 'system',
		label: m["settings.index.groups.system"](),
		entries: [
			{ key: 'devicePassword', title: m["settings.index.devicePassword"](), desc: m["settings.index.devicePasswordDesc"](), icon: KeyRound },
			{ key: 'wifiCountry', title: m["settings.index.wifiCountry"](), desc: m["settings.index.wifiCountryDesc"](), icon: Globe },
			{
				key: 'modemCapabilities',
				title: m["settings.index.modemCapabilities"](),
				desc: m["settings.index.modemCapabilitiesDesc"](),
				icon: RadioTower,
			},
		],
	},
	{
		id: 'streaming',
		label: m["settings.index.groups.streaming"](),
		entries: [
			{ key: 'cloud', title: m["settings.index.cloudRemote"](), desc: m["settings.index.cloudRemoteDesc"](), icon: Cloud },
			{ key: 'networkIngest', title: m["settings.dialogs.sources.title"](), desc: m["settings.dialogs.sources.description"](), icon: Radio },
		],
	},
	{
		id: 'developer',
		label: m["settings.index.groups.developer"](),
		entries: [
			{ key: 'ssh', title: m["settings.index.ssh"](), desc: m["settings.index.sshDesc"](), icon: SquareTerminal },
			{ key: 'logs', title: m["settings.index.logs"](), desc: m["settings.index.logsViewerDesc"](), icon: ScrollText },
		],
	},
	{
		id: 'software',
		label: m["settings.index.groups.software"](),
		entries: [
			{ key: 'updates', title: m["settings.index.updates"](), desc: m["settings.index.updatesDesc"](), icon: RefreshCw },
			{
				key: 'addons',
				title: m["settings.index.addons"](),
				desc: m["settings.index.addonsDesc"](),
				icon: Blocks,
			},
		],
	},
	{
		id: 'display',
		label: m["settings.index.groups.display"](),
		entries: [{ key: 'onDeviceDisplay', title: m["settings.onDeviceDisplay.title"](), desc: displayDesc, icon: Monitor }],
	},
	{
		id: 'device',
		label: m["settings.index.groups.device"](),
		entries: [
			{
				key: 'deviceHealth',
				title: m["settings.index.deviceHealth"](),
				desc: m["settings.index.deviceHealthDesc"](),
				icon: Gauge,
			},
			{ key: 'devices', title: m['network.devices.open'](), desc: devicesDesc, icon: Usb },
			{ key: 'power', title: m["settings.index.power"](), desc: m["settings.index.powerDesc"](), icon: Power, destructive: true },
			{ key: 'versions', title: m["settings.index.versions"](), desc: m["settings.index.versionsDesc"](), icon: Info },
		],
	},
]);

// Real dialogs (Tasks 25-27). Each settings entry routes to its own dialog.
let passwordOpen = $state(false);
let cloudOpen = $state(false);
let networkIngestOpen = $state(false);
let sshOpen = $state(false);
let logsOpen = $state(false);
let logsContext = $state<LogsDialogContext>();
// The router notifies in the same call that changes the route: leaving Settings closes System Logs
// at once, so nothing it started applies once the route has left, before Settings unmounts.
onDestroy(
	currentNavigation.subscribe((current) => {
		if (!('settings' in current)) logsOpen = false;
	}),
);
let updatesOpen = $state(false);
let powerOpen = $state(false);
let versionsOpen = $state(false);
let deviceHealthOpen = $state(false);
let displayOpen = $state(false);
let addonsOpen = $state(false);
let wifiCountryOpen = $state(false);
let modemCapabilitiesOpen = $state(false);

// Fallback placeholder dialog for any not-yet-wired entries.
let open = $state(false);
let active = $state<Entry | null>(null);

function openEntry(entry: Entry) {
	switch (entry.key) {
		case 'devicePassword':
			passwordOpen = true;
			return;
		case 'cloud':
			cloudOpen = true;
			return;
		case 'networkIngest':
			networkIngestOpen = true;
			return;
		case 'ssh':
			sshOpen = true;
			return;
		case 'logs':
			openLogs();
			return;
		case 'updates':
			updatesOpen = true;
			return;
		case 'power':
			powerOpen = true;
			return;
		case 'versions':
			versionsOpen = true;
			return;
		case 'deviceHealth':
			deviceHealthOpen = true;
			return;
		case 'onDeviceDisplay':
			displayOpen = true;
			return;
		case 'addons':
			addonsOpen = true;
			return;
		case 'wifiCountry':
			wifiCountryOpen = true;
			return;
		case 'modemCapabilities':
			modemCapabilitiesOpen = true;
			return;
		case 'devices':
			openDevices('settings');
			return;
		default:
			active = entry;
			open = true;
	}
}

const ActiveIcon = $derived(active?.icon);

// The context says where System Logs opens; the Settings entry opens it plain.
function openLogs(context?: LogsDialogContext): void {
	logsContext = context;
	logsOpen = true;
}

// A notification tap (Todo 24) or a "View logs" action requests a dialog via the
// dialog-request bus, which has already switched the destination to Settings;
// open it here.
$effect(() => {
	const target = getRequestedDialog();
	if (target === 'updates-dialog') updatesOpen = true;
	if (target === 'logs') openLogs(getRequestedDialogContext());
	clearRequestedDialog();
});
</script>

{#snippet switchRow(
	id: string,
	Icon: Component<{ class?: string }>,
	title: string,
	desc: string,
	checked: boolean,
	onCheckedChange: (next: boolean) => Promise<void>,
)}
	<div class="flex w-full items-center gap-4 px-4 py-3.5" data-testid={id}>
		<span class="bg-secondary text-foreground grid size-9 shrink-0 place-items-center rounded-lg">
			<Icon class="size-[18px]" />
		</span>
		<span class="text-slot">
			<span class="block text-sm font-semibold">{title}</span>
			<span class="text-muted-foreground block text-xs">{desc}</span>
		</span>
		<span class="shrink-0">
			<AsyncSwitch aria-label={title} {checked} data-testid={`${id}-switch`} {onCheckedChange} />
		</span>
	</div>
{/snippet}

{#if devicesOrigin !== null}
<div class="mx-auto w-full max-w-5xl space-y-3 p-4 sm:px-6 sm:py-5" data-testid="settings-devices">
	{#if DevicesSubpage.current}
		<DevicesSubpage.current origin={devicesOrigin} onClose={closeDevices} />
	{:else if DevicesSubpage.failed}
		<section class="bg-card space-y-3 rounded-xl border p-4" role="alert" data-testid="settings-devices-failed">
			<p class="text-sm font-semibold">{m['errorBoundary.title']()}</p>
			<p class="text-muted-foreground text-sm">{m['errorBoundary.description']()}</p>
			<div class="flex flex-wrap gap-2">
				<Button variant="outline" onclick={reloadApp}>{m['errorBoundary.retry']()}</Button>
				<Button variant="ghost" onclick={() => closeDevices()}>{m['navigation.settings']()}</Button>
			</div>
		</section>
	{:else if DevicesSubpage.pending}
		<section class="space-y-3" aria-busy="true" aria-label={m['common.loading']()}>
			<Skeleton class="h-6 w-40" />
			<Skeleton class="h-24 w-full rounded-xl" />
			<Skeleton class="h-48 w-full rounded-xl" />
		</section>
	{/if}
</div>
{:else}
<div class="flex-col md:flex">
	<div class="container mx-auto max-w-3xl flex-1 space-y-8 p-4 pt-6 sm:p-8">
		<!-- Header -->
		<header class="space-y-2">
			<h1 class="text-3xl font-bold tracking-tight">{m["settings.index.title"]()}</h1>
			<p class="text-muted-foreground">{m["settings.index.description"]()}</p>
		</header>

		<!-- Grouped settings index -->
		<div class="space-y-7">
			<!-- Live device telemetry first: status at a glance, no dialog to open. -->
			<DeviceStatsSection />

			<!-- Production-readiness signal: low free space on /data points to Logs. -->
			<LowDiskBanner onViewLogs={() => openLogs({ tab: 'storage' })} />

			<!-- Mobile-only: desktop hosts language + theme in the header toolbar instead. -->
			{#if !isDesktop.current}
				<section class="space-y-2.5" data-testid="settings-appearance">
					<h2 class="text-muted-foreground px-1 text-sm font-medium">{m["settings.appearance.title"]()}</h2>
					<div class="divide-border bg-card divide-y overflow-hidden rounded-xl border">
						<div class="flex w-full flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3.5">
							<span
								class="bg-secondary text-foreground grid size-9 shrink-0 place-items-center rounded-lg"
							>
								<Languages class="size-[18px]" />
							</span>
							<span class="text-slot">
								<span class="block text-sm font-semibold">{m["settings.appearance.language"]()}</span>
								<span class="text-muted-foreground block text-xs"
									>{m["settings.appearance.languageDesc"]()}</span
								>
							</span>
							<span class="ms-auto shrink-0" data-testid="settings-locale-selector">
								<LocaleSelector />
							</span>
						</div>
						<div class="flex w-full items-center gap-4 px-4 py-3.5">
							<span
								class="bg-secondary text-foreground grid size-9 shrink-0 place-items-center rounded-lg"
							>
								<Palette class="size-[18px]" />
							</span>
							<span class="text-slot">
								<span class="block text-sm font-semibold">{m["settings.appearance.theme"]()}</span>
								<span class="text-muted-foreground block text-xs"
									>{m["settings.appearance.themeDesc"]()}</span
								>
							</span>
							<span class="shrink-0" data-testid="settings-theme-toggle">
								<ModeToggle />
							</span>
						</div>
					</div>
				</section>
			{/if}

			{#each groups as group (group.id)}
				<section class="space-y-2.5">
					<h2 class="text-muted-foreground px-1 text-sm font-medium">{group.label}</h2>
					<div class="divide-border bg-card divide-y overflow-hidden rounded-xl border">
						{#if group.id === 'streaming'}
							<RemoteControlStatus />
							{@render switchRow(
								'settings-autostart',
								Rocket,
								m["settings.index.autostart"](),
								m["settings.index.autostartDesc"](),
								autostart,
								handleAutostartChange,
							)}
							{#if autostart}
								{@render switchRow(
									'settings-autostart-after-update',
									RefreshCw,
									m["settings.index.autostartAfterUpdate"](),
									m["settings.index.autostartAfterUpdateDesc"](),
									autostartAfterUpdate,
									handleAutostartAfterUpdateChange,
								)}
							{/if}
							<PreviewEncodeSetting />
						{/if}
						<!-- Row titles and descriptions wrap instead of truncating: at 390 px a
						     one-line description cut most of them mid-sentence ("Set the password
						     used to access this d…"), and at 320 px titles lost their last word. -->
						{#each group.entries as entry (entry.key)}
							{const EntryIcon = $derived(entry.icon)}
							<button
								type="button"
								class={cn(
									'group flex w-full items-center gap-4 px-4 py-3.5 text-start transition-colors',
									'hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:ring-ring/50 focus-visible:ring-2 focus-visible:outline-none',
								)}
								data-testid={`settings-entry-${entry.key}`}
								bind:this={entryButtons[entry.key]}
								onclick={() => openEntry(entry)}
							>
								<span
									class={cn(
										'grid size-9 shrink-0 place-items-center rounded-lg',
										entry.destructive
											? 'bg-destructive/10 text-destructive'
											: 'bg-secondary text-foreground',
									)}
								>
									<EntryIcon class="size-[18px]" />
								</span>
								<span class="text-slot">
									<span class="block text-sm font-semibold">{entry.title}</span>
									<span class="text-muted-foreground block text-xs">{entry.desc}</span>
								</span>
								{#if entry.destructive}
									<span
										class="bg-destructive text-destructive-foreground grid size-7 shrink-0 place-items-center rounded-md transition-transform group-hover:scale-105"
									>
										<Power class="size-4" />
									</span>
								{:else}
									<ChevronRight
										class="text-muted-foreground/70 size-4 shrink-0 transition-transform group-hover:translate-x-0.5 rtl:-scale-x-100"
									/>
								{/if}
							</button>
						{/each}
					</div>
				</section>
			{/each}
		</div>
	</div>
</div>
{/if}

<!-- Shared, reused dialog: title/description/icon driven by the active entry. -->
<AppDialog
	bind:open
	destructive={active?.destructive ?? false}
	description={active?.desc ?? ''}
	icon={ActiveIcon}
	title={active?.title ?? ''}
>
	<div class="flex flex-col items-start gap-3 py-2">
		<span class="bg-secondary text-muted-foreground grid size-10 place-items-center rounded-lg">
			<Info class="size-5" />
		</span>
		<div class="space-y-1">
			<p class="text-sm font-semibold">{m["settings.index.comingSoon"]()}</p>
			<p class="text-muted-foreground text-sm">{m["settings.index.comingSoonBody"]()}</p>
		</div>
	</div>
</AppDialog>

<!-- Wired settings dialogs (Tasks 25-27) — each in its own chunk -->
<LazyDialog dialog={PasswordDialog} bind:open={passwordOpen} />
<LazyDialog dialog={CloudRemoteDialog} bind:open={cloudOpen} />
<LazyDialog dialog={NetworkIngestDialog} bind:open={networkIngestOpen} />
<LazyDialog dialog={SshDialog} bind:open={sshOpen} />
<LazyDialog context={logsContext} dialog={LogsDialog} bind:open={logsOpen} />
<LazyDialog dialog={UpdatesDialog} bind:open={updatesOpen} wifiRadioLabel={(ifname: string) => getLinkNames().wifiRadioLabel?.(ifname)} />
<LazyDialog dialog={PowerDialog} bind:open={powerOpen} />
<LazyDialog dialog={VersionsDialog} bind:open={versionsOpen} />
<LazyDialog dialog={DeviceHealthDialog} bind:open={deviceHealthOpen} />
<LazyDialog dialog={OnDeviceDisplaySection} bind:open={displayOpen} />
<LazyDialog dialog={AddonsSection} bind:open={addonsOpen} />
<LazyDialog dialog={WifiCountryDialog} bind:open={wifiCountryOpen} />
<LazyDialog dialog={ModemCapabilitiesDialog} bind:open={modemCapabilitiesOpen} />
