<!--
  CellularSection — one calm summary row per cellular device, whatever it is.

  Ground Control language (`.impeccable.md`): the row is a DISPLAY, not a form.
  Status is primary — carrier, state dot, class band, lifecycle word, slot, a
  qualitative signal glyph — and every piece of configuration lives behind the
  row's focused dialog (Design Principle 3: no inline mega-forms).

  Three rules carry it, and all three are about honesty rather than layout:

  1. EVERY device renders a row. An MM-managed radio, a `router-ethernet`
     dongle running its own embedded router, and a transport this build does
     not recognise all appear. A device we cannot control is DIMMED and its
     controls are DISABLED WITH A VISIBLE REASON — never dropped from the list,
     which is how "my modem disappeared" becomes the way an operator finds out
     their dongle is router-managed.
  2. NO DISABLED CONTROL IS BARE. Every reason renders as an on-screen line as
     well as the control's accessible name, because the device ships with a
     kiosk touchscreen that cannot hover to reveal a tooltip (todo 19's
     `netif-dongle-blocked-hint` precedent, same rule, same styling).
  3. ABSENCE IS RENDERED AS ABSENCE. A router dongle reports no radio status at
     all — the backend deliberately omits the block rather than fabricating a
     zeroed one — so this row draws NO signal glyph for it. An empty meter would
     read as "no signal" on a dongle that is carrying traffic.

  Per-link TELEMETRY is still not here: `BondedLinksSection` remains the sole
  owner of RTT / NAK / weight / throughput on this destination, and the T20 pass
  removed this section's numeric signal readout for that reason. The glyph below
  is a qualitative tier with a word behind it and carries no `data-live-value` —
  it duplicates no number rendered anywhere else on the page.

  ────────────────────────────────────────────────────────────────────────────
  PRIMARY vs SECONDARY (todo 64)
  ────────────────────────────────────────────────────────────────────────────

  Ten todos deposited a fact each on this row and nobody ever removed one, so a
  seven-device bench rendered an 864px wall: a class band repeated verbatim on
  every row, a `·`-joined inventory strip carrying IMEI/serial/firmware, and a
  140-character sentence about a web interface the operator is not on. The one
  line that mattered — "The carrier doesn't allow service in this area for this
  SIM." — was the shortest thing on screen.

  So the row now answers exactly four questions inline, and files the rest:

    PRIMARY (always) — WHICH device (name, slot), WHAT is it doing (state,
      carrier, an outstanding lock, roaming when it is genuinely roaming), HOW
      IS THE RADIO (the signal glyph), and WHY IS THIS NOT WORKING (every
      reason line, unabridged).
    SECONDARY (one per-row "Details" disclosure) — the class band and its
      explanation, the hardware/technology detail line, the dongle's own admin
      readings, and where its web interface lives.

  Two of those placements are deliberate judgement calls rather than a rule:

  1. THE REASON LINES DO NOT FOLD. They are the "why isn't this working"
     content, and every one of them is also a DISABLED CONTROL'S reason — rule
     2 above requires those on screen, because the shipped kiosk touchscreen
     cannot hover to reveal a tooltip. Folding them would trade a real honesty
     invariant for a few pixels.
  2. THE ROAMING BADGE DOES NOT FOLD, but nothing else about roaming is inline.
     It renders only while the modem is ACTUALLY roaming, i.e. only while money
     is being spent — a conditional pill that appears solely under a real,
     costly condition is the definition of relevant. Its explanation still
     lives in the badge's own hint.

  NOTHING IS DELETED. Every fact the pre-todo-64 row rendered is still on this
  page, one tap away, and the disclosure body stays in the DOM (clipped +
  `inert`) so it is one paint away rather than one fetch away.
-->
<script lang="ts">
import { m, resolveMessageKey } from '@ceraui/i18n/svelte';
import type { Modem, ModemMutationBlock, NetifMessage } from '@ceraui/rpc/schemas';
import {
	Antenna,
	Check,
	ChevronDown,
	ChevronRight,
	CircleAlert,
	CircleHelp,
	CircleOff,
	EthernetPort,
	ExternalLink,
	Globe,
	Hourglass,
	Lock,
	Radio,
	Router,
	SignalHigh,
	SignalLow,
	SignalMedium,
	SignalZero,
} from '@lucide/svelte';
import { tick } from 'svelte';
import Badge from '$lib/components/custom/Badge.svelte';
import BondToggle from '$lib/components/custom/BondToggle.svelte';
import NoSimBadge from '$lib/components/custom/NoSimBadge.svelte';
import * as AlertDialog from '$lib/components/ui/alert-dialog';
import { Button } from '$lib/components/ui/button';
import { isolatedDongleLabel } from '$lib/helpers/link-names';
import { DiagnosticsBlock, deriveSim } from '$lib/modem/sections';
import { takeMutationBlockReveal } from '$lib/stores/mutation-block-reveal';
import { cn } from '$lib/utils';
import {
	detailFields,
	diagnosticFields,
	trafficFields,
} from '../dialogs/router-dongle-fields';
import type { ModemRowState, ModemRowTone, ModemSignalTier } from './cellular-row';
import {
	bondDisabledReasonKey,
	carrierLabel,
	classHintKey,
	classLabelKey,
	configureDisabledReasonKey,
	detailLine,
	isRoamingActive,
	isSimlessModem,
	primaryLabel,
	registrationRejectionKey,
	resolveClassBand,
	resolveRowAction,
	resolveRowState,
	routerAdminConnectionKey,
	routerAdminHost,
	routerAdminSignal,
	routerAdminSimKey,
	rowAvailabilityKey,
	rowNoteKeys,
	signalLabelKey,
	slotBadgeLabel,
	sortModemEntries,
	stateLabelKey,
	stateTone,
} from './cellular-row';
import MutationBlockNotice from './MutationBlockNotice.svelte';
import {
	changeLabelKey,
	goneLabelKey,
	type MutationRecovery,
	offeredActions,
	portLabel,
	type RecoveryAction,
	type RecoveryNotice,
} from './mutation-recovery.svelte';
import NetworkRow from './NetworkRow.svelte';
import RadioHealthPanel from './RadioHealthPanel.svelte';
import { openRouterAdminUi, routerAdminOpenReasonKey } from './router-admin-open';
import type { RouterSignalReadout } from './router-signal';
import {
	isStaleReadout,
	resolveSignalInstrument,
	routerSignalMetricRows,
	routerSignalStateKey,
} from './router-signal';
import { modemRowEntry } from './section-assignment';

