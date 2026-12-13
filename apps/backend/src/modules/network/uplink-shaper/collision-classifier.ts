import { argMatch, ID_RE, run, runWithStdin } from "../../../helpers/run.ts";
import { interfaceEffect } from "../interface-effect.ts";
import type { CollisionShapingInputs } from "../uplink-steering/state-builder.ts";
import { SHAPER_CONFIG } from "./contracts.ts";

const TABLE = "ip ceralive_shaper";
const OWNER = "CeraUI uplink shaper";

export function collisionClassifierRules(
	collision: Pick<CollisionShapingInputs, "zones" | "ifnames">,
): string {
	const names = collision.ifnames.map(nftIfname).join(", ");
	const rules = collision.zones.map(
		({ ifname, ipv4Cidr }) =>
			`add rule ${TABLE} classify iifname ${nftIfname(ifname)} ip saddr ${ipv4Cidr} oifname { ${names} } counter meta priority set ${SHAPER_CONFIG.rootHandle}2`,
	);
	// No packet/conntrack mark or verdict: only the egress qdisc reads this class.
	return `create table ${TABLE} { comment "${OWNER}"; }
add chain ${TABLE} classify { type filter hook forward priority filter + 1; policy accept; }
${rules.join("\n")}\n`;
}

function nftIfname(ifname: string): string {
	return `"${argMatch(ID_RE, ifname)}"`;
}

export class CollisionClassifier {
	#applied: string | undefined;

	async retained(): Promise<boolean> {
		return (await readTable())?.owned === true;
	}

	/** Returns true only if this call installed a previously absent classifier. */
	async apply(collision?: CollisionShapingInputs): Promise<boolean> {
		const table = await readTable();
		const rules =
			collision?.zones.length && collision.ifnames.length
				? collisionClassifierRules(collision)
				: undefined;
		if (table !== undefined && !table.owned) {
			if (rules === undefined) return false;
			throw new Error(`Refusing to replace foreign nft table ${TABLE}`);
		}
		if (table === undefined && rules === undefined) return false;
		return interfaceEffect(collision?.current, async () => {
			if (table !== undefined && rules !== undefined && rules === this.#applied)
				return false;
			// Delete only the instance we inspected. Exclusive create makes the
			// whole batch fail if someone else claimed the name in the meantime.
			const remove =
				table === undefined ? "" : `delete table ip handle ${table.handle}\n`;
			await runWithStdin("nft", ["--file", "-"], `${remove}${rules ?? ""}`);
			this.#applied = rules;
			return table === undefined;
		});
	}
}

async function readTable() {
	const tables = await run("nft", ["list", "tables"]);
	if (!tables.split("\n").includes(`table ${TABLE}`)) return undefined;
	// nft 1.0.6 exposes the table comment only in its text output.
	const [header, comment] = (
		await run("nft", ["--handle", "list", "table", ...TABLE.split(" ")])
	).split("\n");
	const handle = header?.match(
		/^table ip ceralive_shaper \{ # handle ([1-9]\d*)$/,
	)?.[1];
	if (handle === undefined)
		throw new Error(`Cannot read nft table handle for ${TABLE}`);
	return { handle, owned: comment?.trim() === `comment "${OWNER}"` };
}
