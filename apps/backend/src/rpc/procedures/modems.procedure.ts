import { radioHealthListSchema } from "@ceraui/rpc/schemas";
import { getRadioHealth } from "../../modules/modems/radio-health-runtime.ts";
/**
 * Modems Procedures
 * Wraps existing modem logic from modules/modems/
 */

import {
	CAPABILITY_MODULE_CONFIG_KEY,
	fccUnlockOptionsInputSchema,
	fccUnlockOptionsOutputSchema,
	isCapabilityGateEnabled,
	modemApnHelpInputSchema,
	modemApnHelpOutputSchema,
	modemBandsInputSchema,
	modemBandsOutputSchema,
	modemCapabilitiesOutputSchema,
	modemConfigInputSchema,
	modemConfigOutputSchema,
	modemGpsInputSchema,
	modemGpsOutputSchema,
	modemListSchema,
	modemMutationAckInputSchema,
	modemMutationAckOutputSchema,
	modemMutationDecommissionInputSchema,
	modemMutationListOutputSchema,
	modemMutationRebaselineInputSchema,
	modemScanInputSchema,
	modemScanOutputSchema,
	modemSmsInputSchema,
	modemSmsOutputSchema,
	modemUssdInputSchema,
	modemUssdOutputSchema,
	readCapabilityGates,
	setFccUnlockInputSchema,
	setFccUnlockOutputSchema,
	setFiveGPreferenceInputSchema,
	setFiveGPreferenceOutputSchema,
	setModemBandsInputSchema,
	setModemBandsOutputSchema,
	setModemCapabilityInputSchema,
	setModemCapabilityOutputSchema,
	setModemGpsInputSchema,
	setModemGpsOutputSchema,
	setUsbModeInputSchema,
	setUsbModeOutputSchema,
	simPin2UnlockInputSchema,
	simPin2UnlockOutputSchema,
	simPukUnlockInputSchema,
	simPukUnlockOutputSchema,
	simUnlockInputSchema,
	simUnlockOutputSchema,
	usbModeOptionsInputSchema,
	usbModeOptionsOutputSchema,
	ussdCancelInputSchema,
	ussdInitiateInputSchema,
	ussdRespondInputSchema,
} from "@ceraui/rpc/schemas";
import { os } from "@orpc/server";

import { logger } from "../../helpers/logger.ts";
import {
	mockAttemptSimPin2Unlock,
	mockAttemptSimPukUnlock,
	mockAttemptSimUnlock,
	shouldMockModems,
} from "../../mocks/providers/modems.ts";
import { getConfig, saveConfig } from "../../modules/config.ts";
import {
	refreshBandCapability,
	resolveBandSku,
} from "../../modules/modems/band-capability.ts";
import { applyBandLock, unlockedFrom } from "../../modules/modems/band-lock.ts";
import { IMPLEMENTED_MODEM_CAPABILITY_MODULES } from "../../modules/modems/capability-evidence.ts";
import {
	readFccUnlockState,
	setFccUnlockEnabled,
} from "../../modules/modems/fcc-unlock.ts";
import { applyFiveGPreference } from "../../modules/modems/five-g-apply.ts";
import { readModemGps, setModemGps } from "../../modules/modems/gps.ts";
import {
	mmGetModemPorts,
	type SimPukUnlockResult,
	type SimUnlockResult,
	unlockSimPin,
	unlockSimPuk,
} from "../../modules/modems/mmcli.ts";
import { dispatchModemNetworkScan } from "../../modules/modems/modem-network-scan.ts";
import { readReadyModemSim } from "../../modules/modems/modem-registration.ts";
import {
	broadcastModems,
	getCommittedModemsWireMessage,
} from "../../modules/modems/modem-status.ts";
import { getModem, setModem } from "../../modules/modems/modems-state.ts";
import {
	acknowledgeMutation,
	decommissionMutation,
	rebaselineMutation,
} from "../../modules/modems/mutation-acknowledge.ts";
import { operatorMutationBlocks } from "../../modules/modems/mutation-block-list.ts";
import {
	modemStableKeyForId,
	modemStableKeyForMmTarget,
} from "../../modules/modems/mutation-identity.ts";
import {
	beginModemMutation,
	withModemMutation,
} from "../../modules/modems/mutation-lease.ts";
import { modemOperationOutcomeFromError } from "../../modules/modems/operation-outcome.ts";
import { loadProviderApnCatalog } from "../../modules/modems/provider-apn.ts";
import {
	type SimPin2UnlockResult,
	unlockSimPin2,
} from "../../modules/modems/sim-pin2.ts";
import { clearSimPin, storeSimPin } from "../../modules/modems/sim-secrets.ts";
import { readSmsInboxForBackend } from "../../modules/modems/sms-backend.ts";
import { resolveUsbModeOptions } from "../../modules/modems/usb-mode-certification.ts";
import {
	getUsbModeDispatchDeps,
	runUsbModeTransition,
} from "../../modules/modems/usb-mode-transition.ts";
import {
	cancelModemUssd,
	initiateModemUssd,
	readModemUssd,
	respondModemUssd,
} from "../../modules/modems/ussd.ts";
import { withModemUpdateLock } from "../../modules/network/state/device-lock.ts";
import { isRecoveryPending } from "../../modules/streaming/recovery-barrier.ts";
import { getIsStreaming } from "../../modules/streaming/streaming.ts";
import { isRealDevice } from "../../modules/system/device-detection.ts";
import { authMiddleware } from "../middleware/auth.middleware.ts";
import { cellularReadyMiddleware } from "../middleware/cellular.middleware.ts";
import type { RPCContext } from "../types.ts";
import { configureModem } from "./modems-configure.ts";

