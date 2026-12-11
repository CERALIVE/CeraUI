import {
	type InterfaceCheck,
	InterfaceReplacedError,
	interfaceEffect,
} from "../interface-effect.ts";
import {
	SHAPER_CONFIG,
	type ShaperAlgorithm,
	type ShaperApplyRequest,
	ShaperUnavailableError,
} from "./contracts.ts";
import { buildShaperPlan, type TcCommand } from "./plan.ts";

export interface RootQdisc {
	readonly kind: string;
	readonly handle: string;
}

export interface UplinkShaperApplierDeps {
	readonly readRoot: (ifname: string) => Promise<RootQdisc>;
	readonly runTc: (argv: readonly string[]) => Promise<void>;
	readonly readBacklog: (ifname: string) => Promise<number>;
	readonly readRecordedRoots?: () => Promise<Record<string, RootQdisc>>;
	readonly writeRecordedRoots?: (
		roots: Record<string, RootQdisc>,
	) => Promise<void>;
}

const RECOGNIZED_DEFAULTS = new Set([
	"mq",
	"fq_codel",
	"noqueue",
	"pfifo_fast",
]);

export class UplinkShaperApplier {
	readonly #deps: UplinkShaperApplierDeps;
	readonly #recorded = new Map<string, RootQdisc>();
	#algorithm: ShaperAlgorithm = "cake";
	#ownershipLoaded = false;

	constructor(deps: UplinkShaperApplierDeps) {
		this.#deps = deps;
	}

