/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

/*
  Modem registration & status building — the "describe a single modem" concern,
  split out of modem-update-loop.ts.

  This module owns everything about turning raw `mmcli` output into a `Modem`
  record: resolving/creating the NetworkManager gsm connection profile, sanitizing
  config for NM, building the `ModemStatus` snapshot, and the bounded-retry
  wrappers around the flaky `mmcli` list / get calls. It is consumed by the
  event-driven presence loop (modem-update-loop.ts) which decides WHEN to
  register / refresh; this module decides HOW.

  Pure data-flow into the legacy `modemsState` record (modems-state.ts): the
  loop publishes snapshots and broadcasts — none of that lives here.
*/

import {
	type ModemRadioPower,
	type ModemRegistrationRejection,
	modemRadioPowerSchema,
} from "@ceraui/rpc/schemas";

import { logger } from "../../helpers/logger.ts";
import { pollWithBackoff } from "../../helpers/retry.ts";
import { getDbusModemCache } from "../cellular/dbus-modem-cache.ts";
import {
	type NetworkManagerConnection,
	nmConnAdd,
} from "../network/network-manager.ts";
import { isLifecycleHeld } from "../streaming/lifecycle-admission.ts";
import { isRecoveryPending } from "../streaming/recovery-barrier.ts";
import { currentLaunchProof } from "../streaming/stream-launch-guard.ts";
import {
	bindCopyPort,
	copyEndedWhileMade,
	noteCopyOrigin,
} from "./apn-copy.ts";
import {
	type GsmConnections,
	getGsmConnections,
	gsmConnections,
	resetGsmConnections,
	withGsmProfiles,
} from "./gsm-connections.ts";
import {
	defaultGsmReconcileDeps,
	reconcileDuplicateGsmProfiles,
} from "./gsm-duplicate-reconcile.ts";
import { chooseNewProfile } from "./gsm-new-profile.ts";
import {
	type ModemId,
	type ModemInfo,
	mmConvertAccessTech,
	mmConvertNetworkType,
	mmConvertNetworkTypes,
	mmGetModem,
	mmGetSim,
	mmList,
	type NetworkType,
	parseMmcliModel,
	parseModemUnlockInfo,
	type SimInfo,
} from "./mmcli.ts";
import { isHimiUfiRouter, modemHardwareName } from "./modem-identity.ts";
import { sanitizeModemConfigForNetworkManager } from "./modem-nm-config.ts";
import type { BusReading } from "./modem-wire-adapters.ts";
import {
	getModem,
	type Modem,
	type ModemConfig,
	type SimLock,
	setModem,
} from "./modems-state.ts";
import { modemStableKeyForId } from "./mutation-identity.ts";
import { withJournaledModemMutation } from "./mutation-lease.ts";
import { deriveSimPresence, isSimObjectPath } from "./sim-presence.ts";
import {
	getRadioRegistrationObservation,
	isRoamingRegistration,
	recordRadioRegistration,
} from "./state/radio-registration.ts";

export type { ModemId } from "./mmcli.ts";
export { getRadioRegistrationObservation };

/** Keep raw modem transport reads in the registration owner. */
export async function readModemRegistrationState(
	id: ModemId,
): Promise<string | undefined> {
	return (await mmGetModem(id))?.["modem.generic.state"];
}

export type ModemStatus = {
	connection: string;
	network?: string;
	network_type: string; // e.g. '3g4g'
	signal: number; // 0-100
	roaming: boolean;
	// Deliberately NOT part of the wire `status` block — `buildModemMessage` and
	// `fromMmcliModem` both copy that block field-by-field, so these ride here
	// only to inherit `buildModemStatus`'s wholesale rebuild: a modem that
	// registers stops reporting a rejection and the stale reason cannot survive.
	packet_service_state?: string;
	registration_rejection?: ModemRegistrationRejection;
	radio_power?: ModemRadioPower;
	himi_ufi_router?: true;
};

// Bounded retry for transient mmcli failures (mock mode never retries — the
// mock provider always returns data on the first call).
/** Retry configuration for transient mmcli failures. */
const MMCLI_RETRY = {
	/** Maximum number of retry attempts for mmcli commands. */
	maxAttempts: 3,
	/** Initial backoff delay (ms) for mmcli retry. */
	baseDelayMs: 200,
	/** Maximum backoff delay (ms) for mmcli retry. */
	maxDelayMs: 2000,
} as const;

