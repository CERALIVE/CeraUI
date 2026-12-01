import { expect, spyOn, test } from "bun:test";
import * as nm from "../modules/network/network-manager.ts";
import { rememberHotspotCredentials } from "../modules/wifi/hotspot-credentials.ts";
import { wifiBuildMsg } from "../modules/wifi/wifi.ts";
import {
	getWifiInterfaceByIfname,
	removeWifiInterface,
} from "../modules/wifi/wifi-connections.ts";
import {
	autoconnectFixture,
	MAC,
	PORT,
	PROFILE,
} from "./helpers/wifi-autoconnect-fixture.ts";
import {
	type NetdevLink,
	radioReplacementKinds,
	replacementLink,
} from "./helpers/wifi-incarnation-replacements.ts";
import { mockWifiNameEvidence } from "./helpers/wifi-name-evidence.ts";

const f = autoconnectFixture();
const OWNER = `${MAC}@${PORT}`;
const LIVE = "handoff-parent-ap";
const parentLink: NetdevLink = { assignment: "1", phy: 0, ifindex: 3 };
const twinLink: NetdevLink = { assignment: "1", phy: 1, ifindex: 5 };

function placeParent(link: NetdevLink | undefined) {
	mockWifiNameEvidence({ ...(link ? { wlan0: link } : {}), wlan1: twinLink });
}

/** The parent's row moves to a port key while discovery reads its live mode. */
async function handoffAcross(replace: () => void) {
	const legacy = f.profiles.get(PROFILE);
	if (!legacy) throw new Error("Missing legacy AP profile");
	f.profiles.set(LIVE, {
		...legacy,
		"connection.autoconnect": "no",
		"match.path": PORT,
	});
	rememberHotspotCredentials(OWNER, {
		ssid: "Policy AP",
		password: "fixture-password",
		conn: LIVE,
	});
	removeWifiInterface(MAC);
	placeParent(parentLink);
	f.list(["wlan0:wifi:disconnected:"]);
	await f.discover();
	f.witnesses.set("wlan1", {
		ifindex: 5,
		phy: "/sys/devices/policy/phy1",
		mac: MAC,
		path: "usb-OtherPort:2.0",
	});
	f.list([`wlan0:wifi:connected:${LIVE}`, "wlan1:wifi:disconnected:"]);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const getFields = nm.nmConnGetFields;
	spyOn(nm, "nmConnGetFields").mockImplementation(async (uuid, fields) => {
		if (
			uuid === LIVE &&
			fields.length === 1 &&
			fields[0] === "802-11-wireless.mode"
		) {
			entered.resolve();
			await release.promise;
		}
		return getFields(uuid, fields);
	});
	const discovery = f.discover();
	try {
		await entered.promise;
		replace();
	} finally {
		release.resolve();
		await discovery;
	}
}

const parentView = () => ({
	published: Object.values(wifiBuildMsg()).some(
		(row) => row.ifname === "wlan0",
	),
	owner: getWifiInterfaceByIfname("wlan0") !== undefined,
});

test("control: a handoff destination that stays the same netdev is published", async () => {
	await handoffAcross(() => undefined);
	expect(parentView()).toEqual({ published: true, owner: true });
});

test.each(radioReplacementKinds)(
	"a handoff destination replaced during its connection-mode read is not published (%s)",
	async (kind) => {
		await handoffAcross(() => placeParent(replacementLink(kind, parentLink)));
		expect(parentView()).toEqual({ published: false, owner: false });
	},
);