interface Props {
	modemEntries: [string, Modem][];
	linkCorrelation?: (ifname: string) => string | undefined;
	/** Live per-interface telemetry; supplies bond state (`enabled`/`ip`). */
	netif: NetifMessage | undefined;
	/** Whole-app staleness latch: the WS has been down past the global threshold. */
	isFullyStale: boolean;
	/** ifnames whose own telemetry aged out while siblings stayed fresh (Task 22). */
	staleInterfaces: Set<string>;
	/**
	 * The cellular composition root has not committed a backend yet, so the modem
	 * list is legitimately empty and every `modems.*` procedure is refusing with
	 * `CELLULAR_STACK_INITIALIZING`. Default `false` keeps every existing mount
	 * (and every existing test) byte-identical.
	 */
	cellularInitializing?: boolean;
	/** The modem changes the device could not confirm. Absent: this mount shows none. */
	recovery?: MutationRecovery;
	/** The device can be asked to settle one. */
	isConnected?: boolean;
	/**
	 * Opens the row's destination. The row does NOT decide which dialog that is —
	 * `NetworkView` routes on the same lock the button was labelled from, so the
	 * label and the destination cannot drift apart.
	 */
	onConfigure: (id: string) => void;
}

const {
	modemEntries,
	linkCorrelation,
	netif,
	isFullyStale,
	staleInterfaces,
	cellularInitializing = false,
	recovery,
	isConnected = true,
	onConfigure,
}: Props = $props();

const t = resolveMessageKey;

// Every state carries its own WORD and its own GLYPH; colour only reinforces
// them (the `EthernetSection` dongle-row rule). All static — no animation — so
// the e-ink freeze has nothing to still and the row reads on a paper display.
const STATE_ICON = {
	connected: Check,
	connecting: Hourglass,
	disconnecting: Hourglass,
	// An ANTENNA, not the `Hourglass` its former amber neighbours draw: the radio
	// is attached to its network and resting there, so an hourglass reads as
	// "stuck". Not `Check` either — that is `connected`, i.e. a bearer is up and
	// the link can bond. Full derivation: `cellular-row.ts` STATE_TONES.
	registered: Antenna,
	searching: Hourglass,
	scanning: Hourglass,
	enabled: Radio,
	enabling: Hourglass,
	disabling: Hourglass,
	initializing: Hourglass,
	undriveable: CircleAlert,
	disabled: CircleOff,
	failed: CircleAlert,
	locked: Lock,
	'no-sim': CircleOff,
	// A PORT, not the `Check` `connected` draws. Both states used to share that
	// tick, so a router dongle's link-state badge and a radio carrying a live
	// bearer differed by one word and nothing else. This glyph names the thing
	// the state is actually about — the USB-Ethernet link the dongle presents to
	// the board — so the row separates the two by word, colour AND shape.
	'router-up': EthernetPort,
	'router-acquiring': Hourglass,
	'router-down': CircleAlert,
	unknown: CircleHelp,
} satisfies Record<ModemRowState, unknown>;

// A state whose word needs one more sentence to be unambiguous. SUPPLEMENTARY
// only, never the sole carrier — the shipped kiosk touchscreen cannot hover to
// reveal a title (the roaming badge's own precedent, below). What makes the
// link-state badge honest on its own is the WORD plus the `No SIM` pill that
// renders beside it; this is for the pointer and the accessibility tree.
const STATE_HINT: Partial<Record<ModemRowState, string>> = {
	'router-up': 'network.cellular.state.routerLinkUpHint',
};

// `ready` takes the INFO register, which is the only one left that is neither a
// claim of trouble nor a claim of traffic: amber would repeat the "still working
// on it" lie, lime is reserved for a link that is actually in the bond, and grey
// is for a device that told us nothing. The tone rides the GLYPH; the state word
// stays at full foreground contrast beside it.
// The register is still published as `data-status-badge`, the same machine value
// a Badge emits, so the tone stays readable wherever the row is measured.
const TONE_BADGE: Record<
	ModemRowTone,
	'success' | 'info' | 'warning' | 'error' | 'neutral'
> = {
	live: 'success',
	ready: 'info',
	pending: 'warning',
	attention: 'warning',
	error: 'error',
	idle: 'neutral',
};

const TONE_GLYPH: Record<ModemRowTone, string> = {
	live: 'text-status-success',
	ready: 'text-status-info',
	pending: 'text-status-warning',
	attention: 'text-status-warning',
	error: 'text-status-error',
	idle: 'text-muted-foreground',
};

const TONE_DOT: Record<ModemRowTone, string> = {
	live: 'bg-primary',
	ready: 'bg-status-info',
	pending: 'bg-status-warning',
	attention: 'bg-status-warning',
	error: 'bg-status-error',
	idle: 'bg-muted-foreground/40',
};

const SIGNAL_ICON = {
	high: SignalHigh,
	medium: SignalMedium,
	low: SignalLow,
	none: SignalZero,
} satisfies Record<ModemSignalTier, unknown>;

const SIGNAL_COLOR: Record<ModemSignalTier, string> = {
	high: 'text-signal-good',
	medium: 'text-signal-fair',
	low: 'text-signal-weak',
	none: 'text-muted-foreground',
};

// A router dongle's reading comes from ITS OWN web admin API over a USB LAN
// link — a different instrument from ModemManager's radio stack, which is why
// todo 20's model carries `provenance` at all. The glyph a non-reading draws is
// therefore chosen to say WHICH kind of nothing it is: a refused session is a
// lock, an unanswered device is an alert, a blank field is a question, and a
// field this dialect cannot express at all is simply switched off.
//
// An empty SIM slot has no entry, because it is not a reading this instrument
// can produce: `NoSimBadge` owns that fact for every modem class.
const ROUTER_SIGNAL_STATE_ICON = {
	unsupported: CircleOff,
	'not-reported': CircleHelp,
	malformed: CircleAlert,
	'auth-expired': Lock,
	unreachable: CircleAlert,
} as const;

