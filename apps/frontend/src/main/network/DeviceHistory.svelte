<script lang="ts">
import { getLocale, m, resolveMessageKey } from '@ceraui/i18n/svelte';
import type { UsbEventsWire } from '@ceraui/rpc/schemas';
import { Button } from '$lib/components/ui/button';
import { copyToClipboard } from '$lib/helpers/clipboard';

const { events }: { events: UsbEventsWire } = $props();
const uid = $props.id();
const clock = $derived(new Intl.DateTimeFormat(getLocale(), { dateStyle: 'short', timeStyle: 'medium' }));
const rows = $derived(events.rows.map(row => {
	const time = new Date(row.at);
	const change = resolveMessageKey(`network.devices.history.${row.reason}`);
	const [speed, ...previous] = row.speeds.map(rate => `${rate} Mb/s`);
	const earlier = previous.length ? m['network.devices.history.earlier']() : '';
	const kind = resolveMessageKey(`network.devices.kind.${row.kind}`);
	const name = row.nameKey ? resolveMessageKey(row.nameKey) : '';
	const side = row.side ? resolveMessageKey(`network.devices.${row.side}Side`) : '';
	return {
		key: `${row.socketKey}:${row.reason}:${row.kind}`,
		iso: time.toISOString(), last: clock.format(time),
		change, speed, earlier, previous: previous.join(', '), kind, name, port: row.basicName, side, count: `×${row.count}`,
	};
}));

const since = $derived(m['network.devices.history.since']());
const warning = $derived(events.live ? '' : m['network.devices.history.inactive']());
const text = $derived([since, warning, ...rows.map(row =>
	[row.last, row.change, row.kind, row.count, row.speed, [row.earlier, row.previous].filter(Boolean).join(' '), row.name, row.port, row.side].filter(Boolean).join(' · ')
)].filter(Boolean).join('\n'));
let copying = $state(false);
let result = $state<{ text: string; ok: boolean }>();

async function copy() {
	const snapshot = text;
	copying = true;
	result = { text: snapshot, ok: await copyToClipboard(snapshot) };
	copying = false;
}
</script>

<section class="bg-card rounded-xl border text-sm" aria-labelledby={uid}>
	<div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
		<div>
			<h2 id={uid} class="font-semibold tracking-tight">{m['network.devices.history.title']()}</h2>
			<p class="text-muted-foreground text-xs">{since}</p>
		</div>
		{#if rows.length}
			<Button variant="outline" class="min-h-11 h-auto max-w-full whitespace-normal" onclick={copy} disabled={copying}>
				{m['network.devices.history.copy']()}
			</Button>
		{/if}
	</div>
	<div role="status" class="px-4 empty:hidden pb-3">
		{#if result?.text === text}
			{result.ok ? m['network.devices.history.copied']() : m['network.devices.history.failed']()}
		{/if}
	</div>
	{#if warning}<p class="px-4 pb-3">{warning}</p>{/if}
	{#if rows.length}
		<ol data-testid="device-events">
			{#each rows as row (row.key)}
				<li class="space-y-1 border-t px-4 py-3" data-testid="device-event">
					<div class="flex flex-wrap items-baseline gap-x-2 font-medium">
						<span>{row.change}</span>
						<span>{row.kind}</span>
						<bdi dir="ltr" class="tabular-nums">{row.count}</bdi>
						{#if row.speed}<bdi dir="ltr">{row.speed}</bdi>{/if}
						{#if row.previous}<span class="text-muted-foreground">{row.earlier} <bdi dir="ltr">{row.previous}</bdi></span>{/if}
					</div>
					<div class="text-muted-foreground flex flex-wrap justify-between gap-x-3 text-xs">
						<span>{row.name} <bdi dir="ltr">{row.port}</bdi> {row.side}</span>
						<time class="tabular-nums" datetime={row.iso}>{row.last}</time>
					</div>
				</li>
			{/each}
		</ol>
	{:else}
		<p class="text-muted-foreground border-t px-4 py-3">{m['network.devices.history.empty']()}</p>
	{/if}
</section>
