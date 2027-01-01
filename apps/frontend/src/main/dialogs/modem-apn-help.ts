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

/**
 * Which modems are offered mobile-data help, and which SIM and modem a draft or
 * an answer belongs to. Pure, so both rules can be read without the dialog.
 */

import type { Modem } from "@ceraui/rpc/schemas";

import {
	activeSimLock,
	isSimlessModem,
	resolveClassBand,
} from "../network/cellular-row";
import { simIccid } from "./modem-detail";

export interface ModemIdentity {
	readonly deviceId: string;
	readonly ifname: string;
	readonly iccid: string | undefined;
	readonly stableKey: string | undefined;
	/** The device reports no SIM, whichever of its two fields says so. */
	readonly simGone: boolean;
}

export function readModemIdentity(
	deviceId: string | number,
	modem: Modem,
): ModemIdentity {
	return {
		deviceId: String(deviceId),
		ifname: modem.ifname,
		iccid: simIccid(modem.iccid),
		stableKey: modem.stable_key || undefined,
		// Both, because `no_sim` is left out while the old profile is still listed.
		simGone: isSimlessModem(modem) || modem.sim_presence === "absent",
	};
}

/**
 * Every fact known when the dialog opened must still hold.
 *
 * A fact that arrives later is not a swap. A known one that disappears is: the
 * device withholds the ICCID while the SIM behind it is changing, so "missing"
 * cannot be read as "still the same card".
 *
 * A SIM taken out ends it too, and that is the only evidence there is for a card
 * the modem never identified: whatever is inserted next only looks like an ICCID
 * learned late. A slot that merely cannot be read is not a removal.
 */
export function isSameModem(
	known: ModemIdentity,
	current: ModemIdentity,
): boolean {
	return (
		known.deviceId === current.deviceId &&
		known.ifname === current.ifname &&
		known.simGone === current.simGone &&
		(known.iccid === undefined || known.iccid === current.iccid) &&
		(known.stableKey === undefined || known.stableKey === current.stableKey)
	);
}

/**
 * Help is for a SIM this device manages. An empty slot, a blocking SIM lock, a
 * router dongle and an unmanaged transport each keep their own guidance.
 */
export function offersApnHelp(modem: Modem): boolean {
	return (
		resolveClassBand(modem.device_class) === "mm-managed" &&
		!isSimlessModem(modem) &&
		activeSimLock(modem) === undefined
	);
}