function routerSignalIcon(readout: RouterSignalReadout) {
	if (readout.kind === 'reading') return SIGNAL_ICON[readout.tier];
	return ROUTER_SIGNAL_STATE_ICON[readout.reason];
}

/**
 * A carried-over reading is drawn WITHOUT its tier colour, and that is the
 * point rather than styling: todo 20 re-serves one cycle's last LIVE value so a
 * single missed 30 s poll does not blank the row, but a carried value is not a
 * measurement. Painting it phosphor-lime would present the past as the present.
 */
function routerSignalColor(readout: RouterSignalReadout): string {
	if (readout.kind !== 'reading' || readout.freshness !== 'live') {
		return 'text-muted-foreground';
	}
	return SIGNAL_COLOR[readout.tier];
}

// `size="micro"` cannot deliver its own font size on a COLOURED badge — `cn()`
// files the custom `text-micro` utility under text-COLOUR, where the
// `text-status-*` class that follows it wins. Passing the SAME design token as a
// typed arbitrary value lands it in the font-size group instead. The Badge-level
// defect is app-wide, not this section's (todo 19).
const MICRO_TEXT = 'text-(length:--text-micro)';

// One ordered fact strip for a router dongle's admin readings, so the separator
// belongs to the LIST rather than to each item — appending "·" per segment left
// a dangling one whenever the last optional field was absent, which is most
// rows. A segment exists only when the device actually reported its field.
type AdminSegment = { id: string; label: string; value?: string };

function buildAdminSegments(modem: Modem): AdminSegment[] {
	const segments: AdminSegment[] = [];
	const simKey = routerAdminSimKey(modem);
	if (simKey) segments.push({ id: 'router-admin-sim', label: t(simKey) });
	const connectionKey = routerAdminConnectionKey(modem);
	if (connectionKey)
		segments.push({ id: 'router-admin-connection', label: t(connectionKey) });
	// The legacy bar scalars are SUPERSEDED by todo 20's normalized model, never
	// shown beside it: they are the same probe's reading of the same two fields,
	// so rendering both prints one fact twice — and only the model can say
	// whether a missing bar count means "this API has no such field", "the device
	// said nothing", or "it never answered".
	const signal = modem.router_admin?.signal ? undefined : routerAdminSignal(modem);
	if (signal)
		segments.push({
			id: 'router-admin-signal',
			label: m["network.routerCellular.signalBars"]({
				bars: signal.bars,
				max: signal.max,
			}),
		});
	const apn = modem.router_admin?.apn;
	if (apn)
		segments.push({
			id: 'router-admin-apn',
			label: m["network.routerCellular.apnLabel"](),
			value: apn,
		});
	const firmware = modem.router_admin?.firmware;
	if (firmware)
		segments.push({
			id: 'router-admin-firmware',
			label: m["network.routerCellular.firmwareLabel"](),
			value: firmware,
		});
	// The fields that separate two units of the SAME model — this bench has such
	// a pair, and on every other surface they are the same word. The IMEI leads
	// because it is stamped on the hardware, so it is the one an operator can
	// match against the unit in their hand.
	const imei = modem.router_admin?.imei;
	if (imei)
		segments.push({
			id: 'router-admin-imei',
			label: m["network.routerCellular.imeiLabel"](),
			value: imei,
		});
	const serial = modem.router_admin?.serial;
	if (serial)
		segments.push({
			id: 'router-admin-serial',
			label: m["network.routerCellular.serialLabel"](),
			value: serial,
		});
	// The admin address as a SCANNABLE fact, not only as a clause inside the
	// sentence below it. Where the dongle answers is the first thing an operator
	// reaches for when a row misbehaves, and a value buried mid-paragraph is not
	// something you can find at a glance. It reads the SAME `admin_url` that
	// sentence does — one reading, rendered twice for two different jobs.
	//
	// Gated on `reachable` because this strip is what the DEVICE reported, and
	// the address is something the HOST knows (its default route). A dongle that
	// answered nothing must keep an empty strip rather than gain one holding a
	// fact it never stated — the unreachable note below already speaks for it.
	const adminHost = modem.router_admin?.reachable
		? routerAdminHost(modem)
		: undefined;
	if (adminHost)
		segments.push({
			id: 'router-admin-address',
			label: m["network.routerCellular.addressLabel"](),
			value: adminHost,
		});
	return segments;
}

// Per-row disclosure state, keyed on the roster id (unique by construction —
// `modemEntries` is an entry list). A row that leaves the roster simply stops
// being read; a stale `true` for an id that returns later is harmless and, if
// anything, correct (the operator asked to see that device's detail).
let openDetails = $state<Record<string, boolean>>({});

const orderedEntries = $derived(sortModemEntries(modemEntries));
// Radio health names another modem the way that modem's own row is titled.
const radioModemName = (other: string): string => {
	const row = modemEntries.find(([rowId]) => rowId === other)?.[1];
	return (row ? primaryLabel(row, '') : '') || m['network.radio.neighbour']({ id: other });
};

function toggleDetails(rowId: string): void {
	openDetails = { ...openDetails, [rowId]: !openDetails[rowId] };
}

/**
 * The three router reading tables carry ONLY the rows the dongle's own admin API
 * stated, so they pass no derived model. The shared modem diagnostics belong to
 * the DIALOG, which has room for them; this row already files them behind its
 * own disclosure as the class band, the detail line and the note strip.
 */
const NO_DERIVED_ROWS = { rows: [] } as const;

const placed = $derived(recovery?.place(orderedEntries));

let sectionEl = $state<HTMLElement | null>(null);
let headingEl = $state<HTMLElement | null>(null);
// The words are those of the press: the modem may leave its row, and its block may
// leave the list, while this is open.
let confirming = $state.raw<{
	stableKey: string;
	action: Exclude<RecoveryAction, 'check'>;
	label: string;
	subject: string;
	changeKey: string | undefined;
}>();
let confirmOpen = $state(false);
// Read from the list every time: the block may be settled elsewhere, or change state,
// while the confirmation is open.
const confirmBlock = $derived(confirming && recovery?.blockFor(confirming.stableKey));

