<!--
  HealthTraceField.svelte — the strip-chart recorder.

  A ground-station pen recorder: every signal traced on ONE shared wall-clock time
  axis whose right edge is *now*. A feed that stops does not freeze — it visibly
  falls behind the playhead and leaves a widening void, so staleness is a
  geometric fact rather than a badge bolted onto a number.

  Hand-rolled SVG, matching `ingest-link-view.ts`'s conventions: fixed user-space
  `viewBox`, `preserveAspectRatio="none"`, `vector-effect="non-scaling-stroke"` on
  every stroke. No chart library.

  Why the text is HTML and not `<text>`
  -------------------------------------
  `preserveAspectRatio="none"` distorts x, which is exactly what makes a narrow
  paper roll read correctly — and exactly what would squash a printed label. The
  element's pixel height is set to the viewBox height, so **y maps 1:1** while
  only x stretches; labels are therefore positioned with `top: <y>px` and
  `left: <x/W>%` over the SVG, staying crisp and translatable.

  Motion — one mechanism, and it conveys state
  --------------------------------------------
  The geometry uses the health clock's latest tick. Between ticks, advance only
  the trace group's transform by the elapsed wall time from that same tick.
  Rebasing the geometry and transform together keeps existing samples in place
  even when a tick runs late. The ruler and lane labels do not move.

  A pen lift never eases in. A gap appears at full contrast, instantly, on the
  frame it is known: softening an absence is the visual form of the lie this
  panel exists to prevent.
-->
<script module lang="ts">
import type { LaneDomain, TraceSample } from './health-trace-view';

export interface RenderLane {
	id: string;
	/** Printed channel name, the way a recorder prints it on the paper. */
	label: string;
	samples: readonly TraceSample[];
	domain: LaneDomain | 'auto';
	gapMs: number;
	bucketMs?: number;
	autoMinCeiling?: number;
	/** Aging / no-reading — swaps this lane's stroke to the warning token. */
	degraded: boolean;
	/** Formats a domain-space value for the printed scale. */
	formatScale: (value: number) => string;
}
</script>

<script lang="ts">
import { MediaQuery } from 'svelte/reactivity';

import { cn } from '$lib/utils';

import {
	axisTicks,
	COMPACT_GEOMETRY,
	createLaneViewCache,
	DESKTOP_GEOMETRY,
	projectX,
	rulerTop,
	TRACE_W,
	traceHeight,
} from './health-trace-view';

interface Props {
	lanes: RenderLane[];
	/** Wall-clock now — the right edge. Advanced by the 1 s health clock. */
	now: number;
	/** Kiosk / narrow layout: shorter lanes, sparser ruler. Never fewer lanes. */
	compact?: boolean;
	/** E-ink / mono profile — freeze all motion. */
	frozen?: boolean;
	/** Accessible summary; the SVG's internal geometry is aria-hidden. */
	ariaLabel: string;
	/** Shown over an empty ruled grid before the first reading arrives. */
	waitingLabel: string;
	axisNowLabel: string;
	axisMinutesAgo: (minutes: number) => string;
	class?: string;
}

let {
	lanes,
	now,
	compact = false,
	frozen = false,
	ariaLabel,
	waitingLabel,
	axisNowLabel,
	axisMinutesAgo,
	class: className,
}: Props = $props();

const geometry = $derived(compact ? COMPACT_GEOMETRY : DESKTOP_GEOMETRY);
const height = $derived(traceHeight(geometry, lanes.length));
const ruleY = $derived(rulerTop(geometry, lanes.length));
const ticks = $derived(axisTicks(!compact));

const cache = createLaneViewCache();
const views = $derived(
	lanes.map((lane, index) => cache.get(lane, now, geometry, index)),
);
const hasAnyPoint = $derived(views.some((view) => view.pointCount > 0));

/** Percent-of-width for an x in user space — the overlay's positioning unit. */
function pct(x: number): string {
	return `${((x / TRACE_W) * 100).toFixed(3)}%`;
}

let paperEl = $state<SVGGElement>();
const motion = new MediaQuery('(prefers-reduced-motion: no-preference)');
const animated = $derived(!frozen && motion.current);

$effect(() => {
	const paper = paperEl;
	if (!paper) return;
	if (!animated) {
		// Reset the visible offset explicitly when motion is disabled mid-frame.
		paper.setAttribute('transform', 'translate(0)');
		return;
	}
	const projectedAt = now;
	let frame: number;
	const advance = () => {
		const x = projectX(projectedAt, Date.now()) - TRACE_W;
		paper.setAttribute('transform', `translate(${x})`);
		frame = requestAnimationFrame(advance);
	};
	advance();
	return () => cancelAnimationFrame(frame);
});
</script>

