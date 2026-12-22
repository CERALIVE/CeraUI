import { spyOn } from "bun:test";
import {
	type DbusTransport,
	type DbusValue,
	isVariant,
	variant,
} from "@ceralive/modem-control/transport";
import { nmActivationBus } from "../../modules/network/network-manager-profile-instance.ts";

function decode(settings: DbusValue | undefined) {
	if (!Array.isArray(settings)) throw new Error("Missing station settings");
	const fields: Record<string, DbusValue> = {};
	for (const section of settings) {
		if (!Array.isArray(section) || !Array.isArray(section[1]))
			throw new Error("Missing section");
		for (const pair of section[1]) {
			if (!Array.isArray(pair) || pair[1] === undefined || !isVariant(pair[1]))
				throw new Error("Missing setting variant");
			fields[`${section[0]}.${pair[0]}`] = pair[1].value;
		}
	}
	return fields;
}

/** nmcli prints addresses in upper case and matches them by exact text. */
export const STATION_BSSID = "AA:BC:DE:F0:12:3F";

/** One row of the live-target scan, escaped as `nmcli --terse` prints it. */
export function stationScanRow(
	ssid: string,
	security: string,
	{
		bssid = STATION_BSSID,
		bytes = Buffer.from(ssid),
		rsn = "(none)",
		channel = "6",
		freq = "2437 MHz",
	}: {
		bssid?: string;
		bytes?: Uint8Array;
		rsn?: string;
		channel?: string;
		freq?: string;
	} = {},
) {
	return [
		bssid,
		ssid,
		Buffer.from(bytes).toString("hex").toUpperCase(),
		security,
		"(none)",
		rsn,
		channel,
		freq,
	]
		.map((field) => field.replace(/[\\:]/g, "\\$&"))
		.join(":");
}

export function stationBus(
	uuid: ReturnType<typeof crypto.randomUUID>,
	ssid: string,
) {
	const random = spyOn(crypto, "randomUUID").mockReturnValue(uuid);
	const writes: ReturnType<typeof decode>[] = [];
	const path = "/org/freedesktop/NetworkManager/Settings/17";
	let saved: DbusValue | undefined;
	const state = {
		random,
		written: async (_fields: ReturnType<typeof decode>): Promise<void> =>
			undefined,
		savedKeyMgmt: (_uuid: string): string => "wpa-psk",
		failure: "",
		closed: 0,
		writes,
	};
	const open = spyOn(nmActivationBus, "open").mockImplementation(
		() =>
			({
				connect: async () => undefined,
				disconnect: async () => {
					state.closed++;
				},
				isConnected: () => true,
				on: () => undefined,
				off: () => undefined,
				subscriptionCount: () => 0,
				subscribeSignal: async () => {
					throw new Error("Unexpected subscription");
				},
				callMethod: async ({ member, args, signature }) => {
					if (member === "GetNameOwner")
						return { signature: "s", body: [":1.5"] };
					if (member === "GetConnectionByUuid") {
						saved = args?.[0];
						return { signature: "o", body: [path] };
					}
					if (member === "GetSettings" && typeof saved === "string") {
						return {
							signature: "a{sa{sv}}",
							body: [
								[
									[
										"connection",
										[
											["uuid", variant("s", saved)],
											["autoconnect-priority", variant("i", 9)],
										],
									],
									[
										"802-11-wireless",
										[["ssid", variant("ay", Buffer.from(ssid))]],
									],
									[
										"802-11-wireless-security",
										[["key-mgmt", variant("s", state.savedKeyMgmt(saved))]],
									],
								],
							],
						};
					}
					if (
						member === "AddConnection2" &&
						signature === "a{sa{sv}}ua{sv}" &&
						args?.[1] === 33
					) {
						const fields = decode(args[0]);
						writes.push(fields);
						await state.written(fields);
						if (state.failure === "interrupt")
							throw new Error(`Bus refused ${JSON.stringify(fields)}`);
						return { signature: "oa{sv}", body: [state.failure || path, []] };
					}
					if (member === "Update" && signature === "a{sa{sv}}") {
						const fields = decode(args?.[0]);
						writes.push(fields);
						await state.written(fields);
						if (state.failure)
							throw new Error(`Bus refused ${JSON.stringify(fields)}`);
						return { signature: "", body: [] };
					}
					throw new Error(`Unexpected call ${member}`);
				},
			}) satisfies DbusTransport,
	);
	return Object.assign(state, {
		restore: () => {
			open.mockRestore();
			random.mockRestore();
		},
	});
}