function noticeEl(stableKey: string): HTMLElement | undefined {
	return [...(sectionEl?.querySelectorAll<HTMLElement>('[data-testid="mutation-block"]') ?? [])].find(
		(el) => el.dataset.stableKey === stableKey,
	);
}

/** The pressed control if it is still there, else its notice, else the card. */
function focusNotice(stableKey: string, action: RecoveryAction): void {
	const notice = noticeEl(stableKey);
	const target =
		notice?.querySelector<HTMLElement>(`[data-testid="mutation-block-${action}"]`) ??
		notice ??
		headingEl;
	target?.focus({ preventScroll: target === headingEl });
}

async function act(stableKey: string, action: RecoveryAction): Promise<void> {
	const block = recovery?.blockFor(stableKey);
	if (!recovery || !block) return;
	await recovery.act(block, action);
	await tick();
	// The answer can remove the pressed control, or the row it was on.
	const focused = document.activeElement;
	if (focused === null || focused === document.body) focusNotice(stableKey, action);
}

function onRecoveryAction(
	block: ModemMutationBlock,
	name: string | undefined,
	action: RecoveryAction,
): void {
	const { stableKey } = block;
	if (action === 'check') {
		void act(stableKey, action);
		return;
	}
	confirming = {
		stableKey,
		action,
		label: action === 'gone' ? t(goneLabelKey(block)) : m["network.block.keep"](),
		subject: name ?? portLabel(stableKey),
		changeKey: changeLabelKey(block),
	};
	confirmOpen = true;
}

// A request this visit could not answer is not for a later one.
$effect(() => () => void takeMutationBlockReveal());

$effect(() => {
	if (!recovery?.read || !takeMutationBlockReveal()) return;
	void tick().then(() => {
		const first = sectionEl?.querySelector<HTMLElement>('[data-testid="mutation-block"]');
		first?.scrollIntoView({ block: 'center', behavior: 'instant' });
		first?.focus({ preventScroll: true });
	});
});

let adminOpenFailure = $state<Record<string, string>>({});

async function openAdminUi(rowId: string): Promise<void> {
	const { [rowId]: _cleared, ...rest } = adminOpenFailure;
	adminOpenFailure = rest;
	const outcome = await openRouterAdminUi(rowId);
	if (!outcome.ok) {
		adminOpenFailure = {
			...adminOpenFailure,
			[rowId]: routerAdminOpenReasonKey(outcome.reason),
		};
	}
}
</script>