// Base procedure with context
const baseProcedure = os.$context<RPCContext>();

// Authenticated procedure. Exported because the credential/lock surface must
// build from it directly — see `modems-credentials.procedure.ts` for why those
// three deliberately skip the cellular readiness gate below.
export const authedProcedure = baseProcedure.use(authMiddleware);

// Procedures that read the live cellular backend must pass this readiness gate.
export const modemProcedure = authedProcedure.use(cellularReadyMiddleware);

/**
 * Get all modems procedure
 */
export const getRadioHealthProcedure = modemProcedure
	.output(radioHealthListSchema)
	.handler(() =>
		radioHealthListSchema.parse(
			getRadioHealth(getCommittedModemsWireMessage()),
		),
	);

export const getAllModemsProcedure = modemProcedure
	.output(modemListSchema)
	.handler(() => {
		return modemListSchema.parse(getCommittedModemsWireMessage());
	});

function blocksData(lock: unknown): boolean {
	return lock === "sim-pin" || lock === "sim-puk";
}

// Snapshot values, not the mutable row. A status refresh can replace the row
// without changing the SIM, and a reused MM index can point at a different SIM.
function apnHelpTarget(id: number) {
	const modem = getModem(id);
	if (
		!modem?.ifname ||
		modem.removed ||
		!modem.iccid?.trim() ||
		modem.sim_presence === "absent" ||
		blocksData(modem.sim_lock?.required)
	)
		return undefined;

	const published = getCommittedModemsWireMessage()[id];
	const key = modemStableKeyForId(id);
	if (
		!published ||
		published.device_class === "router-ethernet" ||
		published.ifname !== modem.ifname ||
		published.iccid !== modem.iccid ||
		published.sim_presence === "absent" ||
		blocksData(published.sim_lock?.required) ||
		(key && published.stable_key && published.stable_key !== key)
	)
		return undefined;

	return {
		ifname: modem.ifname,
		iccid: modem.iccid,
		device: modem.device_identifier,
		sim: modem.sim_object,
		key,
		publishedKey: published.stable_key,
	};
}

export const getApnHelpProcedure = modemProcedure
	.input(modemApnHelpInputSchema)
	.output(modemApnHelpOutputSchema)
	.handler(async ({ input: { device } }) => {
		const unavailable = { kind: "unavailable" } as const;
		if (shouldMockModems()) return unavailable;
		const target = apnHelpTarget(device);
		if (!target) return unavailable;

		const lookup = await loadProviderApnCatalog();
		if (!lookup) return unavailable;
		const fresh = await readReadyModemSim(device, "private");
		if (!fresh || fresh === "unreadable") return unavailable;

		const current = apnHelpTarget(device);
		const { modemInfo, simInfo } = fresh;
		const port = modemInfo["modem.generic.ports"].find((value) =>
			value.endsWith(" (net)"),
		);
		if (
			!current ||
			current.ifname !== target.ifname ||
			current.iccid !== target.iccid ||
			(target.key && current.key !== target.key) ||
			(target.publishedKey && current.publishedKey !== target.publishedKey) ||
			(target.sim && current.sim !== target.sim) ||
			(target.device && current.device !== target.device) ||
			(current.sim && current.sim !== modemInfo["modem.generic.sim"]) ||
			(current.device &&
				current.device !== modemInfo["modem.generic.device-identifier"]) ||
			port !== `${target.ifname} (net)` ||
			simInfo["sim.properties.iccid"] !== target.iccid ||
			("modem.generic.unlock-required" in modemInfo &&
				blocksData(modemInfo["modem.generic.unlock-required"]))
		)
			return unavailable;

		return lookup(simInfo["sim.properties.operator-code"]);
	});