function getModemConfig(
	list: GsmConnections | undefined,
	modemInfo: ModemInfo,
	simInfo: SimInfo,
): ModemConfig | undefined {
	const modemId = modemInfo["modem.generic.device-identifier"];
	const simId = simInfo["sim.properties.iccid"];
	const operatorId = simInfo["sim.properties.operator-code"];

	if (list === undefined) return undefined;

	if (list.byDevice[modemId]?.[simId]) {
		const ci = list.byDevice[modemId][simId];
		logger.debug(`Found NM connection ${ci.uuid} for modem ${modemId}`);
		return {
			conn: ci.uuid,
			autoconfig: ci.autoconfig === true,
			apn: ci.apn,
			username: ci.username,
			password: ci.password,
			roaming: ci.roaming,
			network: ci.network,
		};
	}

	// What such a list lacks may exist, so nothing may be created from it.
	if (list.contradictory) return undefined;

	if (operatorId && list.byOperator[operatorId]) {
		// Late setup journals the proposal's APN and username, not its password.
		// chooseNewProfile reads logins afresh and uses only the proposal's
		// roaming and network lock as fallbacks for creation.
		const ci = list.byOperator[operatorId];
		return {
			autoconfig: ci.autoconfig === true,
			apn: ci.apn,
			username: ci.username,
			password: ci.password,
			roaming: ci.roaming,
			network: ci.network,
		};
	}

	// New connection profile
	return {
		autoconfig: true,
		apn: "internet",
		username: "",
		password: "",
		roaming: true,
		network: "",
	};
}

function buildModemStatus(
	modemInfo: Readonly<ModemInfo>,
	modem: Readonly<Modem>,
): ModemStatus {
	// Some modems don't seem to always report the operator's name
	let network = modemInfo["modem.3gpp.operator-name"];
	if (!network && modemInfo["modem.3gpp.registration-state"] === "home") {
		network = modem.sim_network;
	}
	const network_type = mmConvertAccessTech(
		modemInfo["modem.generic.access-technologies"],
	);
	// mmcliParseSep emits every `-K` field as a string ("53") despite the typed
	// `number`, so coerce here to honor the `z.number()` contract — otherwise
	// `modemSignal()`'s `Number.isFinite` gate drops every modem's signal.
	const signal = Number(modemInfo["modem.generic.signal-quality.value"]);
	const roaming = isRoamingRegistration(
		modemInfo["modem.3gpp.registration-state"],
	);
	const connection = modem.is_scanning
		? "scanning"
		: modemInfo["modem.generic.state"];
	const packetServiceState = modemInfo["modem.3gpp.packet-service-state"];
	const rejection = buildRegistrationRejection(modemInfo);
	const radioPower = deriveRadioPower(modemInfo);

	return {
		connection,
		...(isHimiUfiRouter({
			model: modemInfo["modem.generic.model"],
			firmwareRevision: modemInfo["modem.generic.revision"],
		})
			? { himi_ufi_router: true }
			: {}),
		...(network !== undefined ? { network } : {}),
		network_type,
		signal,
		roaming,
		...(packetServiceState !== undefined
			? { packet_service_state: packetServiceState }
			: {}),
		...(rejection !== undefined ? { registration_rejection: rejection } : {}),
		...(radioPower !== undefined ? { radio_power: radioPower } : {}),
	};
}

/**
 * mmcli's `modem.generic.power-state` token, admitted only when it names a value
 * the wire vocabulary already has.
 *
 * The token IS the wire vocabulary, so `modemRadioPowerSchema` is the whole
 * normalizer — a second lookup table here would be one spelling of the enum able
 * to drift from the other. A token this build does not recognize OMITS the
 * field: absence means "this backend did not report a power state", which is the
 * honest answer for a reading nobody could place, and is a different claim from
 * the `unknown` the modem itself states.
 */
export function deriveRadioPower(
	modemInfo: ModemInfo,
): ModemRadioPower | undefined {
	const parsed = modemRadioPowerSchema.safeParse(
		modemInfo["modem.generic.power-state"],
	);
	return parsed.success ? parsed.data : undefined;
}

/**
 * The network's own stated reason for refusing registration.
 *
 * `network-rejection-error` is the anchor: mmcli emits the operator-id /
 * access-technology fields alongside a rejection, and without the error token
 * they describe nothing an operator could act on. So no error ⇒ no rejection,
 * rather than a partial object that reads as a fault where none was reported.
 */
