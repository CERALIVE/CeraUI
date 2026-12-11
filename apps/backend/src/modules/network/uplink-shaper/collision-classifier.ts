import { argMatch, ID_RE, runWithStdin } from "../../../helpers/run.ts";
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

	async apply(collision?: CollisionShapingInputs): Promise<void> {
		const rules = collisionClassifierRules(collision);
		await interfaceEffect(collision?.current, async () => {
			if (rules === this.#applied) return;
			await runWithStdin("nft", ["--file", "-"], rules);
			this.#applied = rules;
		});
	}
}
