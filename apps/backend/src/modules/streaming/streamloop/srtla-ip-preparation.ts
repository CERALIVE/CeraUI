/*
    CeraUI - web UI for the CERALIVE project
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

// Resolving the bonded link set for a launch and publishing it, IP list plus
// bind-map sidecar, before anything is spawned.

import { isLocalIp } from "../../../helpers/ip-addresses.ts";
import type { BondEntry } from "../bind-map.ts";
import type { BindMapPublication } from "../bind-map-writer.ts";
import { sourceOptions } from "../paired-bond.ts";
import {
	captureBond,
	genSrtlaBondEntries,
	genSrtlaBondEntriesForLocalIpAddress,
	publishSrtlaBond,
} from "../srtla.ts";
import {
	StreamStartFailure,
	typedStartFailure,
} from "../start-failure-taxonomy.ts";
import {
	currentManagedLaunch,
	currentStreamLaunchOwner,
} from "../stream-launch-ownership.ts";

export type SrtlaIpPreparationDeps = {
	readonly isLocal: (address: string) => boolean;
	readonly localList: (address: string) => BondEntry[];
	readonly bondedList: () => BondEntry[];
	readonly writeList: (
		entries: readonly BondEntry[],
		current: ReturnType<typeof captureBond>,
	) => Promise<BindMapPublication>;
};

const defaultSrtlaIpPreparationDeps: SrtlaIpPreparationDeps = {
	isLocal: isLocalIp,
	localList: genSrtlaBondEntriesForLocalIpAddress,
	bondedList: genSrtlaBondEntries,
	writeList: publishSrtlaBond,
};

/**
 * Publish the bond for a launch, and refuse the launch when there is none.
 *
 * The returned publication is what tells the caller whether a SIGHUP is owed and
 * whether the spawn may carry `--bind-map`; a bond with no links throws before
 * anything reaches disk.
 */
export async function prepareSrtlaIpAddresses(
	srtlaAddr: string,
	deps: SrtlaIpPreparationDeps = defaultSrtlaIpPreparationDeps,
	managed = currentManagedLaunch(),
	owns = currentStreamLaunchOwner(),
): Promise<BindMapPublication> {
	const bond = managed?.bond;
	const eligible = bond
		? sourceOptions
		: !managed && deps.isLocal(srtlaAddr)
			? () => deps.localList(srtlaAddr)
			: deps.bondedList;
	const options = eligible();
	const rosterCurrent = bond && captureBond(options, eligible);
	const entries = bond ? await bond.choose(managed.endpoint, options) : options;
	if (entries.length === 0) {
		if (managed) throw familyUnavailable(managed.attemptId);
		throw new Error("no_available_network_connections");
	}
	const current = rosterCurrent ?? captureBond(entries, eligible);
	const publication = await deps.writeList(
		entries,
		() => owns() && managed?.bond === bond && current(),
	);
	// The old list is still on disk, and it may name the other address family.
	if (managed && !publication.ok && publication.reason === "ips_write_failed")
		throw familyUnavailable(managed.attemptId);
	if (bond && publication.ok) bond.published(entries, publication.generation);
	return publication;
}

function familyUnavailable(attemptId: string): StreamStartFailure {
	return new StreamStartFailure(
		typedStartFailure(
			attemptId,
			"params",
			"start_invalid",
			"relay_family_unavailable",
		),
	);
}
