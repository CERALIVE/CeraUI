import { nmConnsGetFields } from "../network/network-manager.ts";
import { confirmBlankGsmPassword } from "../network/network-manager-gsm-secret.ts";
import { resolveGsmAutoconfigSupport } from "./gsm-autoconfig.ts";
import { type GsmConnections, preferGsmConnection } from "./gsm-connections.ts";
import type { ModemConfig } from "./modems-state.ts";

type Saved = GsmConnections["byUuid"][string] & {
	/** Set by hand, readable, and kept by the device: safe to store again. */
	storable: boolean;
};

const FIELDS = [
	"gsm.device-id",
	"gsm.sim-id",
	"gsm.sim-operator-id",
	"gsm.apn",
	"gsm.username",
	"gsm.password",
	"gsm.home-only",
	"gsm.network-id",
	"gsm.auto-config",
	"gsm.password-flags",
] as const;

/**
 * The listed profiles as they are now, read once for one new profile. The answer
 * is never kept or shared: nothing but that creation may act on it.
 */
async function readSaved(
	list: GsmConnections,
	sim: string,
	home: string,
): Promise<Saved[] | undefined> {
	const listed = Object.values(list.byUuid);
	if (listed.length === 0) return [];
	const rows = await nmConnsGetFields(
		listed.map(({ uuid }) => uuid),
		FIELDS,
	);
	if (!rows) return undefined;
	const saved: Saved[] = [];
	for (const [i, profile] of listed.entries()) {
		const [
			deviceId = "",
			simId = "",
			operatorId = "",
			apn = "",
			username = "",
			password = "",
			homeOnly = "",
			network = "",
			mode = "",
			flags = "",
		] = rows[i] ?? [];
		// A shifted line moves every later value.
		if (!/^(?:yes|no)$/.test(homeOnly)) return undefined;
		let storable =
			mode === "no" &&
			!/^(?:<hidden>|--|\*+|•+)$/i.test(password) &&
			(/^0(?: \(none\))?$/.test(flags) ||
				(password === "" && /^4(?: \(not[ -]required\))?$/.test(flags)));
		// nmcli prints a refused password as an empty one.
		if (storable && password === "" && flags.startsWith("0"))
			storable =
				profile.password === "" &&
				(simId === sim || (home !== "" && operatorId === home)) &&
				(await confirmBlankGsmPassword(profile.uuid));
		saved.push({
			...profile,
			deviceId,
			simId,
			operatorId,
			apn,
			username,
			password,
			roaming: homeOnly === "no",
			network,
			storable,
		});
	}
	return saved;
}

function preferred(profiles: Saved[]): Saved | undefined {
	return profiles.reduce<Saved | undefined>(
		(best, next) =>
			best && preferGsmConnection(best, next) === best ? best : next,
		undefined,
	);
}

/** Another card's login, only when every saved card on this network agrees. */
function agreed(peers: Saved[], home: string): Saved | undefined {
	const [first] = peers;
	return first &&
		/^[0-9]{5,6}$/.test(home) &&
		/^[A-Za-z0-9._-]{1,64}$/.test(first.apn) &&
		peers.every(
			({ simId, storable, apn, username, password }) =>
				storable &&
				simId.trim() &&
				simId !== "--" &&
				apn === first.apn &&
				username === first.username &&
				password === first.password,
		)
		? first
		: undefined;
}

/**
 * Settings for a modem and SIM that have no profile yet.
 *
 * The same card in another modem keeps its own manual login. A new card takes
 * the one its home network's saved cards agree on. Anything short of that
 * starts on Automatic; `proposed` then still supplies roaming and network lock.
 * `undefined` means the list is already out of date, so nothing may be created.
 */
export async function chooseNewProfile(
	list: GsmConnections,
	proposed: ModemConfig,
	target: { device: string; sim: string; home: string; certain: boolean },
): Promise<{ config: ModemConfig; copied: boolean } | undefined> {
	const { device, sim, home } = target;
	const saved =
		target.certain && resolveGsmAutoconfigSupport()
			? ((await readSaved(list, sim, home)) ?? [])
			: [];
	// Another program just bound a profile to this modem and card.
	if (saved.some((p) => p.deviceId === device && p.simId === sim))
		return undefined;
	const own = preferred(saved.filter(({ simId }) => simId === sim));
	const peers = saved.filter(
		({ operatorId }) => home !== "" && operatorId === home,
	);
	const login = own ? (own.storable ? own : undefined) : agreed(peers, home);
	const { roaming, network } = preferred(peers) ?? proposed;
	return {
		config: {
			autoconfig: login === undefined,
			apn: login?.apn ?? "internet",
			username: login?.username ?? "",
			password: login?.password ?? "",
			roaming,
			network,
		},
		copied: login !== undefined && own === undefined,
	};
}