function buildRegistrationRejection(
	modemInfo: Readonly<ModemInfo>,
): ModemRegistrationRejection | undefined {
	const error = modemInfo["modem.3gpp.network-rejection-error"];
	if (error === undefined || error.trim() === "") {
		return undefined;
	}
	const accessTechnology =
		modemInfo["modem.3gpp.network-rejection-access-technology"];
	const operatorId = modemInfo["modem.3gpp.network-rejection-operator-id"];
	const operatorName = modemInfo["modem.3gpp.network-rejection-operator-name"];
	return {
		error,
		...(accessTechnology !== undefined
			? { access_technology: accessTechnology }
			: {}),
		...(operatorId !== undefined ? { operator_id: operatorId } : {}),
		...(operatorName !== undefined ? { operator_name: operatorName } : {}),
	};
}

type SimLockReading =
	| { readonly state: "present"; readonly lock: SimLock }
	| { readonly state: "absent" | "unknown" };

function buildSimLock(modemInfo: Readonly<ModemInfo>): SimLockReading {
	const info = parseModemUnlockInfo(
		modemInfo as unknown as Record<string, string | Array<string>>,
	);
	if (info.required === "none") {
		return { state: "absent" };
	}
	if (info.required === "unknown") return { state: "unknown" };
	const remainingAttempts = info.retries[info.required];
	return {
		state: "present",
		lock:
			remainingAttempts === undefined
				? { required: info.required }
				: { required: info.required, remainingAttempts },
	};
}

async function addConnectionForModem(
	modemInfo: ModemInfo,
	simInfo: SimInfo,
	config: ModemConfig,
) {
	const modemId = modemInfo["modem.generic.device-identifier"];
	const simId = simInfo["sim.properties.iccid"];
	const operatorId = simInfo["sim.properties.operator-code"];

	// The NM connection doesn't exist yet, create it
	//const autoconnect = (modemInfo['modem.3gpp.registration-state'] != 'idle') ? 'yes' : 'no';
	const nmConfig: NetworkManagerConnection = {
		type: "gsm",
		ifname: "", // Can be empty for GSM connections - matches by device-id and sim-id
		autoconnect: "yes",
		"connection.autoconnect-retries": 2,
		"ipv6.method": "ignore",
		"gsm.device-id": modemId,
		"gsm.sim-id": simId,
		...sanitizeModemConfigForNetworkManager(config),
	};
	if (operatorId) {
		nmConfig["gsm.sim-operator-id"] = operatorId;
	}

	const uuid = await nmConnAdd(nmConfig);
	if (uuid) {
		config.conn = uuid;
		logger.debug("Created modem connection");
	}
}

/** Registration and late SIM resolution share profile selection and enforcement.
 * Runs inside `withGsmProfiles`: what it reads still holds when it writes. */
async function resolveModemProfile(
	{ modemInfo, simInfo, since }: ReadyModemSim,
	isCurrent: () => boolean = () => true,
	mayEditExisting = true,
): Promise<Pick<Modem, "config" | "apnCopy"> | undefined> {
	const look = async () => {
		const list = await getGsmConnections();
		return { list, found: getModemConfig(list, modemInfo, simInfo) };
	};
	const lookAgain = () => {
		resetGsmConnections();
		return look();
	};
	const warm = gsmConnections !== undefined;
	let { list, found } = await look();
	// Only a list read in this turn can show that a profile does not exist.
	if (warm && !found?.conn) ({ list, found } = await lookAgain());
	if (list === undefined || found === undefined || !isCurrent())
		return undefined;
	const iccid = simInfo["sim.properties.iccid"];
	let chosen = found.conn
		? { config: found, copied: false }
		: await chooseNewProfile(list, found, {
				device: modemInfo["modem.generic.device-identifier"],
				sim: iccid,
				home: simInfo["sim.properties.operator-code"] ?? "",
				// A login goes only into a profile tied to this modem and active card.
				certain:
					modemInfo["modem.generic.device-identifier"].trim() !== "" &&
					simInfo["sim.properties.active"] !== "no",
			});
	if (chosen === undefined) {
		// Adopt it from the ordinary list: Save finds its duplicates there.
		({ found } = await lookAgain());
		if (found?.conn) chosen = { config: found, copied: false };
	}
	if (chosen === undefined || !isCurrent()) return undefined;
	const { config, copied } = chosen;
	// A matching profile must never be replaced by a newly created clone.
	if (config && !config.conn) {
		await addConnectionForModem(modemInfo, simInfo, config);
		if (copied && config.conn) {
			const apnCopy = { iccid, uuid: config.conn, apn: config.apn };
			noteCopyOrigin(apnCopy, since);
			return { config, apnCopy };
		}
	} else if (config.conn && mayEditExisting) {
		const enforced = sanitizeModemConfigForNetworkManager({ ...config });
		const result = await reconcileDuplicateGsmProfiles(
			modemInfo["modem.generic.device-identifier"],
			simInfo["sim.properties.iccid"],
			config.conn,
			enforced,
			{
				...defaultGsmReconcileDeps,
				setFields: (uuid, fields) =>
					isCurrent()
						? defaultGsmReconcileDeps.setFields(uuid, fields)
						: Promise.resolve(false),
				remove: (uuid) =>
					isCurrent()
						? defaultGsmReconcileDeps.remove(uuid)
						: Promise.resolve(false),
			},
		);
		if (result.pruned > 0) resetGsmConnections();
	}
	return { config };
}

