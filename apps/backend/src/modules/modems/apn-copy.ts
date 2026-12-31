import { deriveModemStableKey } from "@ceraui/rpc/schemas";
import type { BusReading, DbusModemView } from "./modem-wire-adapters.ts";
import type { Modem, ModemConfig } from "./modems-state.ts";
import { isSimObjectPath } from "./sim-presence.ts";

type Copy = NonNullable<Modem["apnCopy"]>;
/**
 * Where a copy was made and last proved. Modem numbers, interface names and SIM
 * paths belong to ONE running ModemManager; the next one hands them out afresh.
 */
type Anchor = {
	port?: string;
	/** The service whose modem and card the copy was made for. */
	born?: object;
	/** The last service to prove it. */
	proven?: object;
	/** The bus reading before its card was read, until its row is saved. */
	since?: BusReading | undefined;
};
const anchors = new WeakMap<Copy, Anchor>();

function anchorOf(copy: Copy): Anchor {
	const anchor = anchors.get(copy) ?? {};
	anchors.set(copy, anchor);
	return anchor;
}

/** Bind only at discovery's path refresh or a late unlock's verified lease.
 * Earlier wire reads can still see the previous occupant's interface map. */
export function bindCopyPort(copy: Copy, key: string | undefined): boolean {
	const anchor = anchorOf(copy);
	if (key) anchor.port ??= key;
	return !key || anchor.port === key;
}

/** `since` is the bus reading taken before the modem and its card were read.
 * An unknown maker matches no service, so the card's number must prove it. */
export function noteCopyOrigin(
	copy: Copy,
	since: BusReading | undefined,
): void {
	Object.assign(anchorOf(copy), { born: since?.service ?? {}, since });
}

/** The running service made this copy, or has since read its card's number. */
export function knowsCopy(copy: Copy, service: object): boolean {
	const { born, proven } = anchorOf(copy);
	return born === service || proven === service;
}

/** Roaming, operator lock and radio mode are independent of the copied login. */
export function sameApnLogin(before: ModemConfig, after: ModemConfig): boolean {
	return (
		before.autoconfig === after.autoconfig &&
		before.apn === after.apn &&
		before.username === after.username &&
		before.password === after.password
	);
}

type Match = "same" | "changed" | "unknown";

/** Compare only facts supplied by the row. A missing identifier is not
 * evidence of replacement, and a new copy cannot inherit an old login. */
export function copyRow(modem: Modem, previous?: Modem): Match {
	const { apnCopy, config } = modem;
	if (!apnCopy) return "unknown";
	if (
		modem.removed ||
		modem.sim_presence === "absent" ||
		(modem.iccid && modem.iccid !== apnCopy.iccid) ||
		(config?.conn && config.conn !== apnCopy.uuid) ||
		(config && (config.autoconfig || config.apn !== apnCopy.apn))
	)
		return "changed";
	if (
		previous?.apnCopy === apnCopy &&
		((modem.ifname && previous.ifname && previous.ifname !== modem.ifname) ||
			(modem.device_identifier &&
				previous.device_identifier &&
				previous.device_identifier !== modem.device_identifier) ||
			(modem.sim_object &&
				previous.sim_object &&
				previous.sim_object !== modem.sim_object) ||
			(previous.config && config && !sameApnLogin(previous.config, config)))
	)
		return "changed";
	return modem.ifname && modem.iccid && config?.conn ? "same" : "unknown";
}

/** Use only the port bound to this creation, never a previous occupant's
 * cached path. The raw SIM observation must precede any mmcli enrichment.
 * `elsewhere`: another modem or path now has this number. */
function copyTarget(
	copy: Copy,
	modem: Modem,
	view: DbusModemView,
	service: object | undefined,
): Match | "elsewhere" {
	if (
		view.availabilityReason !== undefined ||
		view.deviceClass === "router-ethernet"
	)
		return "unknown";
	const observed = deriveModemStableKey(view.idPath);
	const { port: expected, born } = anchorOf(copy);
	const evidence = view.simPresenceEvidence;
	const primary =
		evidence?.kind === "sim-object-path" && isSimObjectPath(evidence.value);
	const moved =
		(view.ifname && modem.ifname && view.ifname !== modem.ifname) ||
		(observed && expected && observed !== expected);
	if (
		!moved &&
		(view.simPresence === "absent" ||
			(view.iccid?.trim() && view.iccid !== copy.iccid))
	)
		return "changed";
	if (
		moved ||
		(primary && modem.sim_object && evidence.value !== modem.sim_object)
	)
		return "elsewhere";
	if (
		view.config ||
		view.ifname !== modem.ifname ||
		evidence?.kind === "state-failed-reason" ||
		(evidence?.kind === "sim-slot-object-path" &&
			evidence.value !== modem.sim_object)
	)
		return "unknown";
	const matches =
		view.iccid !== undefined
			? view.iccid === modem.iccid
			: primary && evidence.value === modem.sim_object && born === service;
	return matches ? "same" : "unknown";
}

/** Did this observation end the copy? A number that now means something else
 * counts once this service knows the copy, or once its roster is complete. */
export function copyEnded(
	copy: Copy,
	modem: Modem,
	view: DbusModemView | undefined,
	service: object,
	complete: boolean,
): boolean {
	if (!view) return complete;
	const match = copyTarget(copy, modem, view, service);
	if (match === "same") anchorOf(copy).proven = service;
	return (
		match === "changed" ||
		(match === "elsewhere" && (complete || knowsCopy(copy, service)))
	);
}

/** Did anything the bus showed while the copy was being made end it? A modem it
 * has not listed yet proves nothing; one it listed and then dropped has gone. */
export function copyEndedWhileMade(copy: Copy, id: number, modem: Modem) {
	const anchor = anchorOf(copy);
	const { since } = anchor;
	anchor.since = undefined;
	let listed = false;
	for (let reading = since; reading; reading = reading.next) {
		const view = reading.views.find((entry) => entry.runtimeId === id);
		// A retained row belongs to the previous ModemManager, not this roster.
		listed ||= view !== undefined && view.availabilityReason === undefined;
		if (!listed || reading === since) continue;
		const { service, complete } = reading;
		if (copyEnded(copy, modem, view, service, complete)) return true;
	}
	return false;
}

export function copyVisible(
	modem: Modem,
	idPath: string | undefined,
	view?: DbusModemView,
	service?: object,
): boolean {
	if (!modem.apnCopy || copyRow(modem) !== "same") return false;
	const { port: bound } = anchorOf(modem.apnCopy);
	const port = deriveModemStableKey(idPath);
	if (bound && port !== bound) return false;
	return (
		view === undefined ||
		(deriveModemStableKey(view.idPath) === port &&
			copyTarget(modem.apnCopy, modem, view, service) === "same")
	);
}