	async apply(request: ShaperApplyRequest): Promise<ShaperAlgorithm> {
		await this.#loadRecordedRoots();
		const ifnames = request.uplinks.map((uplink) => uplink.ifname);
		const current = request.collision?.current;
		await this.#inventory(ifnames, current);
		await this.#restoreOmitted(ifnames, current);
		if (request.mode === "idle") {
			await this.#runPlan(
				buildShaperPlan({ ...request, cakeAvailable: false }),
				current,
			);
			return this.#algorithm;
		}
		try {
			await this.#runPlan(
				buildShaperPlan({ ...request, cakeAvailable: true }),
				current,
			);
			this.#algorithm = "cake";
			return this.#algorithm;
		} catch (cakeError) {
			if (cakeError instanceof InterfaceReplacedError) throw cakeError;
			try {
				await this.#runPlan(
					buildShaperPlan({ ...request, cakeAvailable: false }),
					current,
				);
				this.#algorithm = "htb-fq_codel";
				return this.#algorithm;
			} catch (fallbackError) {
				if (fallbackError instanceof InterfaceReplacedError)
					throw fallbackError;
				throw new ShaperUnavailableError(
					"tc_apply_failed",
					`CAKE probe failed: ${messageOf(cakeError)}; HTB fallback failed: ${messageOf(fallbackError)}`,
				);
			}
		}
	}

	async clientBacklog(ifname: string): Promise<number> {
		return await this.#deps.readBacklog(ifname);
	}

	recordedRoots(): Record<string, RootQdisc> {
		return Object.fromEntries(
			[...this.#recorded.entries()].sort(([left], [right]) =>
				left.localeCompare(right),
			),
		);
	}

	async teardown(): Promise<void> {
		await this.#loadRecordedRoots();
		for (const [ifname, root] of [...this.#recorded.entries()].sort(
			([left], [right]) => left.localeCompare(right),
		)) {
			await this.#restoreRoot(ifname, root);
		}
		this.#recorded.clear();
		await this.#persistRecordedRoots();
	}

	async #inventory(
		ifnames: readonly string[],
		current?: InterfaceCheck,
	): Promise<void> {
		const unseen = [...new Set(ifnames)].filter(
			(ifname) => !this.#recorded.has(ifname),
		);
		let roots: readonly (readonly [string, RootQdisc])[];
		try {
			roots = await Promise.all(
				unseen.map(
					async (ifname) =>
						[ifname, await this.#deps.readRoot(ifname)] as const,
				),
			);
		} catch (error) {
			throw new ShaperUnavailableError(
				"qdisc_inventory_failed",
				messageOf(error),
			);
		}
		for (const [ifname, root] of roots) {
			if (root.handle === SHAPER_CONFIG.rootHandle) continue;
			if (!RECOGNIZED_DEFAULTS.has(root.kind)) {
				throw new ShaperUnavailableError(
					"foreign_qdisc",
					`${ifname} owns custom root ${root.kind} ${root.handle}`,
				);
			}
		}
		interfaceEffect(current, () => undefined);
		for (const [ifname, root] of roots) {
			if (root.handle !== SHAPER_CONFIG.rootHandle)
				this.#recorded.set(ifname, root);
		}
		if (roots.length > 0) await this.#persistRecordedRoots();
	}

	async #restoreOmitted(
		retainedIfnames: readonly string[],
		current?: InterfaceCheck,
	): Promise<void> {
		const retained = new Set(retainedIfnames);
		for (const [ifname, root] of [...this.#recorded.entries()]) {
			if (retained.has(ifname)) continue;
			await this.#restoreRoot(ifname, root, current);
			this.#recorded.delete(ifname);
		}
		await this.#persistRecordedRoots();
	}

	async #restoreRoot(
		ifname: string,
		root: RootQdisc,
		current?: InterfaceCheck,
	): Promise<void> {
		try {
			await interfaceEffect(current, () =>
				this.#deps.runTc(restoreRootArgv(ifname, root)),
			);
		} catch (error) {
			// Linux already removed the qdisc when it removed this netdev.
			if (
				!(
					error instanceof Error &&
					"code" in error &&
					error.code === 1 &&
					"stdout" in error &&
					error.stdout === "" &&
					"stderr" in error &&
					typeof error.stderr === "string" &&
					error.stderr.trim() === `Cannot find device "${ifname}"`
				)
			)
				throw error;
		}
	}

	async #loadRecordedRoots(): Promise<void> {
		if (this.#ownershipLoaded) return;
		const stored = await this.#deps.readRecordedRoots?.();
		this.#ownershipLoaded = true;
		if (stored === undefined) return;
		for (const [ifname, root] of Object.entries(stored))
			this.#recorded.set(ifname, root);
	}

	async #persistRecordedRoots(): Promise<void> {
		await this.#deps.writeRecordedRoots?.(this.recordedRoots());
	}

	async #runPlan(
		plan: readonly TcCommand[],
		current?: InterfaceCheck,
	): Promise<void> {
		for (const { argv } of plan) {
			try {
				await interfaceEffect(current, () => this.#deps.runTc(argv));
			} catch (error) {
				const ifname = argv[3];
				if (
					error instanceof InterfaceReplacedError ||
					!ifname ||
					argv[0] !== "qdisc" ||
					argv[1] !== "replace" ||
					argv[4] !== "root" ||
					argv[6] !== SHAPER_CONFIG.rootHandle
				)
					throw error;
				// The kernel cannot replace a root with a different kind at the same handle.
				const root = await this.#deps.readRoot(ifname);
				if (
					root.handle !== SHAPER_CONFIG.rootHandle ||
					!(
						(root.kind === "prio" && argv[7] === "fq_codel") ||
						(root.kind === "fq_codel" && argv[7] === "prio")
					)
				)
					throw error;
				await interfaceEffect(current, () =>
					this.#deps.runTc([
						"qdisc",
						"del",
						"dev",
						ifname,
						"root",
						"handle",
						root.handle,
					]),
				);
				await interfaceEffect(current, () => this.#deps.runTc(argv));
			}
		}
	}
}

function restoreRootArgv(ifname: string, root: RootQdisc): readonly string[] {
	if (root.kind === "noqueue") return ["qdisc", "del", "dev", ifname, "root"];
	return ["qdisc", "replace", "dev", ifname, "root", root.kind];
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