/** Save a row with its new copy, unless the bus already showed otherwise. */
function saveNewRow(id: ModemId, modem: Modem) {
	if (modem.apnCopy && copyEndedWhileMade(modem.apnCopy, id, modem))
		delete modem.apnCopy;
	setModem(id, modem);
}

export interface ReadyModemSim {
	readonly modemInfo: ModemInfo;
	readonly simInfo: SimInfo;
	/** The newest bus reading before ModemManager was asked. */
	readonly since?: BusReading;
}

export function modemNetworkInterface(info: ModemInfo) {
	return info["modem.generic.ports"]
		.find((port) => port.endsWith(" (net)"))
		?.replace(/ \(net\)$/, "");
}

/** A SIM object alone does not prove its ICCID is readable (e.g. PIN locked). */
export async function readReadyModemSim(
	id: ModemId,
	diagnostics?: "private",
): Promise<ReadyModemSim | "unreadable" | undefined> {
	const since = getDbusModemCache().latest();
	const modemInfo = await mmGetModem(id, diagnostics);
	if (modemInfo === undefined) return undefined;
	const simId = modemInfo["modem.generic.sim"]?.match(
		/^\/org\/freedesktop\/ModemManager1\/SIM\/(\d+)$/,
	)?.[1];
	if (simId === undefined) return "unreadable";
	const simInfo = await mmGetSim(Number(simId), diagnostics);
	if (simInfo === undefined) return undefined;
	if (!simInfo["sim.properties.iccid"]?.trim()) return "unreadable";
	return { modemInfo, simInfo, since };
}

/**
 * Runs outside the update lock. All profile effects use the existing journaled
 * modem-config path, whose identity lease spans arming, writes and retirement.
 *
 * A modem without a USB path has no `stableKey` and so no lease. It may only get
 * its first profile here; one that already exists is found again, never edited.
 *
 * `owed`: this card's first registration got no profile. Like that registration,
 * it may be given one in any modem state.
 */
