<!--
  AutomaticStartBand.svelte — the operator's Stop while the device holds an
  automatic start back (`status.automatic_start_pending`, #775).

  Nothing is live during that wait, so the idle cockpit alone offers no Stop, yet
  the device starts as soon as the wait clears. The Stop is the `streaming.stop`
  every other Stop ends in: no new command, no local "Starting..." and no claim
  that a stream is live.

  Always mounted by LiveView; it renders no control without a wait, or while a
  live stream, an unconfirmed one or a restart request already owns the Stop.
  Only the device ending the wait settles a press: a reply or a lapsed TTL alone
  keeps the control and says the wait is still reported. The outcome outlives the
  operation, which decays within seconds, until the next press or the end of the
  wait, so a later wait never opens on an older press's failure.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import { Loader2, Square, Timer } from '@lucide/svelte';

import { Button } from '$lib/components/ui/button';
import { getOperationPhase, osCommand } from '$lib/rpc/async-operation.svelte';
import { rpc } from '$lib/rpc/client';
import { getIsConnected } from '$lib/rpc/subscriptions.svelte';
import { AUTOMATIC_START_STOP, automaticWaitEpoch } from '$lib/streaming/automatic-start-stop.svelte';
import { sendSessionTransition } from '$lib/streaming/compositionWrites.svelte';

const epoch = automaticWaitEpoch();

interface Props {
	/** The device reports the wait over the current link. */
	waiting: boolean;
	/** Another Stop, or a restart request, already owns the screen. */
	superseded: boolean;
}

const { waiting, superseded }: Props = $props();

const id = $props.id();
const visible = $derived(waiting && !superseded);
const phase = $derived(getOperationPhase(AUTOMATIC_START_STOP));
const pending = $derived(phase === 'pending');
let outcome = $state<'refused' | 'unconfirmed'>();
const outcomeText = $derived(
	outcome === 'refused'
		? m['live.automaticStart.stopFailed']()
		: outcome === 'unconfirmed'
			? m['live.automaticStart.stopNotConfirmed']()
			: '',
);

$effect(() => {
	if (phase === 'failed') outcome = 'refused';
	else if (phase === 'timed_out') outcome = 'unconfirmed';
});

function handleStop() {
	if (!visible || pending || !getIsConnected() || epoch !== automaticWaitEpoch()) return;
	outcome = undefined;
	void osCommand({
		key: AUTOMATIC_START_STOP,
		rpc: () => sendSessionTransition('cancel-wait', () => rpc.streaming.stop()),
		classify: (r) =>
			r.result === 'stop_failed' ? { ok: false, reason: r.reason } : { ok: r.success },
		// The band keeps the outcome on screen; a toast would vanish while the
		// device still means to start.
		silent: true,
	});
}
</script>

<span role="status" aria-live="polite" class="sr-only" data-testid="automatic-start-status"
	>{visible ? outcomeText || m['live.automaticStart.title']() : ''}</span
>

{#if visible}
	<div
		class="border-status-info/40 bg-status-info/10 space-y-3 rounded-lg border px-4 py-3"
		data-phase={phase}
		data-testid="automatic-start-band"
	>
		<div class="flex items-start gap-2.5">
			<Timer aria-hidden="true" class="text-status-info mt-0.5 size-4 shrink-0" />
			<div class="min-w-0 space-y-0.5" id={`${id}-reason`}>
				<p class="text-sm font-medium">{m['live.automaticStart.title']()}</p>
				<p class="text-muted-foreground text-sm">{m['live.automaticStart.body']()}</p>
				{#if outcomeText}
					<p class="text-sm font-medium" data-testid="automatic-start-outcome">{outcomeText}</p>
				{/if}
			</div>
		</div>
		<Button
			aria-busy={pending}
			aria-describedby={`${id}-reason`}
			class="group min-h-[44px] w-full gap-2 sm:w-auto"
			data-testid="automatic-start-stop"
			disabled={pending}
			onclick={handleStop}
			size="lg"
			type="button"
			variant="secondary"
		>
			{#if pending}
				<Loader2 aria-hidden={true} class="size-4 animate-spin motion-reduce:animate-none" />
				{m['live.stopping']()}
			{:else}
				<Square aria-hidden={true} class="size-4" />
				{m['live.stopStream']()}
			{/if}
		</Button>
	</div>
{/if}
