import { spyOn } from "bun:test";
import { stat, writeFile } from "node:fs/promises";
import * as runner from "../../helpers/run.ts";
import * as instances from "../../modules/network/network-manager-profile-instance.ts";
import { decodeProfile, encodeProfile } from "./wifi-first-ap-keyfile-codec.ts";
import { firstApKeyfiles } from "./wifi-first-ap-keyfiles.ts";

/** Fake NetworkManager inventory and serializer below the real secret verifier. */
export function savedProfileKeyfile(
	uuid: string,
	profile: Readonly<Record<string, string>>,
) {
	const contents = {
		...profile,
		"connection.uuid": uuid,
		"802-11-wireless-security.psk-flags": "0",
	};
	const files = firstApKeyfiles(() => encodeProfile(contents));
	const filename = files.filename(uuid);
	spyOn(instances, "readNmProfileInstance").mockImplementation(
		async (id, expected) => {
			if (
				id !== uuid ||
				expected?.["802-11-wireless-security.psk-flags"] !== "0"
			)
				return undefined;
			const info = await stat(filename, { bigint: true });
			return {
				path: "/org/freedesktop/NetworkManager/Settings/1",
				fingerprint: "saved-hotspot-profile",
				file: {
					filename,
					device: String(info.dev),
					inode: String(info.ino),
					ctime: String(info.ctimeNs),
				},
			};
		},
	);
	spyOn(runner, "runWithStdin").mockImplementation(
		async (binary, args, input) => {
			if (
				binary !== "nmcli" ||
				args.slice(0, 3).join(" ") !== "--offline connection modify"
			)
				throw new Error("Unexpected keyfile serializer command");
			const fields = decodeProfile(input);
			for (let i = 3; i < args.length; i += 2) {
				const [name, value] = [args[i], args[i + 1]];
				if (name === undefined || value === undefined)
					throw new Error("Incomplete keyfile settings");
				fields[name] = value;
			}
			return encodeProfile(fields);
		},
	);
	return {
		close: files.close,
		removeSecret: () =>
			writeFile(
				filename,
				encodeProfile({ ...contents, "802-11-wireless-security.psk": "" }),
			),
	};
}