export async function resolveLateModemConfig(
	id: ModemId,
	stableKey: string | undefined,
	sim: ReadyModemSim,
	isCurrent: () => boolean,
	owed = false,
): Promise<"pending" | "attempted" | "resolved"> {
	// A lease lets its owner finish. Without one, give way to a recovery or stream.
	const mayWrite = () =>
		isCurrent() &&
		modemStableKeyForId(id) === stableKey &&
		(stableKey !== undefined ||
			!(
				isRecoveryPending() ||
				isLifecycleHeld() ||
				currentLaunchProof()?.held
			));
	const sameCard = (
		now: ReadyModemSim | "unreadable" | undefined,
	): now is ReadyModemSim =>
		now !== undefined &&
		now !== "unreadable" &&
		modemNetworkInterface(now.modemInfo) === getModem(id)?.ifname &&
		now.modemInfo["modem.generic.device-identifier"] ===
			sim.modemInfo["modem.generic.device-identifier"] &&
		now.modemInfo["modem.generic.sim"] === sim.modemInfo["modem.generic.sim"] &&
		now.simInfo["sim.properties.iccid"] === sim.simInfo["sim.properties.iccid"];
	const stateOf = (now: ReadyModemSim) => now.modemInfo["modem.generic.state"];
	const mayCreate = (now: ReadyModemSim) =>
		owed || /^(?:registered|connected)$/.test(stateOf(now));
	if (!isCurrent() || modemStableKeyForId(id) !== stableKey) return "pending";
	const before = getModemConfig(
		await withGsmProfiles(() => {
			resetGsmConnections();
			return getGsmConnections();
		}),
		sim.modemInfo,
		sim.simInfo,
	);
	if (before === undefined || !isCurrent()) return "pending";
	// A connected replacement may already own a profile. Reassociate it
	// without entering the write path or restarting a working data session.
	if (
		before.conn &&
		(stableKey === undefined ||
			sim.modemInfo["modem.generic.state"] === "connected")
	) {
		const now = await readReadyModemSim(id);
		const modem = getModem(id);
		if (
			!isCurrent() ||
			!sameCard(now) ||
			!modem ||
			modemStableKeyForId(id) !== stableKey ||
			modem.sim_object !== sim.modemInfo["modem.generic.sim"] ||
			modem.device_identifier !==
				sim.modemInfo["modem.generic.device-identifier"] ||
			(modem.iccid && modem.iccid !== sim.simInfo["sim.properties.iccid"])
		)
			return "pending";
		setModem(id, {
			...modem,
			config: before,
			iccid: sim.simInfo["sim.properties.iccid"],
			sim_network: sim.simInfo["sim.properties.operator-name"] || "Unknown",
			home_network: sim.simInfo["sim.properties.operator-code"],
		});
		return "resolved";
	}
	const create = () =>
		withGsmProfiles(async () => {
			// The card can change, or a recovery begin, while this turn waits.
			const now = await readReadyModemSim(id);
			if (!mayWrite() || !sameCard(now) || !mayCreate(now)) return undefined;
			// Re-read after admission: NM may have created a matching profile meanwhile.
			resetGsmConnections();
			// A connected modem may get a new profile, but never an edited one.
			const mayEdit = stableKey !== undefined && stateOf(now) !== "connected";
			return resolveModemProfile(now, mayWrite, mayEdit);
		});
	const guarded =
		stableKey !== undefined
			? await withJournaledModemMutation(
					stableKey,
					"modem-config",
					{
						apn: before.apn,
						username: before.username,
						roaming: before.roaming,
						network: before.network,
						autoconfig: before.autoconfig,
						network_type: getModem(id)?.network_type.active ?? "",
					},
					async (mutation) => {
						const fresh = await readReadyModemSim(id);
						if (!mayWrite() || !sameCard(fresh) || !mayCreate(fresh))
							return { confirmed: true, value: undefined };
						await mutation.markExecuting();
						return { confirmed: true, value: await create() };
					},
				)
			: { ok: true as const, value: await create() };
	if (!guarded.ok || !isCurrent()) return "pending";
	const profile = guarded.value;
	const modem = getModem(id);
	if (profile === undefined || modem === undefined) return "pending";
	if (!profile.config?.conn) return "attempted";
	if (profile.apnCopy) bindCopyPort(profile.apnCopy, stableKey);
	saveNewRow(id, {
		...modem,
		...profile,
		sim_object: sim.modemInfo["modem.generic.sim"],
		iccid: sim.simInfo["sim.properties.iccid"],
		sim_network: sim.simInfo["sim.properties.operator-name"] || "Unknown",
		home_network: sim.simInfo["sim.properties.operator-code"],
	});
	return "resolved";
}

/**
 * Fetch modem info with a bounded backoff retry for transient mmcli failures.
 * `mmGetModem` swallows its own errors and returns `undefined`; we treat that
 * as a retryable failure by throwing inside the retry wrapper. Returns
 * `undefined` only after all attempts are exhausted.
 */
async function mmGetModemWithRetry(
	id: ModemId,
): Promise<ModemInfo | undefined> {
	return pollWithBackoff(() => mmGetModem(id), {
		...MMCLI_RETRY,
		emptyResultError: () => new Error(`mmGetModem(${id}) returned no info`),
		onExhausted: (err) =>
			logger.error(
				`Failed to get modem info for modem ${id} after retries: ${String(err)}`,
			),
	});
}

/** List modem ids with a bounded backoff retry for transient mmcli failures. */
export async function mmListWithRetry(): Promise<Array<ModemId> | undefined> {
	return pollWithBackoff(() => mmList(), {
		...MMCLI_RETRY,
		emptyResultError: () => new Error("mmList returned no result"),
		onExhausted: (err) =>
			logger.error(`Failed to list modems after retries: ${String(err)}`),
	});
}

