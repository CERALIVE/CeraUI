/**
 * The data-usage POLICY form ↔ wire conversion, kept pure and rune-free.
 *
 * The policy is two numbers an operator sets; the wire carries bytes and a day
 * index. Everything fiddly about that round trip lives here so the dialog stays
 * declarative and the edge cases are unit-testable:
 *
 *  - The threshold is entered in the SAME unit the meter renders. `formatBytes`
 *    steps by 1024 while labelling the step "GB", so a threshold entered as "5"
 *    has to be 5 × 1024³ or the operator's own limit would read back as "4.7 GB"
 *    beside the bar it draws. Matching the rendered vocabulary beats being right
 *    about SI when the two are on screen together.
 *  - EMPTY IS A REAL VALUE, distinct from unchanged: it means "no limit", and it
 *    has to reach the wire as an explicit `null` so the device clears the stored
 *    policy rather than keeping the previous number.
 *  - …but EMPTY AND UNTOUCHED IS A THIRD THING, and conflating it with the second
 *    is how a partial save drops a bound the operator never looked at. See
 *    {@link diffUsagePolicyWireFields}.
 *  - WHAT THE DEVICE STORES AND WHAT THE OPERATOR TYPED ARE TWO FACTS. One open
 *    form can send several saves whose answers come late or out of order, so the
 *    first is tracked per bound in {@link KnownUsagePolicy} and the second is
 *    only ever read off the form.
 */

/** The dialog's editable representation. Empty string means "not set". */
export interface UsagePolicyForm {
	readonly cycleDay: string;
	readonly thresholdGb: string;
}

/**
 * The tri-state wire fields `modems.configure` accepts.
 *
 * BOTH FIELDS ARE OPTIONAL, and that optionality is the contract rather than
 * defensive typing: the device reads `undefined` as "leave the persisted bound
 * alone" and `null` as "clear it" (`apps/backend/.../usage-policy.ts`
 * `writeUsagePolicy`, and modem-stack's `setUsagePolicy` behind it). A shape
 * that could only ever say `number | null` can express two of the three states,
 * and the one it cannot express is the one an untouched field needs.
 */
export interface UsagePolicyWireFields {
	readonly data_usage_cycle_day?: number | null;
	readonly data_usage_threshold_bytes?: number | null;
}

const GB = 1024 ** 3;

/** Every selectable cycle day, in operator order. */
export const CYCLE_DAY_OPTIONS: readonly number[] = Array.from(
	{ length: 31 },
	(_, index) => index + 1,
);

/** Seed the form from the policy the device reports. */
export function readUsagePolicyForm(policy?: {
	cycle_day?: number;
	threshold_bytes?: number;
}): UsagePolicyForm {
	return {
		cycleDay: policy?.cycle_day === undefined ? "" : String(policy.cycle_day),
		thresholdGb:
			policy?.threshold_bytes === undefined
				? ""
				: formatThresholdGb(policy.threshold_bytes),
	};
}

/**
 * Bytes → the GB string the input shows.
 *
 * Trailing zeros are trimmed so a round 5 GiB reads "5" rather than "5.00" — an
 * operator who typed "5" must find "5" when they come back, or the field looks
 * like the device rewrote their answer.
 */
export function formatThresholdGb(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "";
	const gb = bytes / GB;
	return String(Number(gb.toFixed(2)));
}

/** True when the entered threshold cannot become a non-negative byte count. */
export function isThresholdInvalid(thresholdGb: string): boolean {
	const trimmed = thresholdGb.trim();
	if (trimmed === "") return false;
	const parsed = Number(trimmed);
	return !Number.isFinite(parsed) || parsed < 0;
}

/**
 * Project the form onto the wire fields, stating BOTH, or `undefined` if invalid.
 *
 * This is the "the operator answered both questions" form, and it is what a
 * caller with no seeded baseline gets. It cannot express "leave this one alone",
 * so a dialog that has a baseline must use {@link diffUsagePolicyWireFields}.
 */
export function toUsagePolicyWireFields(
	form: UsagePolicyForm,
): UsagePolicyWireFields | undefined {
	if (isThresholdInvalid(form.thresholdGb)) return undefined;
	const day = parseCycleDay(form.cycleDay);
	if (day === INVALID) return undefined;
	return {
		data_usage_cycle_day: day,
		data_usage_threshold_bytes: parseThresholdBytes(form.thresholdGb),
	};
}

/**
 * The TRI-STATE projection: what changed, and nothing else.
 *
 * A field the operator did not touch is OMITTED, so the device leaves whatever
 * it has on file alone. That is not a nicety — the form is seeded once on the
 * open edge and is deliberately not live-synced, so a dialog opened before the
 * policy block arrived holds an empty cycle-day field for a modem that has one.
 * Stating that empty field as an explicit `null` would clear a bound the
 * operator never looked at, on a save they made about the threshold.
 *
 * Comparing against the SEEDED form rather than against the persisted policy is
 * what separates "still empty because nobody typed here" from "emptied on
 * purpose": only the second is a `null`, and only the seeded baseline can tell
 * them apart.
 *
 * A baseline of `undefined` is a bound nobody can vouch for, because a save sent
 * it and has no answer. It is stated again rather than assumed.
 */
export function diffUsagePolicyWireFields(
	seeded: Readonly<Record<UsagePolicyBound, string | undefined>>,
	current: UsagePolicyForm,
): UsagePolicyWireFields | undefined {
	if (isThresholdInvalid(current.thresholdGb)) return undefined;
	const day = parseCycleDay(current.cycleDay);
	if (day === INVALID) return undefined;

	return {
		...(differs(seeded.cycleDay, current.cycleDay)
			? { data_usage_cycle_day: day }
			: {}),
		...(differs(seeded.thresholdGb, current.thresholdGb)
			? { data_usage_threshold_bytes: parseThresholdBytes(current.thresholdGb) }
			: {}),
	};
}