/** Configure modem through the shared mutation and applied-state handler. */
export const configureModemProcedure = modemProcedure
	.input(modemConfigInputSchema)
	.output(modemConfigOutputSchema)
	.handler(({ input }) => configureModem(input));

/**
 * Scan modem networks procedure
 */
export const scanModemProcedure = modemProcedure
	.input(modemScanInputSchema)
	.output(modemScanOutputSchema)
	.handler(async ({ input }) => {
		// A 3GPP network scan drops the modem's registration for its duration, so
		// it takes the mutation lease like every other disruptive path — it is not
		// journaled, because it restores itself and has no pre-state to put back.
		// Admission returns immediately; the mutation lease remains held by the
		// completion promise and the terminal outcome is published with its scan
		// generation. The modem update lock is not held across a minutes-long sweep.
		const id = Number(input.device);
		if (getModem(id)?.is_scanning) {
			return { success: false, scanFailure: "already_scanning" };
		}
		const acquired = beginModemMutation(modemStableKeyForId(id));
		if (!acquired.ok) {
			return { success: false, mutationRefusal: acquired.refusal };
		}
		const dispatched = dispatchModemNetworkScan(id);
		if (!dispatched.ok) {
			acquired.lease.release();
			return { success: false, scanFailure: dispatched.reason };
		}
		void dispatched.completed.then(
			() => acquired.lease.release(),
			() => acquired.lease.release(),
		);
		return { success: true, scanGeneration: dispatched.generation };
	});

function modemRuntimeId(modemPath: string): number {
	const pathId = modemPath.split("/").at(-1);
	return Number.parseInt(pathId ?? modemPath, 10);
}

function clearCachedSimLock(modemId: number): void {
	const modem = getModem(modemId);
	if (modem === undefined) return;
	const { sim_lock: _staleSimLock, ...unlockedModem } = modem;
	setModem(modemId, unlockedModem);
}

/**
 * Submit a SIM PIN to unlock a PIN-locked modem.
 *
 * Runs under `withModemUpdateLock` so the unlock is serialized against the
 * modem update loop — the PIN is submitted before any (re)registration poll can
 * race it. In mock/dev mode there is no PIN-locked hardware, so we route the
 * submit through the deterministic mock SIM state machine
 * ({@link mockAttemptSimUnlock}) — the `modem-pin-locked` scenario seeds a
 * PIN-locked modem (fixture PIN "0000") so the full unlock/PUK flow works
 * end-to-end in dev. The `remember`/`storeSimPin`/`clearSimPin` persistence
 * branch is real-device only — it never runs under mocks (no `/run/ceralive`
 * writes on a dev host).
 */
export const unlockSimProcedure = modemProcedure
	.input(simUnlockInputSchema)
	.output(simUnlockOutputSchema)
	.handler(async ({ input }) => {
		let result: SimUnlockResult;
		if (shouldMockModems()) {
			result = mockAttemptSimUnlock(input.modemPath, input.pin);
		} else {
			let mutationResult: SimUnlockResult | undefined;
			const guarded = await withModemMutation(
				modemStableKeyForMmTarget(input.modemPath),
				async () => {
					await withModemUpdateLock(async () => {
						mutationResult = await unlockSimPin(input.modemPath, input.pin);
					});
				},
			);
			if (!guarded.ok) {
				return { state: "error" as const, mutationRefusal: guarded.refusal };
			}
			result = mutationResult ?? { state: "error" };

			// Opt-in "remember PIN": persist ONLY a confirmed-correct PIN to the
			// chmod-600 tmpfs secrets file (never config.json) so boot auto-unlock has
			// it. `remember: false` opts back out and clears any stored PIN; an absent
			// flag leaves the stored PIN untouched. Persistence never fails the unlock.
			if (result.state === "success" && input.remember !== undefined) {
				try {
					if (input.remember) {
						await storeSimPin(input.pin);
					} else {
						await clearSimPin();
					}
				} catch (err) {
					logger.warn(`SIM PIN remember toggle failed: ${err}`);
				}
			}
		}

		if (result.state === "success") {
			const modemId = modemRuntimeId(input.modemPath);
			clearCachedSimLock(modemId);
			broadcastModems({ [modemId]: true });
		}

		return result;
	});

