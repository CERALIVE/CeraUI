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

interface ConfigWrite {
	previous: { readonly hadKey: boolean; readonly value: unknown };
	readonly written: unknown;
}

// Oldest to newest provisional writes, scoped to each field of the live config.
const pendingWrites = new WeakMap<object, Map<string, ConfigWrite[]>>();

/** One config transaction per command; only overlapping writes share undo state. */
export function configPatchOp(type: keyof typeof configPatches): RevertibleOp {
	let target: object | undefined;
	let retireCachedRelays: (() => void) | undefined;
	const changes = new Map<string, ConfigWrite>();

	function settle(outcome: "commit" | "revert"): void {
		if (target === undefined) return;
		const fields = pendingWrites.get(target);
		if (fields === undefined) return;
		for (const [key, write] of changes) {
			const chain = fields.get(key);
			const latest = chain?.at(-1);
			if (chain === undefined || latest === undefined) continue;
			const index = chain.indexOf(write);
			if (index < 0) continue;
			if (!Bun.deepEquals(Reflect.get(target, key), latest.written)) {
				// An independent writer broke the chain.
				chain.length = 0;
			} else if (outcome === "commit") {
				// A confirmed write is the new baseline for every later write.
				chain.splice(0, index + 1);
			} else {
				const successor = chain[index + 1];
				if (successor !== undefined) {
					// A later timeout must not resurrect this expired value.
					successor.previous = write.previous;
				} else {
					if (
						key === "remote_key" &&
						!Object.is(latest.written, write.previous.value)
					)
						retireCachedRelays?.();
					if (write.previous.hadKey)
						Reflect.set(target, key, write.previous.value);
					else Reflect.deleteProperty(target, key);
				}
				chain.splice(index, 1);
			}
			if (chain.length === 0) fields.delete(key);
		}
		changes.clear();
	}

	return {
		revertible: true,
		snapshot: async () => changes,
		apply: async (payload) => {
			const patch = configPatches[type].parse(payload ?? {});
			const { getConfig, saveConfig } = await import("../config.ts");
			const { broadcastConfig } = await import("../../rpc/config-broadcast.ts");
			if (type === "device.remoteKeyChange")
				({ retireCachedRelays } = await import("../remote/remote-relays.ts"));
			const config = getConfig();
			target = config;
			const fields =
				pendingWrites.get(config) ?? new Map<string, ConfigWrite[]>();
			// Capture prior values in the same turn as the write, after lazy imports.
			for (const [key, written] of Object.entries(patch)) {
				if (written === undefined) continue;
				const hadKey = Object.hasOwn(config, key);
				const previous: unknown = Reflect.get(config, key);
				const latest = fields.get(key)?.at(-1);
				const unchanged = hadKey && Bun.deepEquals(previous, written);
				// Only the dedicated key rotation expresses intent to keep a value it echoes.
				if (
					unchanged &&
					(type !== "device.remoteKeyChange" ||
						!Bun.deepEquals(latest?.written, written))
				)
					continue;
				if (!unchanged && key === "remote_key") retireCachedRelays?.();
				changes.set(key, {
					previous: { hadKey, value: structuredClone(previous) },
					written,
				});
				if (!unchanged) Reflect.set(config, key, structuredClone(written));
			}
			saveConfig();
			for (const [key, write] of changes) {
				const chain = fields.get(key);
				if (
					chain !== undefined &&
					Bun.deepEquals(chain.at(-1)?.written, write.previous.value)
				) {
					chain.push(write);
				} else {
					fields.set(key, [write]);
				}
			}
			pendingWrites.set(config, fields);
			broadcastConfig(config);
			return structuredClone(config);
		},
		commit: () => settle("commit"),
		revert: async () => {
			const { getConfig, saveConfig } = await import("../config.ts");
			const { broadcastConfig } = await import("../../rpc/config-broadcast.ts");
			const config = getConfig();
			if (config === target) {
				settle("revert");
				saveConfig();
				broadcastConfig(config);
			}
			return structuredClone(config);
		},
	};
}
