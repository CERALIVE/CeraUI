import { z } from "zod";
import { runtimeConfigSchema } from "../../helpers/config-schemas.ts";
import type { RevertibleOp } from "./self-fencing.ts";

// The command envelope has a generic payload. These are the subsets its
// default config writers own, not replacements for the producer wire schema.
const configPatches = {
	"network.reconfig": runtimeConfigSchema
		.pick({
			country: true,
			wifi_modes: true,
			eth_roles: true,
			bond_opt_out: true,
			// The legacy owner SSH config save uses this command envelope.
			ssh_pass: true,
		})
		.extend({
			iface: z.string().optional(),
			dhcp: z.boolean().optional(),
			address: z.string().optional(),
			gateway: z.string().optional(),
		}),
	"modem.reconfig": z.object({
		apn: z.string().optional(),
		roaming: z.boolean().optional(),
		network_type: z.string().optional(),
	}),
	"device.remoteKeyChange": runtimeConfigSchema.pick({ remote_key: true }),
} as const;

/** One config transaction per command; the undo log contains only its writes. */
export function configPatchOp(type: keyof typeof configPatches): RevertibleOp {
	let target: object | undefined;
	const changes = new Map<
		string,
		{
			readonly hadKey: boolean;
			readonly previous: unknown;
			readonly written: unknown;
		}
	>();
	return {
		revertible: true,
		snapshot: async () => changes,
		apply: async (payload) => {
			const patch = configPatches[type].parse(payload ?? {});
			const { getConfig, saveConfig } = await import("../config.ts");
			const { broadcastConfig } = await import("../../rpc/config-broadcast.ts");
			const config = getConfig();
			target = config;
			// Capture prior values in the same turn as the write, after lazy imports.
			for (const [key, written] of Object.entries(patch)) {
				if (written === undefined) continue;
				const hadKey = Object.hasOwn(config, key);
				const previous: unknown = Reflect.get(config, key);
				if (hadKey && Bun.deepEquals(previous, written)) continue;
				changes.set(key, {
					hadKey,
					previous: structuredClone(previous),
					written,
				});
				Reflect.set(config, key, structuredClone(written));
			}
			saveConfig();
			broadcastConfig(config);
			return structuredClone(config);
		},
		revert: async () => {
			const { getConfig, saveConfig } = await import("../config.ts");
			const { broadcastConfig } = await import("../../rpc/config-broadcast.ts");
			const config = getConfig();
			if (config !== target) return structuredClone(config);
			for (const [key, { hadKey, previous, written }] of changes) {
				// A newer write to this field wins too.
				if (!Bun.deepEquals(Reflect.get(config, key), written)) continue;
				if (hadKey) Reflect.set(config, key, previous);
				else Reflect.deleteProperty(config, key);
			}
			saveConfig();
			broadcastConfig(config);
			return structuredClone(config);
		},
	};
}
