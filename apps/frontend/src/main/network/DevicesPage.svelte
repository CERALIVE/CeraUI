<script lang="ts">
import { m, resolveMessageKey } from '@ceraui/i18n/svelte';
import type { UsbDevicesWire } from '@ceraui/rpc/schemas';
import { ChevronDown, ChevronRight, Info, Usb } from '@lucide/svelte';

import { Button } from '$lib/components/ui/button';
import { deviceCountSentence } from './device-counts';
import { type DeviceRow, devicesPageModel } from './devices-model';

const { wire }: { wire: UsbDevicesWire | undefined } = $props();
const page = $derived(devicesPageModel(wire));
let openRows = $state<Record<string, boolean>>({});

function toggle(row: DeviceRow): void {
	openRows[row.key] = !openRows[row.key];
}

function detailsId(key: string): string {
	return `device-details-${encodeURIComponent(key)}`;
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

function speedText(row: DeviceRow): string {
	if (row.speedClass === 'usb3') return 'USB 3';
	if (row.speedClass === 'usb2') return 'USB 2';
	return row.speedClass;
}
</script>

<div class="space-y-3" data-testid="devices-page">
	{#if page.status === 'checking'}
		<section class="bg-card rounded-xl border p-4" aria-busy="true" data-testid="devices-checking">
			<p class="text-sm font-semibold">{m['network.devices.checkingTitle']()}</p>
			<p class="text-muted-foreground text-sm">{m['network.devices.checkingReason']()}</p>
		</section>
	{:else if page.status === 'unavailable'}
		<section class="bg-card rounded-xl border p-4" data-testid="devices-unavailable">
			<p class="text-muted-foreground text-sm">{m['network.devices.unavailable']()}</p>
		</section>
	{:else}
		<div
			class="bg-card flex items-start gap-2.5 rounded-xl border p-3"
			data-testid="devices-summary"
			role="status"
		>
			<Info aria-hidden="true" class="text-status-info mt-0.5 size-4 shrink-0" />
			<p class="text-sm">{deviceCountSentence(page.summary)}</p>
		</div>
		{#if page.board === null}
			<p class="text-muted-foreground text-sm">{m['network.devices.unmapped']()}</p>
		{:else}
			<p class="text-sm">{page.board}</p>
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
			{#each page.groups as group (group.id)}
				<div class="border-t" data-testid="device-port" data-socket={group.id}>
					<div class="flex flex-wrap items-baseline gap-2 px-4 pt-3">
						<h3 class="text-sm font-semibold [overflow-wrap:anywhere]">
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
						<div
							class="relative grid grid-cols-[0.5rem_minmax(0,1fr)_auto_auto] items-start gap-x-3 gap-y-1 py-2.5 pe-2"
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
							<span class="mt-1.5 size-2 shrink-0 rounded-full {row.state === 'empty' ? 'border-muted-foreground border border-dashed' : 'bg-status-success'}" aria-hidden="true"></span>
							{#if row.state === 'empty'}
								<p class="text-muted-foreground col-span-2 text-sm" data-testid="device-title">{m['network.devices.empty']()}</p>
							{:else}
								<p class="min-w-0 text-sm font-medium [overflow-wrap:anywhere]" data-testid="device-title">
									{#if row.slot}
										<span class="text-muted-foreground me-1.5 font-mono text-xs font-normal">{row.slot}</span>
									{/if}
									<span class="me-1.5">{kindLabel(row)}</span>
									{#if row.product}
										<span class="text-muted-foreground font-normal">{row.product}</span>
									{/if}
								</p>
								<span class="pt-0.5 text-xs font-semibold whitespace-nowrap text-status-success">{m['network.devices.state.on']()}</span>
							{/if}
							{#if toggleable}
								<Button
									variant="ghost"
									size="icon"
									class="text-muted-foreground relative z-[1] -my-2.5 size-11 [&_svg]:transition-transform aria-expanded:[&_svg]:rotate-180"
									aria-expanded={open}
									aria-controls={panelId}
									aria-label={m['network.devices.details']()}
									title={m['network.devices.details']()}
									data-testid="device-details-toggle"
									onclick={() => toggle(row)}
								>
									<ChevronDown aria-hidden="true" />
								</Button>
							{:else}
								<span aria-hidden="true"></span>
							{/if}
							{#if row.state !== 'empty' && row.scope !== 'built-in'}
								<p class="text-muted-foreground col-span-3 col-start-2 text-sm">
									{row.kind === 'hub' ? m['network.devices.reason.hub']() : m['network.devices.reason.on']()}
								</p>
							{/if}
							{#if row.state !== 'empty' && row.hint}
								<p class="text-muted-foreground col-span-3 col-start-2 flex items-start gap-1.5 text-sm" data-testid="device-hint">
									<Info
										aria-hidden="true"
										class="mt-0.5 size-3.5 shrink-0 text-status-warning"
									/>
									<span>{m['network.devices.hint.captureUsb2']()}</span>
								</p>
							{/if}
							{#if toggleable}
								<div id={panelId} class="col-span-3 col-start-2 pt-1 text-sm" hidden={!open} data-testid="device-details">
									<dl class="bg-muted grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg p-2.5 text-xs">
										<dt class="text-muted-foreground">{m['network.devices.detail.port']()}</dt>
										<dd class="font-mono [overflow-wrap:anywhere]" dir="ltr">{row.place ?? ''}</dd>
										<dt class="text-muted-foreground">{m['network.devices.detail.linux']()}</dt>
										<dd class="font-mono [overflow-wrap:anywhere]" dir="ltr">{row.controller ?? ''}{row.portPath ? ` · ${row.portPath}` : ''}</dd>
										<dt class="text-muted-foreground">{m['network.devices.detail.speed']()}</dt>
										<dd class="font-mono [overflow-wrap:anywhere]" dir="ltr">{speedText(row)}</dd>
										<dt class="text-muted-foreground">{m['network.devices.detail.usbId']()}</dt>
										<dd class="font-mono [overflow-wrap:anywhere]" dir="ltr">
											{row.vendorId && row.productId ? `${row.vendorId}:${row.productId}` : ''}
										</dd>
										{#if row.linkId}
											<dt class="text-muted-foreground">{m['network.devices.detail.link']()}</dt>
											<dd class="font-mono break-all" dir="ltr">{row.linkId}</dd>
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
									class="size-4 transition-transform group-open/internals:rotate-90"
								/>
								{m['network.devices.controllers']()}
							</summary>
							{#each group.internals as row (row.key)}
								<div
									class="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 px-4 py-2.5"
									data-testid="device-internal"
								>
									<span class="mt-1.5 size-2 shrink-0 rounded-full {row.state === 'empty' ? 'border-muted-foreground border border-dashed' : 'bg-status-success'}" aria-hidden="true"></span>
									<p class="min-w-0 text-sm font-medium">
										{kindLabel(row)}
										{#if row.product}
											<span class="text-muted-foreground font-normal">{row.product}</span>
										{/if}
									</p>
									<span class="pt-0.5 text-xs font-semibold text-status-success">{m['network.devices.state.on']()}</span>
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
</div>
