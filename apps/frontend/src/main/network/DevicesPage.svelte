<script lang="ts">
import { m, resolveMessageKey } from '@ceraui/i18n/svelte';
import type { UsbDevicesWire, UsbEventsWire } from '@ceraui/rpc/schemas';
import { ChevronDown, ChevronRight, Info, Usb } from '@lucide/svelte';

import { Button } from '$lib/components/ui/button';
import { getModems } from '$lib/rpc/subscriptions.svelte';
import DeviceHistory from './DeviceHistory.svelte';
import { deviceCarriers } from './device-carriers';
import { deviceSummary } from './device-counts';
import { type DeviceRow, devicesPageModel } from './devices-model';

const { wire, events }: { wire: UsbDevicesWire | undefined; events?: UsbEventsWire | undefined } = $props();
const uid = $props.id();
const page = $derived(devicesPageModel(wire));
const carriers = $derived(wire?.status === 'ok' ? deviceCarriers(wire.nodes, getModems(true)) : undefined);
let openRows = $state<Record<string, boolean>>({});

function toggle(row: DeviceRow): void {
	openRows[row.key] = !openRows[row.key];
}

function detailsId(key: string): string {
	return `device-details-${encodeURIComponent(key)}`;
}

// Text attributes cannot contain <bdi>. Isolate just the interpolated name.
const firstStrongIsolate = String.fromCodePoint(0x2068);
const popDirectionalIsolate = String.fromCodePoint(0x2069);

function detailsLabel(name: string): string {
	return m['network.devices.details']({ device: `${firstStrongIsolate}${name}${popDirectionalIsolate}` });
}

/** Text start of a row: the port padding plus one step per level. */
function indent(depth: number): string {
	return `calc(1rem + ${depth} * var(--devices-step))`;
}

/** The tree line of a level runs through the centre of that level's dot. */
function lineAt(level: number): string {
	return `calc(1rem + ${level} * var(--devices-step) + 0.25rem - 0.5px)`;
}

function kindLabel(row: DeviceRow): string {
	if (row.title) return resolveMessageKey(row.title);
	if (row.kind === null) return '';
	return resolveMessageKey(`network.devices.kind.${row.kind}`);
}

function speedText(speed: DeviceRow['speedClass'], context: 'connected' | 'speed'): string {
	const key = speed === 'low' || speed === 'full' ? 'usb1' : speed;
	return resolveMessageKey(`network.devices.${context}.${key}`);
}
</script>