{#snippet blockNotice(notice: RecoveryNotice, name: string | undefined)}
	<MutationBlockNotice
		{notice}
		{name}
		{isConnected}
		busy={recovery?.pending !== undefined}
		working={recovery?.pending === notice.stableKey}
		onAction={(action) => notice.block && onRecoveryAction(notice.block, name, action)}
	/>
{/snippet}

<!-- ───────────── Cellular ───────────── -->
<section bind:this={sectionEl} class="bg-card rounded-xl border">
	<div class="flex items-center gap-2 border-b px-4 py-2">
		<Radio aria-hidden="true" class="text-muted-foreground size-4 shrink-0" />
		<h2 bind:this={headingEl} class="text-sm font-semibold tracking-tight" tabindex="-1">{m["network.view.cellular"]()}</h2>
	</div>
	{#if cellularInitializing}
		<!-- Calm, not alarming: nothing is broken, the stack simply has not
		     committed a backend yet. It renders whatever the roster looks like —
		     an empty list during the window is expected, and a partially-populated
		     one must still be explained rather than left to read as complete. -->
		<div
			class="bg-muted/40 flex items-start gap-3 border-b px-4 py-3"
			data-testid="cellular-initializing"
			role="status"
		>
			<Hourglass class="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
			<div class="min-w-0">
				<p class="text-sm font-medium">{m["network.cellular.initializingTitle"]()}</p>
				<p class="text-muted-foreground mt-0.5 text-xs">
					{m["network.cellular.initializingBody"]()}
				</p>
			</div>
		</div>
	{/if}
	{#each placed?.unlisted as notice (notice.stableKey)}
		<div class="border-b px-4 py-2">{@render blockNotice(notice, undefined)}</div>
	{/each}
	<div class="divide-y">
		{#if modemEntries.length === 0}
			{#if !cellularInitializing}
				<p class="text-muted-foreground px-4 py-4 text-center text-sm">
					{m["network.view.noModems"]()}
				</p>
			{/if}
		{:else}
			<!-- Keyed on the roster id, which is the map key and therefore unique by
			     construction, and is already what the row's own disclosure state is
			     filed under (`openDetails[id]`). It USED to be
			     `modem.ifname || id + '-' + index`, and both halves of that are a
			     remount trigger: the bench HiLink twins share one factory MAC so
			     they rename against each other (`enx0c5b8f279a64` <-> `eth1`) on
			     replug, which SWAPS two rows' keys and destroys both; and an
			     `ifname` that appears or disappears flips a row between the two
			     halves of the fallback.

			     The ORDER is `sortModemEntries`, not the wire's: the roster is
			     rebuilt from each broadcast's incoming key set, so a replug moves
			     a device to the bottom and an MM restart renumbers everything.
			     See `cellular-row.ts` -> `modemRowSortKey`. -->
			{#each orderedEntries as [id, modem] (id)}
				{const band = $derived(resolveClassBand(modem.device_class))}
				{const state = $derived(resolveRowState(modem, band))}
				{const tone = $derived(stateTone(state))}
				{const simless = $derived(isSimlessModem(modem))}
				{const primary = $derived(primaryLabel(modem, id))}
				<!-- An isolated dongle's name and slot are its raw `dongle<N>` token: the
				     title names it like Bonded Links does, and the token stays out of view. -->
				{const title = $derived(isolatedDongleLabel(modem) ?? primary)}
				<!-- Radio health says "No SIM" only for a slot read as empty. The row's
				     `no_sim` fold also covers an unreadable slot, which is not checked. -->
				{const radioNoSim = $derived(deriveSim(modem).presence === 'absent')}
				{const radioNamesNetwork = $derived(
					openDetails[id] === true &&
						modem.radio_health !== undefined &&
						!radioNoSim &&
						modem.radio_health.layer.value !== null,
				)}
				{const detail = $derived(detailLine(modem, primary, { omitNetworkType: radioNamesNetwork }))}
				{const slot = $derived(slotBadgeLabel(modem, primary))}
				{const instrument = $derived(resolveSignalInstrument(modem))}
				{const signal = $derived(instrument.kind === 'device-stack' ? instrument.tier : undefined)}
				{const reasonKey = $derived(rowAvailabilityKey(modem, band))}
				{const entry = $derived(modemRowEntry(modem.ifname, netif))}
				{const bondBlockedKey = $derived(bondDisabledReasonKey(modem, band, state, Boolean(entry?.ip)))}
				{const configBlockedKey = $derived(configureDisabledReasonKey(band, modem))}
				{const rowAction = $derived(resolveRowAction(modem, band))}
				{const roaming = $derived(isRoamingActive(modem))}
				{const carrier = $derived(carrierLabel(modem))}
				{const rejectionKey = $derived(registrationRejectionKey(modem))}
				{const notes = $derived(rowNoteKeys({
					rejection: rejectionKey,
					availability: reasonKey,
					bond: bondBlockedKey,
					configure: configBlockedKey,
				}))}
				<!-- A device this stack does not control is DIMMED, never hidden. The
				     dimming lands on the identity text only — the note lines beneath
				     it are the one thing that must stay fully legible. -->
				{const unavailable = $derived(configBlockedKey !== undefined)}
				{const ifaceStale = $derived(staleInterfaces.has(modem.ifname) || isFullyStale)}
				{const showStale = $derived(ifaceStale && state !== 'no-sim' && modem.status !== undefined)}
				{const StateIcon = $derived(STATE_ICON[state])}
				{const stateHintKey = $derived(STATE_HINT[state])}
				{const admin = $derived(modem.router_admin)}
				{const adminSegments = $derived(buildAdminSegments(modem))}
				{const routerSignal =
					$derived(instrument.kind === 'device-admin' ? instrument.readout : undefined)}
				{const routerSignalModel = $derived(admin?.signal)}
				{const adminDetails = $derived(detailFields(admin))}
				{const adminDiagnostics = $derived(diagnosticFields(admin))}
				{const adminTraffic = $derived(trafficFields(admin))}
				{const detailsOpen = $derived(openDetails[id] === true)}
				{const detailsId = $derived(`modem-details-${id}`)}
				<NetworkRow
					data-testid="modem-row"
					data-modem-id={id}
					data-ifname={modem.ifname}
					data-class-band={band}
					data-modem-state={state}
					data-details-open={detailsOpen ? 'true' : 'false'}
					data-unavailable={unavailable ? 'true' : undefined}
					dotClass={TONE_DOT[tone]}
					dimmed={unavailable}
				>
					{#snippet heading()}<span data-testid="modem-name">{title}</span>{/snippet}
					{#snippet indicator()}
						{#if signal}
							{const SignalIcon = $derived(SIGNAL_ICON[signal])}
							<!-- Qualitative tier with a word behind it — no digits, no
							     `data-live-value`, so it duplicates no BondedLinks number. It
							     carries the router capsule's box metrics with a transparent
							     frame, so the two instruments' bars share one column; the
							     dashed frame is the router chip's provenance mark alone. -->
							<span
								class={cn(
									'inline-flex items-center rounded-md border border-transparent px-1.5 py-1 leading-none',
									SIGNAL_COLOR[signal],
								)}
								data-testid="modem-signal"
								data-signal-tier={signal}
								role="img"
								aria-label={t(signalLabelKey(signal))}
								title={t(signalLabelKey(signal))}
							>
								<SignalIcon class="size-4" aria-hidden="true" />
							</span>
						{/if}
						<!-- The dongle's own reading, in the SAME place and four-tier language
						     as the MM glyph. Provenance is carried by the `Router` mark, the
						     DASHED frame, `data-provenance` and the disclosure's sentence;
						     `resolveSignalInstrument` answers with exactly one of the two. -->
						{#if routerSignal && !simless}
							{const RouterSignalIcon = $derived(routerSignalIcon(routerSignal))}
							{const stateLabel = $derived(t(routerSignalStateKey(routerSignal)))}
							<span
								class={cn(
									'inline-flex items-center gap-1 rounded-md border border-dashed px-1.5 py-1 leading-none',
									routerSignalColor(routerSignal),
								)}
								data-testid="modem-router-signal"
								data-provenance={routerSignal.provenance}
								data-signal-state={routerSignal.kind}
								data-freshness={routerSignal.freshness}
								data-signal-tier={routerSignal.kind === 'reading'
									? routerSignal.tier
									: undefined}
								data-unknown-reason={routerSignal.kind === 'unknown'
									? routerSignal.reason
									: undefined}
								data-live={routerSignal.kind === 'reading' &&
								routerSignal.freshness === 'live'
									? 'true'
									: 'false'}
								role="img"
								aria-label={`${stateLabel} — ${m["network.routerCellular.signal.provenanceNote"]()}`}
								title={m["network.routerCellular.signal.provenanceNote"]()}
							>
								<Router class="size-3 shrink-0" aria-hidden="true" />
								<RouterSignalIcon class="size-4 shrink-0" aria-hidden="true" />
							</span>
						{/if}
					{/snippet}
					<!-- ONE status line: glyph + state word, then plain facts. A pill is kept
					     only for an exception that must stand out (No SIM, roaming, stale).
					     A directly-managed modem COLLAPSES its no-SIM condition into the
					     lifecycle (`no-sim`), while a router dongle keeps a truthful `Up`
					     and carries the fact beside it: both draw the SAME tag. -->
					{#snippet status()}
						{#if state === 'no-sim'}
							<NoSimBadge class={MICRO_TEXT} data-modem-state={state} testid="modem-state-badge" />
						{:else}
							<span
								class="text-foreground inline-flex items-center gap-1 font-medium"
								data-testid="modem-state-badge"
								data-modem-state={state}
								data-status-badge={TONE_BADGE[tone]}
								title={stateHintKey ? t(stateHintKey) : undefined}
							>
								<StateIcon class={cn('size-3.5 shrink-0', TONE_GLYPH[tone])} aria-hidden="true" />
								{t(stateLabelKey(state))}
							</span>
						{/if}
						{#if state !== 'no-sim' && simless}
							<NoSimBadge class={MICRO_TEXT} />
						{/if}
						<!-- The carrier is a STATUS fact: the title stays the hardware that an
						     operator unplugs and owns two of (`network-view-structure.md`). -->
						{#if carrier}
							<span aria-hidden="true">·</span>
							<span class="wrap-anywhere" data-testid="modem-carrier-badge" data-carrier={carrier}>{carrier}</span>
						{/if}
						{#if detail}
							<span aria-hidden="true">·</span>
							<span
								class={cn('transition-opacity', ifaceStale && 'opacity-50')}
								data-testid="modem-detail"
								data-hardware-tag="detail"
							>
								{detail}
							</span>
						{/if}
						<!-- Roaming is a BILLING fact, not a fault: an `info` pill that retracts
						     itself the moment the modem stops roaming (todo 40). -->
						{#if roaming}
							<Badge
								variant="info"
								size="micro"
								class={MICRO_TEXT}
								data-testid="modem-roaming-badge"
								data-roaming="true"
								title={t('network.cellular.roaming.hint')}
							>
								<Globe class="size-3" aria-hidden="true" />
								{t('network.cellular.roaming.badge')}
							</Badge>
						{/if}
						<!-- A router reading's WORD for the states that have one; a plain live
						     reading is glyph-only, like the MM tier. Never beside the No-SIM
						     tag, which owns that fact. -->
						{#if routerSignal && !simless}
							{#if routerSignal.kind !== 'reading'}
								<span
									class={cn(MICRO_TEXT, routerSignalColor(routerSignal))}
									data-testid="modem-router-signal-state"
									data-signal-state={routerSignal.kind}
									data-unknown-reason={routerSignal.kind === 'unknown'
										? routerSignal.reason
										: undefined}
								>
									{t(routerSignalStateKey(routerSignal))}
								</span>
							{/if}
							{#if isStaleReadout(routerSignal)}
								<span class={MICRO_TEXT} data-testid="modem-router-signal-stale">
									{m["network.routerCellular.signal.stale"]()}
								</span>
							{/if}
						{/if}
						{#if showStale}
							<Badge variant="stale" data-stale-interface={modem.ifname} />
						{/if}
					{/snippet}
					<!-- ALWAYS rendered, disabled-with-reason when it cannot be live. An absent
					     toggle makes "this link cannot bond" indistinguishable from "this link
					     is not a bonding candidate at all". -->
					{#snippet bond()}
						<BondToggle
							name={modem.ifname}
							enabled={bondBlockedKey ? false : (entry?.enabled ?? false)}
							ip={entry?.ip}
							disabledReason={bondBlockedKey ? t(bondBlockedKey) : undefined}
						/>
					{/snippet}
					<!-- HARDWARE TAGS (`DESIGN.md` IH-1/IH-2): which USB port, and the ifname
					     that tells two identical units apart. They follow every state, signal
					     and action element in DOM order. -->
					{#snippet meta()}
						{#if slot || linkCorrelation?.(modem.ifname)}
							<p class="text-muted-foreground flex flex-wrap items-center gap-x-1.5 text-xs">
								{#if slot}
									<span data-testid="modem-slot-badge" data-hardware-tag="slot">{slot}</span>
								{/if}
								{#if linkCorrelation?.(modem.ifname)}
									{#if slot}<span aria-hidden="true">·</span>{/if}
									<span class="font-mono break-all">{modem.ifname}</span>
								{/if}
							</p>
						{/if}
					{/snippet}
					<!-- Why this device's controls are what they are, ON SCREEN — every one is
					     a disabled control's reason, and the kiosk cannot hover. -->
					{#snippet reasons()}
						{const rowNotice = $derived(placed?.byRow.get(id))}
						{#if rowNotice}
							{@render blockNotice(rowNotice, title)}
						{/if}
						{#each notes as noteKey (noteKey)}
							<p class="text-muted-foreground text-xs" data-testid="modem-note" data-note-key={noteKey}>
								{t(noteKey)}
							</p>
						{/each}
					{/snippet}
					{#snippet actions()}
						<!-- A blocking lock RENAMES this control: until the card is unlocked the
						     radio cannot register, so "Configure" would open a form that can
						     apply nothing. The testid follows the action. -->
						<Button
							class="h-8 min-h-[var(--touch-target-min)] gap-1 px-2.5"
							data-testid={rowAction === 'unlock'
								? 'open-modem-unlock-dialog'
								: 'open-modem-config-dialog'}
							data-row-action={rowAction}
							size="sm"
							variant={rowAction === 'unlock' ? 'outline' : 'ghost'}
							disabled={configBlockedKey !== undefined}
							aria-label={configBlockedKey ? t(configBlockedKey) : undefined}
							title={configBlockedKey ? t(configBlockedKey) : undefined}
							onclick={() => onConfigure(id)}
						>
							{#if rowAction === 'unlock'}
								<Lock class="size-3.5" aria-hidden="true" />
								{m["network.cellular.unlockAction"]()}
							{:else}
								{m["network.view.configure"]()}
							{/if}
							<ChevronRight class="size-3.5 rtl:rotate-180" />
						</Button>
						<!-- LABELLED rather than a bare chevron: the operator has to be able to
						     tell there is more here, or "reorganised" reads as "deleted". -->
						<Button
							class="h-8 min-h-[var(--touch-target-min)] gap-1 px-2.5"
							aria-controls={detailsId}
							aria-expanded={detailsOpen}
							data-testid="modem-details-toggle"
							size="sm"
							variant="ghost"
							onclick={() => toggleDetails(id)}
						>
							{m["network.cellular.details.toggle"]()}
							<ChevronDown
								class={cn('size-3.5 transition-transform', detailsOpen && 'rotate-180')}
								aria-hidden="true"
							/>
						</Button>
					{/snippet}
					{#snippet details()}
					<!-- Everything the row used to say inline and no longer needs to. Same
					     CSS `grid-template-rows: 0fr → 1fr` reveal the SMS card uses (todo
					     39): a JS transition compiles to the Web Animations API and escapes
					     both the reduced-motion and the e-ink freezes, so this is driven
					     from CSS. The body stays MOUNTED and goes `inert` while collapsed —
					     none of this is sensitive, so keeping it in the DOM makes it one
					     paint away instead of one fetch away, and `inert` is what stops a
					     keyboard operator falling into a panel they cannot see. -->
					<div
						class="grid transition-[grid-template-rows] duration-200 ease-out"
						data-testid="modem-details-body"
						data-open={detailsOpen ? 'true' : 'false'}
						id={detailsId}
						inert={!detailsOpen}
						style:grid-template-rows={detailsOpen ? '1fr' : '0fr'}
					>
						<!-- `overflow: hidden` clips PAINTING, not layout: every control in
						     here keeps a full-size box at its uncollapsed position, so a
						     collapsed row's buttons report a non-empty rect from inside the
						     zero-height track. Measured on the board, `open-router-admin`
						     read 173x32 at y=1433 while its clipping ancestor was 0px tall —
						     which is why Playwright called it "visible, enabled and stable"
						     and then hit-tested onto whichever `modem-row` is actually
						     painted there, retrying "intercepts pointer events" forever.
						     `visibility` is inherited and removes the subtree from hit
						     testing, and it TRANSITIONS: an endpoint of `visible` holds for
						     the whole duration, so the close still animates and the open is
						     instant. Being pure CSS, both motion freezes still cover it. -->
						<div
							class="min-h-0 overflow-hidden transition-[visibility] duration-200"
							style:visibility={detailsOpen ? 'visible' : 'hidden'}
						>
							<div class="mt-2 space-y-1.5 border-t pt-2 ps-5">
								{#if entry?.usb_modem_net}
									<!-- The separator rides an EXPRESSION, not a text node. Svelte trims
									     leading whitespace at a block boundary, so a literal " · " here
									     loses its leading space and renders "usb0· 10.0.0.2". -->
									<p class="text-muted-foreground break-words font-mono text-xs" data-testid="modem-net-interface">
										{modem.ifname}{#if entry.ip}{' · '}{entry.ip}{/if}
									</p>
								{/if}
								{#if modem.radio_health}
									<RadioHealthPanel
										radio={modem.radio_health}
										id={String(id)}
										network={carrier || undefined}
										noSim={radioNoSim}
										connected={state === 'connected'}
										modemName={radioModemName}
									/>
								{/if}
								<!-- ── ORDERED BY §2, NOT BY THE ORDER THE TODOS LANDED ─────────
								     Signal (tier 2) → the row's one ACTION (tier 3) → identity and
								     hardware tags (tiers 4-5). The admin button used to come LAST,
								     below three tables that run to a dozen rows on a talkative
								     dongle, so the affordance this disclosure exists to reach was
								     the furthest thing in it from the toggle that opened it.
								     Nothing folds and nothing is removed. -->
								<!-- The full normalized reading, per metric, with its own unit.
								     `rsrp` is a received POWER (dBm) and the three ratios are dB —
								     folding them onto one unit is the same class of error as
								     folding `snr` into `sinr`, which the model refuses for the same
								     reason. A metric this DIALECT cannot express is ABSENT here,
								     not a dash: a dash reads as "the radio reported nothing" when
								     the truth is that the API has no such field at all. -->
								{#if routerSignalModel}
									{const metricRows = $derived(routerSignalMetricRows(routerSignalModel))}
									<div
										class="space-y-1"
										data-testid="router-signal-detail"
										data-provenance={routerSignalModel.provenance}
										data-freshness={routerSignalModel.freshness}
									>
										<p class="text-xs font-medium">
											{m["network.routerCellular.signal.title"]()}
										</p>
										<p class="text-muted-foreground/80 text-xs">
											{m["network.routerCellular.signal.provenanceNote"]()}
										</p>
										{#if routerSignalModel.freshness === 'stale'}
											<p
												class="text-muted-foreground/80 text-xs"
												data-testid="router-signal-stale-note"
											>
												{m["network.routerCellular.signal.staleNote"]()}
											</p>
										{/if}
										{#if metricRows.length > 0}
											<dl
												class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs"
												data-testid="router-signal-metrics"
											>
												{#each metricRows as row (row.id)}
													<dt class="text-muted-foreground/80">{t(row.labelKey)}</dt>
													<dd
														class={cn(
															'min-w-0',
															row.state === 'known'
																? 'font-mono tabular-nums'
																: 'text-muted-foreground/80',
														)}
														data-testid={`router-signal-${row.id}`}
														data-metric-state={row.state}
													>
														{row.state === 'known' ? row.value : t(row.reasonKey)}
													</dd>
												{/each}
											</dl>
										{/if}
									</div>
								{/if}
								<!-- The address is STATED, and the page it names is now REACHABLE —
								     not by linking to it (the operator's browser is not on the
								     dongle's network, which is why todo 47 removed the dead anchor)
								     but through CeraUI's own proxy, which carries the page over the
								     interface this exact unit is plugged into. The button is keyed
								     on the row id, never on the address: two identical units share
								     one factory address, so an address-keyed link would open
								     whichever of the pair the kernel happened to pick. -->
								{#if admin}
									<p
										class="text-muted-foreground/80 text-xs"
										data-testid="router-admin-note"
										data-reachable={admin.reachable ? 'true' : 'false'}
									>
										{#if admin.reachable}
											{admin.kernel_default_missing
												? admin.admin_url
												: m["network.routerCellular.adminAt"]({ url: admin.admin_url })}
										{:else}
											{m["network.routerCellular.adminUnreachable"]()}
										{/if}
									</p>
									{#if !admin.kernel_default_missing}
										<Button
											class="h-8 min-h-[var(--touch-target-min)] w-fit gap-1 px-2.5"
											data-testid="open-router-admin"
											data-device={id}
											size="sm"
											variant="outline"
											onclick={() => openAdminUi(id)}
										>
											<ExternalLink class="size-3.5" aria-hidden="true" />
											{m["network.routerCellular.adminOpen"]()}
										</Button>
										{#if adminOpenFailure[id]}
											<p
												class="text-status-warning text-xs"
												data-testid="router-admin-open-error"
												role="status"
											>
												{t(adminOpenFailure[id])}
											</p>
										{/if}
									{/if}
								{/if}
								<!-- The class band's explanation was only ever a `title`, which
								     the shipped kiosk touchscreen can never reveal. Down here
								     there is room to simply print it. -->
								<div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
									<Badge
										variant="info"
										size="micro"
										class={MICRO_TEXT}
										data-testid="modem-class-badge"
										data-hardware-tag="class"
										data-class-band={band}
										label={t(classLabelKey(band))}
									/>
									<p class="text-muted-foreground/80 min-w-0 flex-1 text-xs">
										{t(classHintKey(band))}
									</p>
								</div>
								<!-- What the dongle itself said. This row has no `status` block
								     by construction, so without it an operator cannot tell a
								     dongle with no SIM in it from one that is simply idle — the
								     two look identical from this side of the USB link. Every
								     segment is a real reading; an unread field renders nothing
								     rather than a placeholder. -->
								{#if adminSegments.length > 0}
									<p
										class="text-muted-foreground/80 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs"
										data-testid="router-admin-facts"
									>
										{#each adminSegments as segment, segmentIndex (segment.id)}
											{#if segmentIndex > 0}
												<span aria-hidden="true">·</span>
											{/if}
											<span data-testid={segment.id}>
												{segment.label}
												{#if segment.value}
													<code class="font-mono">{segment.value}</code>
												{/if}
											</span>
										{/each}
									</p>
								{/if}
								<!-- The next three tables are the SAME `DiagnosticsBlock`
								     `RouterDongleDialog` renders, so the row and the dialog cannot
								     drift into two shapes for one device's readings. `rowPrefix` is
								     what lets two of them share the `router-detail-` row vocabulary
								     while keeping the distinct section ids the operator-text scan
								     excludes by selector.

								     Everything else the dongle said about its own radio and its own
								     box. Every row is a field the DEVICE published; a field it did
								     not state produces no row at all, so this block is as short as
								     the device is quiet — on the bench that is four rows for a
								     SIM-less HiLink and a dozen for a registered UFI. -->
								{#if adminDetails.length > 0}
									<DiagnosticsBlock
										diagnostics={NO_DERIVED_ROWS}
										extra={adminDetails}
										name="router-admin-details"
										rowPrefix="router-detail"
										title={m["network.routerCellular.detail.title"]()}
									/>
								{/if}
								<!-- The same readings in the DEVICE's own spelling — a raw band
								     token (`B4`, `LTE_BAND_3`), a serving-cell id, a vendor's
								     numeric mode index. They are split out rather than dropped
								     (§3 OL-3) and the block is MARKED as diagnostics (OL-4), so
								     the operator-text scan can exclude it by selector instead of
								     by knowing which of two dozen field ids happen to be raw. -->
								{#if adminDiagnostics.length > 0}
									<DiagnosticsBlock
										diagnostics={NO_DERIVED_ROWS}
										extra={adminDiagnostics}
										name="router-admin-diagnostics"
										rowPrefix="router-detail"
										title={m["network.routerCellular.diagnosticsTitle"]()}
									/>
								{/if}
								<!-- The dongle's OWN accounting. It is labelled as the device's
								     rather than CeraLive's, and stated NOT to be the bond's rate,
								     because a byte total sitting under a cellular row is exactly
								     what an operator would otherwise read as throughput —
								     BondedLinksSection owns that, from what the sender measured. -->
								{#if adminTraffic.length > 0}
									<DiagnosticsBlock
										description={m["network.routerCellular.traffic.note"]()}
										diagnostics={NO_DERIVED_ROWS}
										extra={adminTraffic}
										name="router-admin-traffic"
										rowPrefix="router-traffic"
										title={m["network.routerCellular.traffic.title"]()}
									/>
								{/if}
							</div>
						</div>
					</div>
					{/snippet}
				</NetworkRow>
			{/each}
		{/if}
	</div>
</section>

{#if confirming}
	{const stableKey = $derived(confirming.stableKey)}
	{const action = $derived(confirming.action)}
	{const gone = $derived(action === 'gone')}
	<!-- Closes on the press (the wait shows in the notice), and by itself when its block is
	     resolved elsewhere. It names the block by key, so the modem may leave its row. -->
	<AlertDialog.Root
		open={confirmOpen && confirmBlock !== undefined && offeredActions(confirmBlock).includes(action)}
		onOpenChange={(open) => (confirmOpen = open)}
	>
		<AlertDialog.Content
			class="max-h-[85svh] overflow-y-auto"
			data-testid="mutation-block-confirm"
			onCloseAutoFocus={(event) => {
				event.preventDefault();
				focusNotice(stableKey, action);
			}}
		>
			<AlertDialog.Header>
				<AlertDialog.Title>{confirming.label}</AlertDialog.Title>
				<AlertDialog.Description>
					<span class="text-foreground block font-medium">
						<bdi>{confirming.subject}</bdi>
						{#if confirming.changeKey}· {t(confirming.changeKey)}{/if}
					</span>
					{gone ? m["network.block.goneConfirm"]() : m["network.block.keepConfirm"]()}
					{#if !isConnected}
						<span class="text-foreground mt-2 block" id="mutation-block-confirm-offline">
							{m["connection.lost"]()}
						</span>
					{/if}
				</AlertDialog.Description>
			</AlertDialog.Header>
			<AlertDialog.Footer>
				<AlertDialog.Cancel class="min-h-11">{m["dialog.cancel"]()}</AlertDialog.Cancel>
				<AlertDialog.Action
					class="min-h-11 whitespace-normal aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
					aria-describedby={isConnected ? undefined : 'mutation-block-confirm-offline'}
					aria-disabled={isConnected ? undefined : 'true'}
					data-testid="mutation-block-confirm-action"
					variant={gone ? 'destructive' : 'default'}
					onclick={() => {
						if (!isConnected) return;
						confirmOpen = false;
						void act(stableKey, action);
					}}
				>
					{confirming.label}
				</AlertDialog.Action>
			</AlertDialog.Footer>
		</AlertDialog.Content>
	</AlertDialog.Root>
{/if}
