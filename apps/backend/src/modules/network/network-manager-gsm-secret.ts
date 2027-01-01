import { isVariant, type MethodReply } from "@ceralive/modem-control/transport";
import { logger } from "../../helpers/logger.ts";
import { nmActivationBus } from "./network-manager-profile-instance.ts";

const NM = "org.freedesktop.NetworkManager";
const SETTINGS = `${NM}.Settings`;

/** NetworkManager omits unset secrets. An invalid reply is not an omission. */
function passwordAbsent({ signature, body }: MethodReply): boolean {
	const [sections] = body;
	if (
		signature !== "a{sa{sv}}" ||
		body.length !== 1 ||
		!Array.isArray(sections)
	)
		return false;
	if (sections.length === 0) return true;
	const [gsm] = sections;
	if (
		sections.length !== 1 ||
		!Array.isArray(gsm) ||
		gsm.length !== 2 ||
		gsm[0] !== "gsm" ||
		!Array.isArray(gsm[1])
	)
		return false;
	return gsm[1].every(
		(pair) =>
			Array.isArray(pair) &&
			pair.length === 2 &&
			typeof pair[0] === "string" &&
			pair[1] !== undefined &&
			isVariant(pair[1]) &&
			(pair[0] !== "password" ||
				(pair[1].signature === "s" && pair[1].value === "")),
	);
}

/** nmcli also prints a blank on refusal. Ask the daemon that resolved this
 * UUID directly, so a restart cannot silently reuse its settings path. */
export async function confirmBlankGsmPassword(uuid: string): Promise<boolean> {
	try {
		const bus = nmActivationBus.open();
		try {
			await bus.connect();
			const owner = await bus.callMethod({
				destination: "org.freedesktop.DBus",
				path: "/org/freedesktop/DBus",
				interface: "org.freedesktop.DBus",
				member: "GetNameOwner",
				signature: "s",
				args: [NM],
				timeoutMs: 1000,
			});
			const destination = owner.body[0];
			if (typeof destination !== "string" || !destination.startsWith(":"))
				return false;
			const target = await bus.callMethod({
				destination,
				path: "/org/freedesktop/NetworkManager/Settings",
				interface: SETTINGS,
				member: "GetConnectionByUuid",
				signature: "s",
				args: [uuid],
				timeoutMs: 1000,
			});
			const path = target.body[0];
			if (
				typeof path !== "string" ||
				!/^\/org\/freedesktop\/NetworkManager\/Settings\/\d+$/.test(path)
			)
				return false;
			const reply = await bus.callMethod({
				destination,
				path,
				interface: `${SETTINGS}.Connection`,
				member: "GetSecrets",
				signature: "s",
				args: ["gsm"],
				timeoutMs: 1000,
			});
			return passwordAbsent(reply);
		} finally {
			// Never wait for the close: a silent bus would hold the profile lock.
			void bus.disconnect().catch((error: unknown) => {
				logger.warn("Password check: bus did not close", { error });
			});
		}
	} catch (error) {
		if (error instanceof Error) return false;
		throw error;
	}
}
