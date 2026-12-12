import { spyOn } from "bun:test";
import { resetConcurrentDiscoveryWitnessForTest } from "../../modules/wifi/wifi-concurrent-interface.ts";
import {
	radioIdentityReaders,
	wifiRadioIdentity,
} from "../../modules/wifi/wifi-radio-identity.ts";
import { wifiRadioObservation } from "../../modules/wifi/wifi-radio-observation.ts";
import type { RadioFixture } from "./wifi-radio-equivalence.ts";

export async function fakeShadowSysfs(radios: () => readonly RadioFixture[]) {
	const inventory = spyOn(
		radioIdentityReaders,
		"readPhyInventory",
	).mockImplementation(async () =>
		[...new Set(radios().map(({ phy }) => phy))]
			.map((phy) => `Wiphy phy${phy}`)
			.join("\n"),
	);
	const devicePath = spyOn(
		radioIdentityReaders,
		"readDevicePath",
	).mockImplementation(async (ifname) => {
		const radio = radios().find((row) => row.ifname === ifname);
		return radio ? `platform-equivalence-phy${radio.phy}` : undefined;
	});
	const udev = spyOn(
		radioIdentityReaders,
		"readUdevProperties",
	).mockReturnValue(undefined);
	const text = spyOn(radioIdentityReaders, "readText").mockImplementation(
		async (path) => {
			const radio = radios().find(
				(r) =>
					path.includes(`/net/${r.ifname}/`) ||
					path.startsWith(`/sys/devices/equivalence/phy${r.phy}/`),
			);
			if (radio?.beforeRead) await radio.beforeRead(path);
			if (path.endsWith("/ifindex")) return radio?.ifindex.toString();
			if (path.endsWith("/index")) return radio?.phy.toString();
			if (path.endsWith("/macaddress")) return radio?.permanent;
			return undefined;
		},
	);
	const realpath = spyOn(radioIdentityReaders, "realpath").mockImplementation(
		async (path) => {
			const radio = radios().find(
				(r) => path === `/sys/class/net/${r.ifname}/phy80211`,
			);
			return radio ? `/sys/devices/equivalence/phy${radio.phy}` : undefined;
		},
	);
	wifiRadioObservation.stop();
	await wifiRadioObservation.settled;
	await wifiRadioIdentity.discover([]);
	return async () => {
		wifiRadioObservation.stop();
		await wifiRadioObservation.settled;
		// Stopping preserves the last physical witnesses for the next sample.
		wifiRadioObservation.reopenForTest();
		// Discovery through this sysfs also recorded the hybrid first-discovery witness.
		resetConcurrentDiscoveryWitnessForTest();
		await wifiRadioIdentity.discover([]);
		realpath.mockRestore();
		text.mockRestore();
		devicePath.mockRestore();
		udev.mockRestore();
		inventory.mockRestore();
	};
}