/**
 * Derive the radio-mode block (`supported` + `active`) from a `-K` payload.
 *
 * `current-modes` and `supported-modes` ride EVERY `mmcli -K -m <id>` read, so
 * re-deriving them costs no extra spawn — the status refresh was simply carrying
 * DISCOVERY's answer forward for the process lifetime. Board-proven on a Quectel
 * RM530N-GL: the modem was moved to `allowed: 3g` by something other than this
 * backend and CeraUI still reported `5g4g` minutes later, past several 30 s
 * polls. Worse than a stale label — `applyModemConfig` compares the request
 * against this value to decide whether a radio write is needed at all, so saving
 * the mode the dialog was SHOWING skipped the mmcli call entirely and answered
 * `{success: true}`. The operator's save was a silent no-op.
 *
 * `undefined` means "this payload could not answer", which is a statement about
 * the READ and never about the radio — the caller keeps what it had rather than
 * blanking a modem's mode list over one unreadable poll.
 */
export function deriveNetworkTypes(
	modemInfo: ModemInfo,
): Modem["network_type"] | undefined {
	const currentRaw = modemInfo["modem.generic.current-modes"];
	const supportedRaw = modemInfo["modem.generic.supported-modes"];
	if (currentRaw === undefined && supportedRaw === undefined) {
		return undefined;
	}

	let current: ReturnType<typeof mmConvertNetworkType> | undefined;
	if (currentRaw) {
		try {
			current = mmConvertNetworkType(currentRaw);
		} catch {
			// An unparsable current-modes line leaves the ACTIVE mode unknown, and
			// "unknown" is not evidence that the previous answer became wrong.
			logger.warn(`Unparsable mmcli current-modes: ${currentRaw}`);
			return undefined;
		}
	}

	const supported = mmConvertNetworkTypes(
		Array.isArray(supportedRaw) ? supportedRaw : [],
	);

	// Make sure the current mode is on the list
	if (current && !supported[current.label]) {
		supported[current.label] = {
			allowed: current.allowed,
			preferred: current.preferred,
		};
	}

	return { supported, active: current?.label ?? null };
}

/**
 * The same `-K` payload, UNFOLDED — every `(allowed, preferred)` pair mmcli
 * reported, plus the pair the radio is on right now.
 *
 * `deriveNetworkTypes` above folds the catalog by allowed-set label and keeps one
 * `preferred` per label, which is what the coarse 3G/4G/5G selector needs and is
 * lossy for anything that ranks within an allowed set. Deriving both from the one
 * payload costs no extra spawn and keeps them incapable of disagreeing about what
 * the modem said.
 *
 * `undefined` follows the same rule as its sibling: it means the PAYLOAD could not
 * answer, so the caller keeps what it had rather than blanking a catalog over one
 * unreadable poll.
 */
export function deriveRadioModeCatalog(
	modemInfo: ModemInfo,
): Modem["radio_modes"] | undefined {
	const currentRaw = modemInfo["modem.generic.current-modes"];
	const supportedRaw = modemInfo["modem.generic.supported-modes"];
	if (currentRaw === undefined && supportedRaw === undefined) {
		return undefined;
	}

	const supported: NetworkType[] = [];
	for (const raw of Array.isArray(supportedRaw) ? supportedRaw : []) {
		try {
			const { allowed, preferred } = mmConvertNetworkType(raw);
			supported.push({ allowed, preferred });
		} catch {
			// One unparsable row is a statement about THAT row. Dropping it keeps the
			// rest of a real catalog usable; aborting would discard a modem's whole
			// 5G posture over a line nothing else needs.
			logger.warn(`Unparsable mmcli supported-mode row: ${raw}`);
		}
	}

	let current: NetworkType | undefined;
	if (currentRaw) {
		try {
			const parsed = mmConvertNetworkType(currentRaw);
			current = { allowed: parsed.allowed, preferred: parsed.preferred };
		} catch {
			return undefined;
		}
	}

	return { supported, ...(current === undefined ? {} : { current }) };
}

/**
 * The SIM's own number(s) from a fresh `-K` payload, or `undefined` when the
 * carrier published none.
 *
 * Unlike `deriveNetworkTypes`, an absent answer is NOT a statement about the
 * read: `parseModemInfo` already rejects a record with no `modem.` key at all,
 * so a successful parse that omits this one means the modem reported no MSISDN.
 * That is why the refresh REPLACES rather than retains — a SIM swap must be able
 * to clear the previous subscriber's number, not latch it on screen.
 */
export function deriveOwnNumbers(
	modemInfo: ModemInfo,
): Array<string> | undefined {
	const numbers = modemInfo["modem.generic.own-numbers"];
	return numbers !== undefined && numbers.length > 0 ? [...numbers] : undefined;
}