/**
 * Submit a SIM PUK + new PIN to recover a PUK-locked modem.
 *
 * The companion to {@link unlockSimProcedure} for the case where wrong-PIN
 * attempts are exhausted and only the carrier PUK can restore the SIM. Runs
 * under `withModemUpdateLock` so the submit is serialized against the modem
 * update loop. In mock/dev mode there is no PUK-locked hardware, so we route the
 * submit through the deterministic mock SIM state machine
 * ({@link mockAttemptSimPukUnlock}) — exhausting the PIN attempts in the
 * `modem-pin-locked` scenario trips the SIM to PUK-locked, and the fixture PUK
 * "12345678" recovers it, so the full PUK flow works end-to-end in dev.
 */
export const unlockSimPukProcedure = modemProcedure
	.input(simPukUnlockInputSchema)
	.output(simPukUnlockOutputSchema)
	.handler(async ({ input }) => {
		let result: SimPukUnlockResult;
		if (shouldMockModems()) {
			result = mockAttemptSimPukUnlock(input.modemPath, input.puk);
		} else {
			result = { success: false, error: "error" };
			const guarded = await withModemMutation(
				modemStableKeyForMmTarget(input.modemPath),
				async () => {
					await withModemUpdateLock(async () => {
						result = await unlockSimPuk(
							input.modemPath,
							input.puk,
							input.newPin,
						);
					});
				},
			);
			if (!guarded.ok) {
				return {
					success: false,
					error: "error" as const,
					mutationRefusal: guarded.refusal,
				};
			}
		}
		if (result.success) {
			const modemId = modemRuntimeId(input.modemPath);
			clearCachedSimLock(modemId);
			broadcastModems({ [modemId]: true });
		}
		return result;
	});

/**
 * Verify a SIM's PIN2 — the Fixed-Dialling-Number / call-cost credential.
 *
 * Deliberately NOT a variant of {@link unlockSimProcedure}. PIN2 does not gate
 * registration or data (ModemManager never marks such a modem LOCKED), and it
 * cannot travel over mmcli at all, because ModemManager exposes no PIN2
 * operation — the submit runs over libqmi's UIM service instead. The full
 * evidence for both claims is in `modules/modems/sim-pin2.ts`.
 *
 * Runs under `withModemUpdateLock` for the same reason the PIN1 path does: the
 * submit must not race the modem update loop. The QMI device node is resolved
 * from ModemManager's own port list rather than assumed, so on a multi-modem
 * board one SIM's PIN2 can never be submitted against another's card.
 */
export const unlockSimPin2Procedure = modemProcedure
	.input(simPin2UnlockInputSchema)
	.output(simPin2UnlockOutputSchema)
	.handler(async ({ input }) => {
		let result: SimPin2UnlockResult;
		if (shouldMockModems()) {
			result = mockAttemptSimPin2Unlock(input.modemPath, input.pin2);
		} else {
			// The lease is taken BEFORE the port read, not after: reading ModemManager's
			// port list is the first step of this transaction, and a device whose ports
			// cannot be read must still answer WHY it refused rather than collapsing
			// into a bare `error` that hides a held lease.
			let mutationResult: SimPin2UnlockResult | undefined;
			const guarded = await withModemMutation(
				modemStableKeyForMmTarget(input.modemPath),
				async () => {
					const ports = await mmGetModemPorts(input.modemPath);
					if (ports === undefined) return;
					await withModemUpdateLock(async () => {
						mutationResult = await unlockSimPin2(
							input.modemPath,
							input.pin2,
							ports,
						);
					});
				},
			);
			if (!guarded.ok) {
				return { state: "error" as const, mutationRefusal: guarded.refusal };
			}
			result = mutationResult ?? { state: "error" };

			if (result.state === "success") {
				// EXACTLY ONE re-discovery, the `modems.setUsbMode` precedent: the
				// regular loop only broadcasts every 30 s, so without this a verified
				// PIN2 leaves the row claiming a lock for up to half a minute. Runs
				// after the update lock is released — it is not reentrant.
				const { discoverModems } = await import(
					"../../modules/modems/modem-update-loop.ts"
				);
				await discoverModems();
			}
		}

		if (result.state === "success") {
			const modemId = modemRuntimeId(input.modemPath);
			clearCachedSimLock(modemId);
			broadcastModems({ [modemId]: true });
		}

		return result;
	});

