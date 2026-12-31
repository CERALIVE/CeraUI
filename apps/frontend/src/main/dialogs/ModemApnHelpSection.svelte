<!--
  ModemApnHelpSection.svelte: optional help when a SIM has no working mobile data.

  Read-only advice. Opening it asks the device ONCE for a published provider
  example; nothing here writes, retries, or reaches the form above it. The steps
  never wait for that answer, and a missing, late or failed one leaves them
  standing.

  An answer belongs to one opening, and to the SIM it was asked for. It may be
  asked for, shown or accepted only while `exampleAllowed` holds. Losing that
  withdraws it, and `lookup` keeps a reply already on its way from bringing it
  back. A lost connection stays the reason given until help is opened again,
  because nobody has asked since.

  The dialog owns `open`, because turning a phone rebuilds everything inside it.
  A section rebuilt while open asks again. Closing the dialog closes this too.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import type { Modem, ModemApnHelpOutput } from '@ceraui/rpc/schemas';
import { onMount } from 'svelte';

import CollapsibleSection from '$lib/components/custom/CollapsibleSection.svelte';
import { loadWithinBound } from '$lib/modem/async-surface';
import { deriveSim } from '$lib/modem/sections';
import { rpc } from '$lib/rpc';
import { getIsConnected } from '$lib/rpc/subscriptions.svelte';

import { simIccid } from './modem-detail';

interface Props {
	open: boolean;
	modem: Modem;
	deviceId: string | number;
	/** False once the SIM or modem this dialog was opened on has changed. */
	sameModem: boolean;
	/** Automatic APN is on and can be switched off, so the steps say to. */
	automaticApn: boolean;
}

let {
	open = $bindable(),
	modem,
	deviceId,
	sameModem,
	automaticApn,
}: Props = $props();

let answer = $state.raw<ModemApnHelpOutput | undefined>(undefined);
let looking = $state(false);
let connectionLost = $state(false);
let lookup = 0;

const simConfirmed = $derived(
	deriveSim(modem).presence === 'present' && simIccid(modem.iccid) !== undefined,
);
const exampleAllowed = $derived(
	open && sameModem && simConfirmed && getIsConnected(),
);
const example = $derived(answer?.kind === 'example' ? answer : undefined);
const loginMissing = $derived(
	example !== undefined &&
		(example.providerUsername === undefined || example.providerPassword === undefined),
);
const planText = $derived.by(() => {
	switch (example?.plan) {
		case 'prepaid':
			return m['network.modem.apnHelp.plan.prepaid']();
		case 'postpaid':
			return m['network.modem.apnHelp.plan.postpaid']();
		case 'both':
			return m['network.modem.apnHelp.plan.both']();
		default:
			return undefined;
	}
});
const statusText = $derived.by(() => {
	if (!open) return '';
	if (connectionLost) return m['network.modem.apnHelp.connectionLost']();
	if (looking) return m['network.modem.apnHelp.looking']();
	return example
		? m['network.modem.apnHelp.exampleTitle']()
		: m['network.modem.apnHelp.none']();
});

function withdraw(): void {
	lookup += 1;
	looking = false;
	answer = undefined;
}

$effect(() => {
	if (!exampleAllowed) withdraw();
});
$effect(() => {
	if (!getIsConnected()) connectionLost = true;
});
onMount(() => void findExample());

async function findExample(): Promise<void> {
	if (!exampleAllowed) return;
	const asked = ++lookup;
	looking = true;
	const outcome = await loadWithinBound('getApnHelp', () =>
		rpc.modems.getApnHelp({ device: Number(deviceId) }),
	);
	if (asked !== lookup || !exampleAllowed) return;
	looking = false;
	answer = outcome.phase === 'loaded' ? outcome.value : undefined;
}

function setOpen(next: boolean): void {
	open = next;
	connectionLost = !getIsConnected();
	if (next) void findExample();
}
</script>

{#snippet published(label: string, value: string, testid: string)}
	<dt class="text-muted-foreground">{label}</dt>
	<dd class="min-w-0">
		<bdi class="font-mono break-all select-all" data-testid={testid} dir="ltr">{value}</bdi>
	</dd>
{/snippet}

<CollapsibleSection
	bodyId="modem-apn-help-body"
	class="bg-transparent"
	testid="modem-apn-help"
	title={m['network.modem.apnHelp.title']()}
	wrapTitle
	toggleTestid="modem-apn-help-toggle"
	bind:open={() => open, setOpen}
>
	<div class="space-y-3 text-xs leading-relaxed">
		<p class="text-muted-foreground">{m['network.modem.apnHelp.intro']()}</p>
		<ol class="list-decimal space-y-1 ps-4" data-testid="modem-apn-help-steps">
			<li>{m['network.modem.apnHelp.stepAsk']()}</li>
			{#if automaticApn}
				<li>{m['network.modem.apnHelp.stepTurnOffAuto']()}</li>
			{/if}
			<li>{m['network.modem.apnHelp.stepEnter']()}</li>
		</ol>

		<div class="space-y-2 border-t pt-3">
			<!-- One region for every state, mounted while the section is still
			     closed, so the answer is announced instead of appearing silently. -->
			<p
				aria-live="polite"
				class={example ? 'font-medium' : 'text-muted-foreground'}
				data-testid="modem-apn-help-status"
				role="status"
			>
				{statusText}
			</p>

			{#if example}
				<div class="space-y-2" data-testid="modem-apn-help-example">
					<dl class="bg-muted/40 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg border p-3">
						{@render published(m['network.modem.apn'](), example.apn, 'modem-apn-help-apn')}
						{#if example.providerUsername !== undefined}
							{@render published(
								m['network.modem.username'](),
								example.providerUsername,
								'modem-apn-help-username',
							)}
						{/if}
						{#if example.providerPassword !== undefined}
							{@render published(
								m['network.modem.password'](),
								example.providerPassword,
								'modem-apn-help-password',
							)}
						{/if}
					</dl>
					{#if planText}
						<p data-testid="modem-apn-help-plan">{planText}</p>
					{/if}
					<p class="text-muted-foreground">{m['network.modem.apnHelp.exampleNote']()}</p>
					{#if loginMissing}
						<p class="text-muted-foreground" data-testid="modem-apn-help-missing-login">
							{m['network.modem.apnHelp.missingLogin']()}
						</p>
					{/if}
				</div>
			{/if}
		</div>
	</div>
</CollapsibleSection>
