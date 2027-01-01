import { runTestCommand } from "./run-test-command.ts";

type Mapping = { readonly uid: number; readonly outer: number };

export function selectAllocation(
	account: { readonly name: string; readonly uid: number },
	result: { readonly code: number; readonly stdout: string },
): number {
	if (result.code !== 0) throw new Error("getsubids failed for the runner");
	let selected: number | undefined;
	for (const [index, line] of result.stdout.trim().split("\n").entries()) {
		const row = /^(\d+):\s+(\S+)\s+([1-9]\d*)\s+([1-9]\d*)$/.exec(line);
		const start = Number(row?.[3]);
		const count = Number(row?.[4]);
		if (
			row?.[1] !== String(index) ||
			row[2] !== account.name ||
			start + count > 0xffff_ffff ||
			(account.uid >= start && account.uid < start + count)
		)
			throw new Error("Invalid or missing runner UID delegation");
		if (count >= 65536) selected ??= start;
	}
	if (selected === undefined)
		throw new Error("No complete 65536-ID runner allocation");
	return selected;
}

export function checkUidMap(text: string, mapping: Mapping): void {
	const rows = text
		.trim()
		.split("\n")
		.map((line) => line.trim().split(/\s+/).join(" "));
	if (
		rows.length !== 2 ||
		rows[0] !== `0 ${mapping.uid} 1` ||
		rows[1] !== `1 ${mapping.outer} 65536`
	)
		throw new Error("APT namespace UID map differs from the delegation");
}

export function checkAptReceipt(stdout: string, expected: string): void {
	const lines = stdout
		.split(/\r?\n/)
		.filter((line) => line.startsWith("KERNEL_RECEIPT "));
	if (lines.length !== 1 || lines[0] !== expected)
		throw new Error("Missing, duplicate or stale APT kernel receipt");
}

export function namespaceArgs(outer: number): string[] {
	return ["unshare", "--map-root-user", `--map-users=1:${outer}:65536`, "-n"];
}

export async function probeAptMapping(): Promise<Mapping> {
	const uid = process.getuid?.();
	if (!uid || process.geteuid?.() !== uid)
		throw new Error("APT kernel cases require an unprivileged runner");
	const identity = await runTestCommand(["id", "-un"]);
	const name = identity.stdout.trim();
	if (identity.code !== 0 || !/^[a-zA-Z_][\w.-]*$/.test(name))
		throw new Error("Cannot identify the runner");
	const outer = selectAllocation(
		{ name, uid },
		await runTestCommand(["getsubids", name]),
	);
	const probe = await runTestCommand([
		...namespaceArgs(outer),
		"cat",
		"/proc/self/uid_map",
	]);
	const decision = aptKernelTestAvailability(probe);
	if (!decision.available)
		throw new Error(
			`APT kernel probe failed: ${JSON.stringify(probe.stderr.trim())}`,
		);
	checkUidMap(probe.stdout, { uid, outer });
	return { uid, outer };
}

export function aptKernelTestAvailability(probe: {
	readonly code: number;
	readonly stderr: string;
}): { readonly available: boolean; readonly suffix: string } {
	const available = probe.code === 0;
	return {
		available,
		suffix: available
			? ""
			: ` (SKIP: user/network namespace with id maps unavailable: ${probe.stderr.trim()})`,
	};
}