/**
 * Rebuild an already-registered modem from a fresh `-K` payload.
 *
 * Pure — the caller owns the fetch and the write — so the merge rule is provable
 * without an mmcli on the host. This is where the mode latch lived: the previous
 * shape spread the whole previous modem and replaced only `status`/`sim_lock`.
 */
export function mergeRefreshedModem(
	previous: Modem,
	modemInfo: ModemInfo,
): Modem {
	const status = buildModemStatus(modemInfo, previous);
	const simLockReading = buildSimLock(modemInfo);
	const simLock =
		simLockReading.state === "unknown"
			? previous.sim_lock
			: simLockReading.state === "present"
				? simLockReading.lock
				: undefined;
	const networkType = deriveNetworkTypes(modemInfo);
	const radioModes = deriveRadioModeCatalog(modemInfo);
	const simPresence = deriveSimPresence(modemInfo);
	const ownNumbers = deriveOwnNumbers(modemInfo);
	const {
		removed: _removed,
		own_numbers: _staleOwnNumbers,
		sim_lock: _staleSimLock,
		...previousRest
	} = previous;
	return {
		...previousRest,
		status,
		// `unknown` is a statement about the READ, so the previous answer stands
		// rather than a modem's SIM silently becoming undetected on one poll.
		...(simPresence !== "unknown" ? { sim_presence: simPresence } : {}),
		...(ownNumbers !== undefined ? { own_numbers: ownNumbers } : {}),
		...(simLock !== undefined ? { sim_lock: simLock } : {}),
		...(networkType !== undefined ? { network_type: networkType } : {}),
		...(radioModes !== undefined ? { radio_modes: radioModes } : {}),
	};
}

async function registerModem(id: number) {
	if (getModem(id)) {
		throw new Error(`Trying to register existing modem id ${id}`);
	}

	// Get all the required info for the modem
	const since = getDbusModemCache().latest();
	const modemInfo = await mmGetModemWithRetry(id);
	const registrationCapturedAt = Date.now();
	if (!modemInfo) {
		logger.error(`Failed to get modem info for modem ${id}`);
		return;
	}

	let simInfo: SimInfo | undefined;
	let profile: Awaited<ReturnType<typeof resolveModemProfile>>;
	if (modemInfo["modem.generic.sim"]) {
		const simId = modemInfo["modem.generic.sim"].match(
			/\/org\/freedesktop\/ModemManager1\/SIM\/(\d+)/,
		) as [string, string] | null;

		if (simId) {
			simInfo = await mmGetSim(Number.parseInt(simId[1], 10));

			// If a SIM is present, try to find a matching NM connection or create one
			if (simInfo?.["sim.properties.iccid"]?.trim()) {
				const ready = { modemInfo, simInfo, since };
				profile = await withGsmProfiles(() => resolveModemProfile(ready));
			}
		}
	}

	const ifname = modemNetworkInterface(modemInfo);
	if (!ifname) {
		logger.error(`Failed to find the network interface for modem ${id}`);
		return;
	}

	const networkType = deriveNetworkTypes(modemInfo) ?? {
		supported: {},
		active: null,
	};
	const radioModes = deriveRadioModeCatalog(modemInfo);
	const simPresence = deriveSimPresence(modemInfo);
	const ownNumbers = deriveOwnNumbers(modemInfo);

	// Some firmware answers ModemManager's identity query with a bare numeral —
	// board-measured `manufacturer: 1` / `model: 0`, which rendered as the row
	// title "0 - 12345". modemHardwareName falls back to another string the SAME
	// device reported; nothing here is ever invented. See modem-identity.ts.
	const hwName = modemHardwareName({
		model: modemInfo["modem.generic.model"],
		manufacturer: modemInfo["modem.generic.manufacturer"],
		firmwareRevision: modemInfo["modem.generic.revision"],
		equipmentId: modemInfo["modem.generic.equipment-identifier"],
	});

	let simNetwork = "<NO SIM>";
	if (simInfo) {
		simNetwork = simInfo["sim.properties.operator-name"] || "Unknown";
	}

	// A locked SIM withholds its ICCID and mmcli prints `--`, which the parser
	// already reduces to an empty string — so absence and "not readable yet" are
	// the same honest answer here, and neither may reach the wire as a value.
	const iccid = simInfo?.["sim.properties.iccid"]?.trim();

	// Bridge the already-fetched flat `-K` shape into the nested form
	// parseMmcliModel expects (no second mmcli call). Missing fields stay undefined.
	const { model, manufacturer } = parseMmcliModel({
		modem: {
			generic: {
				model: modemInfo["modem.generic.model"],
				manufacturer: modemInfo["modem.generic.manufacturer"],
			},
		},
	});

	const modem: Modem = {
		ifname: ifname,
		name: hwName,
		sim_network: simNetwork,
		sim_object: modemInfo["modem.generic.sim"],
		device_identifier: modemInfo["modem.generic.device-identifier"],
		home_network: simInfo?.["sim.properties.operator-code"],
		...(model !== undefined ? { model } : {}),
		...(manufacturer !== undefined ? { manufacturer } : {}),
		network_type: networkType,
		...(radioModes !== undefined ? { radio_modes: radioModes } : {}),
		...(simPresence !== "unknown" ? { sim_presence: simPresence } : {}),
		...(ownNumbers !== undefined ? { own_numbers: ownNumbers } : {}),
		...(iccid ? { iccid } : {}),
		...profile,
	};

	modem.status = buildModemStatus(modemInfo, modem);
	const simLock = buildSimLock(modemInfo);
	if (simLock.state === "present") modem.sim_lock = simLock.lock;

	recordRadioRegistration(modem, {
		value: modemInfo["modem.3gpp.registration-state"],
		capturedAt: registrationCapturedAt,
	});
	saveNewRow(id, modem);
}