/**
 * Read a modem's stored SMS inbox, newest first and capped.
 *
 * `modemProcedure`-gated like every modem procedure, and READ-ONLY for good.
 * `sms-backend.ts` selects the package D-Bus observation port or the retained
 * mmcli rollback reader from the composition root's committed backend. Neither
 * path adds a provisioning gate, streaming interlock, or confirmation because
 * neither path mutates the modem.
 *
 * A refusal is NEVER flattened into an empty inbox: `{success: true, messages:
 * []}` means this modem has an inbox and it is empty, and nothing else.
 */
export const getModemSmsProcedure = modemProcedure
	.input(modemSmsInputSchema)
	.output(modemSmsOutputSchema)
	.handler(async ({ input }) => {
		const result = await readSmsInboxForBackend(input.device);
		if (!result.ok) {
			return { success: false, error: result.reason };
		}
		return { success: true, messages: result.messages };
	});

/**
 * Read GNSS capability, whether it is on, and the CURRENT fix.
 *
 * It takes NO mutation lease — it mutates nothing, the `modems.getAll`/`getSms`
 * rule — but it is NOT a pure read either: it advances the bounded no-fix and
 * stale-fix state machine, which is what makes an antenna-less modem reach an
 * honest terminal `no-fix` instead of leaving a caller polling a spinner.
 *
 * A refusal is never flattened into a `no-fix` state: `unsupported` means this
 * modem has no GNSS receiver at all, and rendering that as "searching" would
 * leave an operator waiting on hardware that will never answer.
 */
export const getModemGpsProcedure = modemProcedure
	.input(modemGpsInputSchema)
	.output(modemGpsOutputSchema)
	.handler(async ({ input }) => {
		const result = await readModemGps(input.device);
		if (!result.success) {
			return { success: false, error: result.error };
		}
		return { success: true, status: result.status, state: result.state };
	});

/**
 * Switch the modem's GNSS sources on or off.
 *
 * Runs under the capability-module mutation lease and is deliberately NOT
 * journaled — `Location.Setup` touches no bearer, so there is no bond link a
 * crash-surviving rollback would have to restore. Disabling CLEARS the held fix.
 */
export const setModemGpsProcedure = modemProcedure
	.input(setModemGpsInputSchema)
	.output(setModemGpsOutputSchema)
	.handler(({ input }) => setModemGps(input.device, input.enabled));

/**
 * Which USB composition modes this modem may be offered — a pure READ, and the
 * gate that decides whether a switch control renders at all.
 *
 * It takes NO mutation lease (it mutates nothing — the `modems.getAll`/`getSms`
 * rule) and it runs through {@link getUsbModeDispatchDeps}, so the set it offers
 * is resolved by the SAME identity resolver, gated on the SAME provisioning and
 * live-state reads, and matched against the SAME catalog `setUsbMode` will gate
 * on.
 *
 * It DOES answer the provisioning question, and answering it does not collapse
 * the two states — the distinction moved from "which surface knows" to "which
 * treatment the suppression gets". `provisioning-disabled` and
 * `blocked-by-state` are LIFTABLE conditions and render as a disabled control
 * carrying its reason; every other suppression is a property of the device and
 * renders no control at all. The frontend's own `config.modem_provisioning`
 * tristate is retained beside it for a backend that predates this answer.
 */
export const getUsbModeOptionsProcedure = modemProcedure
	.input(usbModeOptionsInputSchema)
	.output(usbModeOptionsOutputSchema)
	.handler(async ({ input }) => {
		if (shouldMockModems()) {
			const { getMockUsbModeOptions } = await import(
				"../../mocks/providers/modems.ts"
			);
			return getMockUsbModeOptions(input.device);
		}
		if (!(await isRealDevice())) {
			return { certified: [], suppressed: "unavailable_in_emulated_mode" };
		}
		return resolveUsbModeOptions(input.device, getUsbModeDispatchDeps());
	});

/**
 * Whether this modem's MODEL has an FCC-unlock procedure, and whether the
 * operator opted in — a pure READ, taking no lease (the `modems.getAll`/`getSms`
 * rule) and resolving through the SAME catalog the write path gates on.
 */
export const getFccUnlockProcedure = modemProcedure
	.input(fccUnlockOptionsInputSchema)
	.output(fccUnlockOptionsOutputSchema)
	.handler(async ({ input }) => readFccUnlockState(input.device));