<div class="space-y-3 text-start [overflow-wrap:anywhere]" data-testid="devices-page">
	{#if page.status === 'checking'}
		<section class="bg-card rounded-xl border p-4" aria-busy="true" data-testid="devices-checking">
			<p class="text-sm font-semibold">{m['network.devices.checkingTitle']()}</p>
			<p class="text-muted-foreground text-sm">{m['network.devices.checkingReason']()}</p>
		</section>
	{:else if page.status === 'unavailable'}
		<section class="bg-card rounded-xl border p-4" data-testid="devices-unavailable">
			<p class="text-muted-foreground text-sm"><bdi>{m['network.devices.unavailable']()}</bdi></p>
		</section>
	{:else}
		<div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
			<p class="text-sm font-medium" data-testid="devices-summary" role="status">
				<bdi>{deviceSummary(page.summary, page.board !== null)}</bdi>
			</p>
			<p class="text-muted-foreground text-xs">{m['network.devices.refresh']()}</p>
		</div>
		{#if page.board === null}
			<p class="text-muted-foreground text-sm"><bdi>{m['network.devices.unmapped']()}</bdi></p>
		{:else}
			<p class="text-sm"><bdi>{page.board}</bdi></p>
		{/if}
		<section
			class="bg-card overflow-hidden rounded-xl border"
			style:--devices-step="1.25rem"
			data-testid="devices-ports"
			aria-label={m['network.devices.cardTitle']()}
		>
			<div class="flex items-center justify-between gap-2 px-4 py-3">
				<h2 class="flex items-center gap-2 text-sm font-semibold tracking-tight">
					<Usb aria-hidden="true" class="size-4" />
					{m['network.devices.cardTitle']()}
				</h2>
			</div>
			{#each page.groups as group, index (group.id)}
				{const headingId = $derived(`${uid}-port-${index}`)}
				<div class="border-t" data-testid="device-port" data-socket={group.id}>
					<div class="flex flex-wrap items-baseline gap-2 px-4 pt-3">
						<h3 id={headingId} class="text-sm font-semibold [overflow-wrap:anywhere]">
							{#if group.builtIn}
								{m['network.devices.builtIn']()}
							{:else}
								{#if group.nameKey}{resolveMessageKey(group.nameKey)} {/if}
								<bdi dir="ltr">{group.basicName}</bdi>
								{#if group.side === 'usb2'} {m['network.devices.usb2Side']()}
								{:else if group.side === 'usb3'} {m['network.devices.usb3Side']()}{/if}
							{/if}
						</h3>
						{#if group.builtIn}
							<span class="text-muted-foreground text-xs">{m['network.devices.notOnAPort']()}</span>
						{/if}
					</div>
					{#each group.rows as row (row.key)}
						{const panelId = $derived(detailsId(row.key))}
						{const open = $derived(openRows[row.key] ?? false)}
						{const toggleable = $derived(row.state !== 'empty')}
						{const carrier = $derived(carriers?.get(row.key))}
						{const kind = $derived(kindLabel(row))}
						{const side = $derived(row.side === 'usb2' ? m['network.devices.usb2Side']() : row.side === 'usb3' ? m['network.devices.usb3Side']() : '')}
						{const details = $derived(detailsLabel(row.product ?? kind) + (side ? ` · ${side}` : ''))}
						<div
							class="relative grid grid-cols-[0.5rem_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 py-2.5 pe-2"
							style:padding-inline-start={indent(row.depth)}
							data-testid={row.state === 'empty' ? 'device-empty' : 'device-row'}
							data-state={row.state}
							data-kind={row.kind ?? ''}
							data-depth={row.depth}
						>
							{#each row.guides as passes, level (level)}
								{#if passes}
									<span
										class="bg-border absolute inset-y-0 w-px"
										style:inset-inline-start={lineAt(level)}
										data-testid="device-guide"
										aria-hidden="true"
									></span>
								{/if}
							{/each}
							{#if row.depth > 0}
								<span
									class="bg-border absolute top-0 w-px {row.lastChild ? 'h-5' : 'bottom-0'}"
									style:inset-inline-start={lineAt(row.depth - 1)}
									data-testid="device-branch"
									aria-hidden="true"
								></span>
								<span
									class="bg-border absolute top-5 h-px"
									style:inset-inline-start={lineAt(row.depth - 1)}
									style:width="calc(var(--devices-step) - 0.25rem)"
									aria-hidden="true"
								></span>
							{/if}
							{#if row.hasChildren}
								<span
									class="bg-border absolute top-6 bottom-0 w-px"
									style:inset-inline-start={lineAt(row.depth)}
									aria-hidden="true"
								></span>
							{/if}
							<span class="mt-1.5 size-2 shrink-0 rounded-full {row.state === 'empty' ? 'border-muted-foreground border border-dashed' : 'bg-muted-foreground'}" aria-hidden="true"></span>
							{#if row.state === 'empty'}
								<p class="text-muted-foreground col-span-2 text-sm" data-testid="device-title">{m['network.devices.empty']()}</p>
							{:else}
								<p class="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm font-medium" data-testid="device-title" id="{panelId}-title">
									{#if row.place && (row.depth > 0 || row.scope === 'hub-port')}
										<bdi dir="ltr" class="text-muted-foreground font-mono text-xs font-normal">{row.place}</bdi>
									{/if}
									{#if side}<bdi class="text-muted-foreground text-xs font-normal">{side}</bdi>{/if}
									<span>{kind}</span>
									{#if carrier}
										<bdi>{carrier}</bdi>
									{/if}
									{#if row.product}
										<bdi class="text-muted-foreground font-normal">{row.product}</bdi>
									{/if}
								</p>
								<Button
									variant="ghost"
									size="icon"
									class="text-muted-foreground relative z-[1] -my-2.5 size-11 [&_svg]:transition-transform aria-expanded:[&_svg]:rotate-180"
									aria-expanded={open}
									aria-controls={panelId}
									aria-label={details}
									aria-describedby="{headingId} {panelId}-title"
									title={details}
									data-testid="device-details-toggle"
									onclick={() => toggle(row)}
								>
									<ChevronDown aria-hidden="true" />
								</Button>
								<p class="text-muted-foreground col-start-2 flex flex-wrap gap-x-3 gap-y-1 text-xs">
									<span>{m['network.devices.state.on']()}</span>
									<span>{speedText(row.speedClass, 'connected')}</span>
								</p>
							{/if}
							{#if row.state !== 'empty' && row.hint}
								<p class="text-muted-foreground col-span-2 col-start-2 flex items-start gap-1.5 text-sm" data-testid="device-hint">
									<Info
										aria-hidden="true"
										class="mt-0.5 size-3.5 shrink-0 text-status-warning"
									/>
									<bdi>{m['network.devices.hint.captureUsb2']()}</bdi>
								</p>
							{/if}
							{#if toggleable}
								<div id={panelId} class="col-span-2 col-start-2 pt-1 text-sm" hidden={!open} data-testid="device-details">
									<dl class="bg-muted grid grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg p-2.5 text-xs">
										{#if row.place}
											<dt class="text-muted-foreground">{m['network.devices.detail.port']()}</dt>
											<dd class="font-mono"><bdi dir="ltr">{row.place}</bdi></dd>
										{/if}
										{#if row.controller || row.portPath}
											<dt class="text-muted-foreground">{m['network.devices.detail.linux']()}</dt>
											<dd class="font-mono"><bdi dir="ltr">{row.controller ?? ''}{row.controller && row.portPath ? ' · ' : ''}{row.portPath ?? ''}</bdi></dd>
										{/if}
										<dt class="text-muted-foreground">{m['network.devices.detail.speed']()}</dt>
										<dd>{speedText(row.speedClass, 'speed')}</dd>
										{#if row.vendorId && row.productId}
											<dt class="text-muted-foreground">{m['network.devices.detail.usbId']()}</dt>
											<dd class="font-mono"><bdi dir="ltr">{row.vendorId}:{row.productId}</bdi></dd>
										{/if}
									</dl>
								</div>
							{/if}
						</div>
					{/each}
					{#if group.internals.length > 0}
						<details class="group/internals border-t" data-testid="device-internals">
							<summary
								class="text-muted-foreground focus-visible:ring-ring inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-md px-4 focus-visible:ring-2 focus-visible:outline-none"
							>
								<ChevronRight
									aria-hidden="true"
									class="size-4 shrink-0 transition-transform group-open/internals:rotate-90 rtl:-scale-x-100"
								/>
								{m['network.devices.controllers']()}
							</summary>
							{#each group.internals as row (row.key)}
								<div
									class="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 px-4 py-2.5"
									data-testid="device-internal"
								>
									<span class="bg-muted-foreground mt-1.5 size-2 shrink-0 rounded-full" aria-hidden="true"></span>
									<p class="min-w-0 text-sm font-medium">
										{kindLabel(row)}
										{#if row.product}
											<bdi class="text-muted-foreground font-normal">{row.product}</bdi>
										{/if}
									</p>
									<span class="text-muted-foreground pt-0.5 text-xs">{m['network.devices.state.on']()}</span>
									<p class="text-muted-foreground col-span-2 col-start-2 font-mono text-xs" dir="ltr">
										{row.controller ?? ''}{row.portPath ? ` · ${row.portPath}` : ''}{row.place ? ` · ${row.place}` : ''}
										{#if row.vendorId && row.productId}
											· {row.vendorId}:{row.productId}
										{/if}
									</p>
								</div>
							{/each}
						</details>
					{/if}
				</div>
			{/each}
		</section>
	{/if}
	{#if events}
		<DeviceHistory {events} />
	{/if}
</div>
