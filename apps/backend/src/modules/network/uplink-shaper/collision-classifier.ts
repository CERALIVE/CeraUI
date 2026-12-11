import { argMatch, ID_RE, run, runWithStdin } from "../../../helpers/run.ts";
import { interfaceEffect } from "../interface-effect.ts";
import type { CollisionShapingInputs } from "../uplink-steering/state-builder.ts";
import { SHAPER_CONFIG } from "./contracts.ts";

const TABLE = "ip ceralive_shaper";
const REMOVE_TABLE = `add table ${TABLE}\ndelete table ${TABLE}\n`;

export function collisionClassifierRules(
	collision?: Pick<CollisionShapingInputs, "zones" | "ifnames">,
): string {
	if (!collision?.zones.length || !collision.ifnames.length)
		return REMOVE_TABLE;
	const names = collision.ifnames.map(nftIfname).join(", ");
	const rules = collision.zones.map(
		({ ifname, ipv4Cidr }) =>
			`\t\tiifname ${nftIfname(ifname)} ip saddr ${ipv4Cidr} oifname { ${names} } counter meta priority set ${SHAPER_CONFIG.rootHandle}2`,
	);
	// No packet/conntrack mark or verdict: only the egress qdisc reads this class.
	return `${REMOVE_TABLE}table ${TABLE} {
	chain classify {
		type filter hook forward priority filter + 1; policy accept;
${rules.join("\n")}
	}
}
`;
}

function nftIfname(ifname: string): string {
	return `"${argMatch(ID_RE, ifname)}"`;
}

export class CollisionClassifier {
	#applied: string | undefined;

	async retained(): Promise<boolean> {
		if (this.#applied !== undefined) return this.#applied !== REMOVE_TABLE;
		const tables = await run("nft", ["list", "tables"]);
		const present = tables.split("\n").includes(`table ${TABLE}`);
		if (!present) this.#applied = REMOVE_TABLE;
		return present;
	}

	async apply(collision?: CollisionShapingInputs): Promise<void> {
		const rules = collisionClassifierRules(collision);
		await interfaceEffect(collision?.current, async () => {
			if (rules === this.#applied) return;
			this.#applied = undefined;
			await runWithStdin("nft", ["--file", "-"], rules);
			this.#applied = rules;
		});
	}
}