/** Register a modem, swallowing failures so a single bad modem can't break the batch. */
export async function registerModemSafe(id: ModemId): Promise<void> {
	try {
		logger.debug("Trying to register modem", id);
		await registerModem(id);
		if (getModem(id)) logger.debug("Registered modem", { id });
	} catch {
		logger.error(`Failed to register modem ${id}`);
	}
}

/**
 * Refresh a single already-registered modem's status (signal / connection /
 * registration / network). Produces a NEW `Modem` object (immutable replace)
 * so the T11 cache can detect the change by value — mutating in place would
 * make the cached previous snapshot point at the same (now-updated) object and
 * the diff would be empty.
 */
export async function refreshModemStatus(
	id: ModemId,
	renames?: Map<ModemId, string>,
): Promise<void> {
	if (!getModem(id)) {
		return;
	}

	const modemInfo = await mmGetModemWithRetry(id);
	const registrationCapturedAt = Date.now();
	// Late SIM resolution can update configuration while this read is in flight.
	const modem = getModem(id);
	if (!modemInfo || !modem) {
		return;
	}

	const path = modemInfo["modem.generic.sim"];
	const device = modemInfo["modem.generic.device-identifier"];
	const replaced =
		(modem.device_identifier !== undefined &&
			device !== modem.device_identifier) ||
		(modem.sim_object !== undefined &&
			path !== modem.sim_object &&
			isSimObjectPath(path)) ||
		deriveSimPresence(modemInfo) === "absent";
	// ModemManager can reuse both object numbers after a missed restart.
	// A missing reading is not evidence of a different card.
	const sim =
		isSimObjectPath(path) && (replaced || (modem.sim_object && modem.iccid))
			? await mmGetSim(Number(path.slice(path.lastIndexOf("/") + 1)), "private")
			: undefined;
	if (getModem(id) !== modem) return;
	const iccid = sim?.["sim.properties.iccid"]?.trim();
	let current = modem;
	if (replaced || (iccid && iccid !== modem.iccid)) {
		const {
			iccid: _old,
			home_network: _home,
			config: _profile,
			apnCopy: _copy,
			...retained
		} = modem;
		current = {
			...retained,
			sim_network: sim?.["sim.properties.operator-name"] ?? "",
			home_network: sim?.["sim.properties.operator-code"],
			...(iccid ? { iccid } : {}),
		};
	}
	const updated = mergeRefreshedModem(current, modemInfo);
	// Ask again on the next poll if udev had no path for this name.
	const ifname = modemNetworkInterface(modemInfo);
	if (ifname && (ifname !== current.ifname || !modemStableKeyForId(id)))
		renames?.set(id, ifname);
	updated.device_identifier = device;
	if (isSimObjectPath(path) || replaced) updated.sim_object = path;
	recordRadioRegistration(updated, {
		value: modemInfo["modem.3gpp.registration-state"],
		capturedAt: registrationCapturedAt,
	});
	setModem(id, updated);
}
