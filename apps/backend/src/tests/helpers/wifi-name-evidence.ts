import { spyOn } from "bun:test";
import { wifiInterfaceReaders } from "../../modules/wifi/wifi-interface-creation.ts";

type Link = {
	readonly assignment?: string;
	readonly phy?: number;
	readonly ifindex?: number;
	readonly phyError?: string;
};

function sysfsError(code: string) {
	return Object.assign(new Error(code), { code });
}

export function mockWifiNameEvidence(links: Readonly<Record<string, Link>>) {
	const lookup = (path: string) => links[path.split("/")[4] ?? ""];
	return {
		pathExists: spyOn(wifiInterfaceReaders, "pathExists").mockImplementation(
			(path) =>
				typeof path === "string" &&
				(path.endsWith("/phy80211")
					? lookup(path)?.phy !== undefined
					: /^\/sys\/class\/net\/[^/]+$/.test(path) &&
						lookup(path) !== undefined),
		),
		readText: spyOn(wifiInterfaceReaders, "readText").mockImplementation(
			(path) => {
				const link = lookup(path);
				if (
					path.endsWith("/name_assign_type") &&
					link?.assignment !== undefined
				)
					return link.assignment;
				if (path.endsWith("/ifindex") && link?.ifindex !== undefined)
					return String(link.ifindex);
				if (path.endsWith("/phy80211/index")) {
					if (link?.phyError) throw sysfsError(link.phyError);
					if (link?.phy !== undefined) return String(link.phy);
				}
				throw sysfsError("EIO");
			},
		),
		readdir: spyOn(wifiInterfaceReaders, "readdir").mockImplementation(() =>
			Object.keys(links),
		),
		realpath: spyOn(wifiInterfaceReaders, "realpath").mockImplementation(
			(path) => {
				const link = lookup(path);
				if (link?.phyError) throw sysfsError(link.phyError);
				if (!path.endsWith("/phy80211") || link?.phy === undefined)
					throw sysfsError("ENOENT");
				return `/sys/devices/phy${link.phy}`;
			},
		),
	};
}