export type UsagePolicyBound = keyof UsagePolicyForm;

function differs(stored: string | undefined, value: string): boolean {
	return stored === undefined || stored.trim() !== value.trim();
}

/**
 * What one open form knows about a bound the device stores.
 *
 * Saves are answered one by one and in any order, so each unanswered save is kept
 * by number. Refusing one says nothing about another that may still have landed.
 */
interface KnownBound {
	/** The last value the device vouched for, before any unanswered save. */
	readonly settled: string;
	/** The save that reported `settled`. An older receipt is not news. */
	readonly asOf: number;
	/** Saves that sent this bound and have no answer. Each may have stored it. */
	readonly unanswered: readonly number[];
	/** The newest receipt, held while a later save that sent this bound is unanswered. */
	readonly receipt?: {
		readonly save: number;
		readonly sent: string;
		readonly stored: string;
	};
}
export type KnownUsagePolicy = Readonly<Record<UsagePolicyBound, KnownBound>>;

function eachBound<T>(
	read: (bound: UsagePolicyBound) => T,
): Record<UsagePolicyBound, T> {
	return { cycleDay: read("cycleDay"), thresholdGb: read("thresholdGb") };
}

/** A form just read from the device. Answers to saves before `asOf` are not its. */
export function knownFromForm(
	form: UsagePolicyForm,
	asOf: number,
): KnownUsagePolicy {
	return eachBound((bound) => ({
		settled: form[bound],
		asOf,
		unanswered: [],
	}));
}

function storedBound(known: KnownBound): string | undefined {
	return known.unanswered.length === 0 ? known.settled : undefined;
}

export function storedBounds(
	known: KnownUsagePolicy,
): Record<UsagePolicyBound, string | undefined> {
	return eachBound((bound) => storedBound(known[bound]));
}

/** Does the operator have an edit here that the device is not known to hold? */
export function hasBoundEdit(
	known: KnownUsagePolicy,
	form: UsagePolicyForm,
	bound: UsagePolicyBound,
): boolean {
	return differs(storedBound(known[bound]), form[bound]);
}

/** The save numbered `save` sent `change`, so those bounds are unknown until it is answered. */
export function knownAfterSend(
	known: KnownUsagePolicy,
	change: UsagePolicyWireFields,
	save: number,
): KnownUsagePolicy {
	const sent = (bound: KnownBound) => ({
		...bound,
		unanswered: [...bound.unanswered, save],
	});
	return {
		cycleDay:
			change.data_usage_cycle_day === undefined
				? known.cycleDay
				: sent(known.cycleDay),
		thresholdGb:
			change.data_usage_threshold_bytes === undefined
				? known.thresholdGb
				: sent(known.thresholdGb),
	};
}

/**
 * The save numbered `save` was answered. `stored` is the device's full snapshot
 * after it, or absent when the device refused it and so stored nothing.
 */
export function knownAfterAnswer(
	known: KnownUsagePolicy,
	form: UsagePolicyForm,
	answer: {
		readonly save: number;
		readonly sent: UsagePolicyForm;
		readonly stored?: UsagePolicyForm | undefined;
	},
): { readonly known: KnownUsagePolicy; readonly form: UsagePolicyForm } {
	const { save, sent, stored } = answer;
	const answered = eachBound((bound) => {
		const before = known[bound];
		if (stored === undefined) {
			const unanswered = before.unanswered.filter((order) => order !== save);
			return settleBound({ ...before, unanswered }, form[bound]);
		}
		if (save < (before.receipt?.save ?? before.asOf)) {
			return { known: before, value: form[bound] };
		}
		const receipt = { save, sent: sent[bound], stored: stored[bound] };
		return settleBound({ ...before, receipt }, form[bound]);
	});
	return {
		known: eachBound((bound) => answered[bound].known),
		form: eachBound((bound) => answered[bound].value),
	};
}

/**
 * Act on the held receipt once no later save could have replaced what it says.
 *
 * A bound without an edit follows the device in BOTH places, the form and the
 * baseline. Moving only one of them would make an untouched bound look edited,
 * and the next save would write it. An edit stays on the form, and only the
 * baseline under it moves.
 *
 * The exception is a bound the form showed as not set. The operator never saw the
 * value reported now, so emptying the field again is undoing, not clearing.
 */
function settleBound(
	known: KnownBound,
	value: string,
): { readonly known: KnownBound; readonly value: string } {
	const { receipt } = known;
	if (!receipt || known.unanswered.some((save) => save > receipt.save)) {
		return { known, value };
	}
	const stored = storedBound(known);
	const follows = !differs(stored, value) || value === receipt.sent;
	const neverShown = stored === "" && !follows;
	return {
		known: {
			settled: neverShown ? "" : receipt.stored,
			asOf: receipt.save,
			unanswered: [],
		},
		value: follows ? receipt.stored : value,
	};
}

/** Sentinel for a cycle-day entry outside 1..31, kept off the `null` channel. */
const INVALID = Symbol("invalid-cycle-day");

function parseCycleDay(raw: string): number | null | typeof INVALID {
	const day = raw.trim();
	if (day === "") return null;
	const parsed = Number(day);
	if (!Number.isInteger(parsed) || parsed < 1 || parsed > 31) return INVALID;
	return parsed;
}

function parseThresholdBytes(raw: string): number | null {
	const threshold = raw.trim();
	return threshold === "" ? null : Math.round(Number(threshold) * GB);
}
