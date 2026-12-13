export type NetdevLink = {
	readonly assignment: string;
	readonly phy: number;
	readonly ifindex: number;
};

/** Every way the netdev holding a name can stop being the one CeraUI observed. */
export const replacementKinds = [
	"vanish",
	"kernel radio",
	"tool-created",
	"foreign AP",
	"same netdev again",
] as const;

export type ReplacementKind = (typeof replacementKinds)[number];

/** Physical radios cannot be a foreign AP leg. */
export const radioReplacementKinds = replacementKinds.filter(
	(kind) => kind !== "foreign AP",
);

export function replacementLink(
	kind: ReplacementKind,
	before: NetdevLink,
): NetdevLink | undefined {
	const ifindex = before.ifindex + 20;
	switch (kind) {
		case "vanish":
			return undefined;
		case "kernel radio":
			return { assignment: "2", phy: before.phy + 1, ifindex };
		case "tool-created":
			return { assignment: "3", phy: before.phy, ifindex };
		case "foreign AP":
		case "same netdev again":
			return { ...before, ifindex };
	}
}
