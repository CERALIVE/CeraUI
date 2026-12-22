import type { LaunchProof } from "./stream-launch-proof.ts";

// A leaf: modem and update admission must not initialize the streaming graph.
let guard: LaunchProof | undefined;

export function bindLaunchProof(proof: LaunchProof): () => void {
	if (guard) throw new Error("launch guard already installed");
	guard = proof;
	return () => {
		if (guard === proof) guard = undefined;
	};
}

export function currentLaunchProof(): LaunchProof | undefined {
	return guard;
}