/**
 * Opt a MODEL in or out of ModemManager's FCC auto-unlock.
 *
 * The gate order mirrors `setUsbMode`'s and is the contract: the emulated-mode
 * check runs before the streaming one because a dev host has no radio to
 * re-probe either way, and answering `streaming_active` there would be a lie
 * about why. Everything past those two — the capability gate, the per-device
 * lease, the durable journal, the coverage refusal — lives in
 * `modules/modems/fcc-unlock.ts`, where the identity behind the selector is
 * resolved once and used for all of them.
 */
export const setFccUnlockProcedure = modemProcedure
	.input(setFccUnlockInputSchema)
	.output(setFccUnlockOutputSchema)
	.handler(async ({ input }) => {
		if (!(await isRealDevice())) {
			return { success: false, error: "unavailable_in_emulated_mode" } as const;
		}
		if (getIsStreaming()) {
			return { success: false, refusal: "streaming_active" } as const;
		}
		try {
			return await setFccUnlockEnabled(input.device, input.enabled);
		} catch (err) {
			logger.error(
				`modems.setFccUnlock(${input.device} → ${input.enabled}) threw`,
				{ module: "modems", err },
			);
			return {
				success: false,
				error: "write_failed",
				operation: modemOperationOutcomeFromError(err),
			} as const;
		}
	});

/**
 * Switch a modem's USB composition mode.
 *
 * The gate order below is the contract, not an implementation detail. The
 * provisioning check runs FIRST and at the RPC layer, so a device that has never
 * been provisioned refuses a direct RPC call exactly as it refuses a UI one —
 * hiding the control would only hide it from the UI. The emulated-mode check runs
 * before the streaming check because there is no hardware to transition either
 * way, and answering `streaming_active` on a dev host would be a lie about why.
 *
 * The interlock lease is the FOURTH gate and covers a window `getIsStreaming()`
 * structurally cannot: a stream that has been ADMITTED but has not yet reached
 * PLAYING has already spawned its sender against a link list a re-enumeration is
 * about to invalidate. The two gates are kept side by side because they cover
 * DISJOINT windows, and both answer the same `streaming_active` token — from the
 * operator's side "a stream is starting" and "a stream is running" call for the
 * same action.
 *
 * Everything past the lease is {@link runUsbModeTransition}: identify, then
 * certify against the catalog, and only then touch the transition engine. A
 * dependency that throws in there is caught HERE rather than there, so the
 * lease's `finally` release is exercised by a real escaping throw.
 */
export const setUsbModeProcedure = modemProcedure
	.input(setUsbModeInputSchema)
	.output(setUsbModeOutputSchema)
	.handler(async ({ input }) => {
		if (getConfig().modem_provisioning !== true) {
			return { success: false, error: "provisioning_disabled" };
		}

		if (!(await isRealDevice())) {
			return { success: false, error: "unavailable_in_emulated_mode" };
		}

		if (getIsStreaming()) {
			return { success: false, error: "streaming_active" };
		}

		try {
			// The per-device mutation lease is taken INSIDE the transition, because
			// it can only be keyed once the physical identity behind this modem id
			// has been resolved — and an unresolvable identity is its own refusal.
			return await runUsbModeTransition(input.device, input.mode);
		} catch (err) {
			logger.error(
				`modems.setUsbMode(${input.device} → ${input.mode}) threw before the transaction completed`,
				{ module: "modems", err },
			);
			return {
				success: false,
				error: "transition_failed",
				reason: "transaction_error",
				operation: modemOperationOutcomeFromError(err),
			};
		}
	});

/**
 * Rank 5G against LTE on a modem that advertises both.
 *
 * There is deliberately NO gate here beyond `modemProcedure`'s. Every one this
 * write needs already lives inside `applyFiveGPreference`, and putting a second
 * copy at the RPC layer is how two guards drift into disagreeing:
 *
 *   - the FEATURE GATE and the per-modem capability check are
 *     `withCapabilityModuleMutation`'s, and they run on a pure read before a
 *     lease is taken or anything is journaled;
 *   - the streaming refusal and the per-device lease are the shared
 *     mutation-safety contract's, reached through that same helper;
 *   - the catalog check is the module's own, and it runs FIRST, so a posture this
 *     radio never advertised never contends for a device lease.
 *
 * The emulated-mode case needs no branch either: a dev host has no modem for
 * `resolveModemIndex` to find, so it answers the honest `unknown_modem` rather
 * than a claim about hardware it does not have.
 */