<div
	class={cn('bg-card relative w-full overflow-hidden rounded-lg border', className)}
	style="height: {height}px"
	data-testid="health-trace-field"
	data-animated={animated}
	data-compact={compact}
	data-points={views.reduce((sum, view) => sum + view.pointCount, 0)}
>
	<svg
		aria-hidden="true"
		class="absolute inset-0 h-full w-full"
		preserveAspectRatio="none"
		viewBox="0 0 {TRACE_W} {height}"
	>
		<!-- Lane baselines + the axis rule are the ruled paper: always drawn, even
		     with zero samples, so "no strip" is never confusable with "no data". -->
		{#each views as view (view.id)}
			<line
				stroke="var(--border)"
				stroke-width="1"
				vector-effect="non-scaling-stroke"
				x1="0"
				x2={TRACE_W}
				y1={view.baselineY}
				y2={view.baselineY}
			/>
		{/each}
		<line
			stroke="var(--border)"
			stroke-width="1"
			vector-effect="non-scaling-stroke"
			x1="0"
			x2={TRACE_W}
			y1={ruleY}
			y2={ruleY}
		/>

		<g bind:this={paperEl}>
			{#each views as view, laneIndex (view.id)}
				{const stroke = $derived(lanes[laneIndex]?.degraded
					? 'var(--status-warning)'
					: 'var(--primary)')}
				{#each view.segments as segment (segment.id)}
					<polyline
						fill="none"
						points={segment.points}
						stroke={stroke}
						stroke-linecap="round"
						stroke-linejoin="round"
						stroke-width="1.5"
						vector-effect="non-scaling-stroke"
					/>
				{/each}

				<!-- Pen lifts: a dotted hairline across the hole on the lane baseline. -->
				{#each view.gaps as gap (gap.id)}
					<line
						opacity="0.65"
						stroke="var(--muted-foreground)"
						stroke-dasharray="2 3"
						stroke-width="1"
						vector-effect="non-scaling-stroke"
						x1={gap.x1}
						x2={gap.x2}
						y1={view.baselineY}
						y2={view.baselineY}
					/>
				{/each}
			{/each}
		</g>

		<!-- Playhead: x = TRACE_W IS wall-clock now. -->
		<line
			opacity="0.45"
			stroke="var(--primary)"
			stroke-width="1.5"
			vector-effect="non-scaling-stroke"
			x1={TRACE_W}
			x2={TRACE_W}
			y1="0"
			y2={ruleY}
		/>
	</svg>

	<!-- Printed channel names + disclosed scales. HTML so they neither stretch
	     with the x-distorted viewBox nor resist translation. -->
	{#each views as view, laneIndex (view.id)}
		{const lane = $derived(lanes[laneIndex])}
		<span
			class="text-muted-foreground pointer-events-none absolute start-2 font-mono text-[10px] leading-none"
			style="top: {view.labelY - 8}px"
			data-testid="health-lane-label-{view.id}"
		>
			{lane?.label ?? view.id}
		</span>
		<span
			class="text-muted-foreground/70 pointer-events-none absolute end-2 font-mono text-[10px] leading-none tabular-nums"
			style="top: {view.labelY - 8}px"
			data-testid="health-lane-scale-{view.id}"
		>
			{lane?.formatScale(view.domain.min) ?? view.domain.min}–{lane?.formatScale(
				view.domain.max,
			) ?? view.domain.max}
		</span>
	{/each}

	<!-- Time axis. Deliberately LTR in every locale: mirroring it would put *now*
	     on the left while the mono numerals beside it still read left-to-right,
	     and would invert the "falls behind the playhead" language the design
	     rests on. SVG content is not auto-mirrored either. -->
	<div
		class="text-muted-foreground pointer-events-none absolute inset-x-0 bottom-0 font-mono text-[10px] leading-none tabular-nums"
		dir="ltr"
		style="height: {geometry.rulerH}px"
	>
		{#each ticks as tick, index (tick.minutesAgo)}
			<!-- The two edge numerals hug their edge instead of centring on it —
			     a centred tick at x=0 or x=W loses half its glyphs off-canvas. -->
			<span
				class={cn(
					'absolute top-1',
					tick.minutesAgo === 0 && 'text-primary/80 -translate-x-full pe-1',
					index === 0 && 'ps-1',
					index > 0 && tick.minutesAgo !== 0 && '-translate-x-1/2',
				)}
				style="left: {pct(tick.x)}"
			>
				{tick.minutesAgo === 0 ? axisNowLabel : axisMinutesAgo(tick.minutesAgo)}
			</span>
		{/each}
	</div>

	{#if !hasAnyPoint}
		<span
			class="text-muted-foreground absolute inset-x-0 top-1/2 -translate-y-1/2 text-center text-xs"
			data-testid="health-trace-waiting"
		>
			{waitingLabel}
		</span>
	{/if}

	<span class="sr-only" role="img" aria-label={ariaLabel}></span>
</div>
