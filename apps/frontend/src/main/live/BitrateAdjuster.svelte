<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import { Minus, Plus } from '@lucide/svelte';

import LabeledSlider from '$lib/components/custom/LabeledSlider.svelte';
import { Button } from '$lib/components/ui/button';

interface Props {
	/** Live draft value (kbps) shown on the slider and stepper bounds. */
	bitrateDraft: number;
	/** Pre-formatted display string for the current draft (e.g. "6 Mbps"). */
	bitrateLabel: string;
	/** Stepper increment (kbps) — also drives the +/- aria-labels. */
	step: number;
	/** Hard clamp bounds (kbps) — disable steppers at the edges. */
	bitrateMin: number;
	bitrateMax: number;
	/** Practical slider window (kbps). */
	sliderMin: number;
	sliderMax: number;
	onStep: (delta: number) => void;
	onSliderChange: (value: number) => void;
	onSliderCommit: (value: number) => void;
	/** Show the "Adjust Bitrate" label; off in the phone sheet, whose title says it. */
	showLabel?: boolean;
}

const {
	bitrateDraft,
	bitrateLabel,
	step,
	bitrateMin,
	bitrateMax,
	sliderMin,
	sliderMax,
	onStep,
	onSliderChange,
	onSliderCommit,
	showLabel = true,
}: Props = $props();

// The slider rounds any other value itself, and reports that as the operator's move.
const sliderValue = $derived(
	Math.min(sliderMax, Math.max(sliderMin, Math.round(bitrateDraft / step) * step)),
);
</script>

<!-- Bitrate control — live hot-adjust only (T12). Mounted solely in LiveCockpit's
     Live bar, so the commit target is always the streaming setBitrate path; the
     idle max_br ceiling is owned by EncoderDialog, never this control. The bar is
     its surface, so it carries no card chrome of its own. -->

<section aria-label={m["live.adjustBitrate"]()} class="min-w-0 flex-1 space-y-1.5">
	<div class="flex items-center justify-between gap-4">
		<p class="text-sm font-medium" class:sr-only={!showLabel}>{m["live.adjustBitrate"]()}</p>
		<p
			class="font-mono text-base font-semibold tabular-nums"
			style="color: var(--status-live);"
		>
			<bdi dir="ltr">{bitrateLabel}</bdi>
		</p>
	</div>
	<div class="flex items-center gap-3">
		<Button
			aria-label="-{step} {m["units.kbps"]()}"
			class="size-11 shrink-0 rounded-lg"
			disabled={bitrateDraft <= bitrateMin}
			onclick={() => onStep(-step)}
			size="icon"
			variant="outline"
		>
			<Minus aria-hidden={true} class="h-4 w-4" />
		</Button>
		<LabeledSlider
			class="grow"
			label={m["live.adjustBitrate"]()}
			max={sliderMax}
			min={sliderMin}
			onValueChange={onSliderChange}
			onValueCommit={onSliderCommit}
			step={step}
			value={sliderValue}
			valueText={bitrateLabel}
		/>
		<Button
			aria-label="+{step} {m["units.kbps"]()}"
			class="size-11 shrink-0 rounded-lg"
			disabled={bitrateDraft >= bitrateMax}
			onclick={() => onStep(step)}
			size="icon"
			variant="outline"
		>
			<Plus aria-hidden={true} class="h-4 w-4" />
		</Button>
	</div>
</section>