export const setFiveGPreferenceProcedure = modemProcedure
	.input(setFiveGPreferenceInputSchema)
	.output(setFiveGPreferenceOutputSchema)
	.handler(({ input }) => applyFiveGPreference(input.device, input.preference));

/**
 * The operator surface for a device the mutation journal is holding blocked.
 *
 * `replayComplete` rides the same read as the blocks because a UI cannot honestly
 * render "nothing is wrong" while replay is still deciding.
 * The journal routes still require authentication, but depend on the journal
 * and independent device evidence, not the initializing cellular backend.
 */
export const listMutationBlocksProcedure = authedProcedure
	.output(modemMutationListOutputSchema)
	.handler(async () => {
		const blocks = await operatorMutationBlocks();
		return { replayComplete: !isRecoveryPending(), blocks: [...blocks] };
	});

/**
 * Acknowledge a failed mutation. NEITHER mode is a dismissal — see
 * `modules/modems/mutation-acknowledge.ts` for why a bare alert-dismiss must
 * never unblock a device whose true state is unknown.
 */
export const acknowledgeMutationProcedure = authedProcedure
	.input(modemMutationAckInputSchema)
	.output(modemMutationAckOutputSchema)
	.handler(({ input, signal }) =>
		acknowledgeMutation(input.stableKey, input.mode, signal),
	);

export const decommissionMutationProcedure = authedProcedure
	.input(modemMutationDecommissionInputSchema)
	.output(modemMutationAckOutputSchema)
	.handler(({ input, signal }) =>
		decommissionMutation(input.stableKey, signal),
	);

export const rebaselineMutationProcedure = authedProcedure
	.input(modemMutationRebaselineInputSchema)
	.output(modemMutationAckOutputSchema)
	.handler(({ input, signal }) => rebaselineMutation(input.stableKey, signal));

/**
 * The device-wide capability-module gates — a pure READ of runtime config.
 *
 * It is `authedProcedure`, deliberately NOT `modemProcedure`: the gates are a
 * property of the DEVICE, not of any modem, so an operator must be able to read
 * and set them while the cellular stack is still initializing or while no modem
 * is attached at all. Gating them behind the cellular readiness middleware would
 * make the settings surface unreachable in exactly the state an operator opens it
 * to fix.
 */
export const getModemCapabilitiesProcedure = authedProcedure
	.output(modemCapabilitiesOutputSchema)
	.handler(() => ({
		gates: readCapabilityGates(getConfig().modem_capabilities),
		implemented: [...IMPLEMENTED_MODEM_CAPABILITY_MODULES],
	}));

/**
 * Turn ONE capability module's device-wide gate on or off.
 *
 * A module this build does not implement is REFUSED before anything is written:
 * its gate key is read by nothing, so persisting it would leave the operator a
 * switch that stays on and changes nothing forever.
 *
 * The write itself arms no capability and proves none. `resolveSupportClaim`
 * takes the gate as ONE of four inputs, so a modem whose probe still answers
 * `unknown` stops at `enabled` — surfaced by nothing — and `certified` remains
 * unreachable from here entirely. Band-lock's stricter certification floor is
 * likewise untouched: a fully-enabled gate on an unproven model+firmware still
 * refuses.
 *
 * `broadcastModems()` re-resolves every row's claim matrix from the new gates, so
 * the per-modem controls this unblocks flip on the device's own next answer
 * rather than on this reply.
 */
export const setModemCapabilitiesProcedure = authedProcedure
	.input(setModemCapabilityInputSchema)
	.output(setModemCapabilityOutputSchema)
	.handler(({ input }) => {
		if (!IMPLEMENTED_MODEM_CAPABILITY_MODULES.includes(input.module)) {
			return { success: false, error: "module_not_implemented" as const };
		}
		const config = getConfig();
		const gates = { ...config.modem_capabilities };
		gates[CAPABILITY_MODULE_CONFIG_KEY[input.module]] = input.enabled;
		config.modem_capabilities = gates;
		saveConfig();
		broadcastModems();
		return { success: true, applied: readCapabilityGates(gates) };
	});

/**
 * Which bands this modem advertises, uses, and may be OFFERED — a pure READ.
 *
 * It takes NO mutation lease (the `modems.getAll`/`getSms` rule) and it is the
 * SAME resolution `setBands` gates on, so a band is never rendered that the
 * device would refuse to lock to. It also refreshes the capability snapshot the
 * modem wire row's `capability_modules` entry is built from: the wire build is
 * synchronous and cannot await an mmcli read, so this — the surface the UI asks
 * first — is where the async read happens.
 *
 * `uncertified` is a REFUSAL rather than an empty offer list, and the two are
 * not the same fact: an empty `offerable` on a certified modem would mean the
 * catalog narrowed the set to nothing, while `uncertified` means nobody has
 * proven this model+firmware can be unlocked again after being locked.
 */
export const getModemBandsProcedure = modemProcedure
	.input(modemBandsInputSchema)
	.output(modemBandsOutputSchema)
	.handler(async ({ input }) => {
		if (!isCapabilityGateEnabled(getConfig().modem_capabilities, "band-lock")) {
			return { success: false, error: "module_disabled" as const };
		}
		const identity = await resolveBandSku(input.device);
		if (identity === undefined) {
			return { success: false, error: "unknown_modem" as const };
		}
		const snapshot = await refreshBandCapability(
			input.device,
			identity.stableKey,
		);
		if (snapshot.capability === "unknown") {
			return { success: false, error: "read_failed" as const };
		}
		if (snapshot.capability === "absent") {
			return { success: false, error: "unsupported" as const };
		}
		if (!snapshot.certified) {
			return { success: false, error: "uncertified" as const };
		}
		return {
			success: true,
			bands: {
				supported: [...snapshot.supported],
				current: [...snapshot.current],
				offerable: [...snapshot.offerable],
				unlocked: unlockedFrom(snapshot.current),
			},
		};
	});

/**
 * Lock the modem to a band selection, or release the lock with `['any']`.
 *
 * Every safety property lives one layer down in {@link applyBandLock}, which
 * routes through the SHARED capability-mutation helper rather than re-deriving
 * a gate here — that is what keeps the feature gate, the per-device lease, the
 * reciprocal streaming refusal and the durable journal as ONE mechanism. This
 * handler's whole job is to hand the typed outcome to the wire and to fire the
 * single confirming re-discovery, the `setUsbMode` precedent: the regular loop
 * broadcasts every 30 s, so without it a landed band change leaves the row
 * stale for up to half a minute.
 */
export const setModemBandsProcedure = modemProcedure
	.input(setModemBandsInputSchema)
	.output(setModemBandsOutputSchema)
	.handler(async ({ input }) => {
		if (!(await isRealDevice())) {
			return { success: false, error: "unsupported" as const };
		}
		const outcome = await applyBandLock(input.device, input.bands);
		if (outcome.status !== undefined) {
			const { discoverModems } = await import(
				"../../modules/modems/modem-update-loop.ts"
			);
			await discoverModems();
		}
		return outcome;
	});

/**
 * The gated USSD module's READ: does this modem expose USSD, and what session is
 * it holding.
 *
 * Takes NO mutation lease — it mutates nothing, the `modems.getAll` / `getSms`
 * rule — and it does NOT answer the feature-gate question. That gate is a device
 * SETTING an operator can turn back on, so its control renders
 * disabled-with-reason rather than absent; folding it in here would make a
 * merely-disabled module indistinguishable from an unsupported one.
 */
export const getModemUssdProcedure = modemProcedure
	.input(modemUssdInputSchema)
	.output(modemUssdOutputSchema)
	.handler(({ input }) => readModemUssd(input.device));

/**
 * The three USSD verbs.
 *
 * They are ONE state machine rather than three independent calls: a USSD
 * dialogue is a scarce network-side resource, so a verb that is illegal for the
 * session's current state is refused with its own typed reason and dispatches
 * nothing at all. The feature gate and the per-device mutation lease are taken
 * INSIDE the module, keyed on the physical identity behind the modem id — an
 * unresolvable identity is its own refusal.
 */
export const ussdInitiateProcedure = modemProcedure
	.input(ussdInitiateInputSchema)
	.output(modemUssdOutputSchema)
	.handler(({ input }) => initiateModemUssd(input.device, input.ussdCommand));

export const ussdRespondProcedure = modemProcedure
	.input(ussdRespondInputSchema)
	.output(modemUssdOutputSchema)
	.handler(({ input }) => respondModemUssd(input.device, input.ussdResponse));

export const ussdCancelProcedure = modemProcedure
	.input(ussdCancelInputSchema)
	.output(modemUssdOutputSchema)
	.handler(({ input }) => cancelModemUssd(input.device));
