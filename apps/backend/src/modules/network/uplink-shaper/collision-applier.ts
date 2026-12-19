import { existsSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { z } from "zod";
import { ID_RE } from "../../../helpers/run.ts";
import {
	readStoredStateJson,
	STORED_STATE_LIMITS,
} from "../../system/update-orchestrator/stored-state-file.ts";
import {
	captureInterface,
	effectFailure,
	InterfaceReplacedError,
	interfaceEffect,
} from "../interface-effect.ts";
import { applyTrafficControl } from "../uplink-sharing.ts";
import { CollisionClassifier } from "./collision-classifier.ts";
import {
	COLLISION_ROOT,
	SHAPER_CONFIG,
	type ShaperAlgorithm,
	type ShaperApplyRequest,
	ShaperUnavailableError,
} from "./contracts.ts";
import { buildShaperPlan } from "./plan.ts";
import { readRootQdisc } from "./tc-runtime.ts";

const receiptSchema = z.object({
	stream: z.string().min(1).nullable(),
	ifnames: z.array(z.string().regex(ID_RE)),
});
type Receipt = z.infer<typeof receiptSchema>;
const path = () =>
	process.env.CERALIVE_SHAPER_COLLISION_STATE ??
	"/run/ceralive/uplink-shaper-collision.json";
const defaults = new Set(["mq", "fq_codel", "noqueue", "pfifo_fast"]);

/** Collision-only effects. Ordinary tc does not consume these receipts or this handle. */
export class CollisionApplier {
	readonly #classifier = new CollisionClassifier();
	#receipt: Receipt | undefined;
	#algorithm: ShaperAlgorithm = "cake";
	#tableCleanup: Promise<void> | undefined;

	hasReceipt(): boolean {
		return this.#receipt !== undefined || existsSync(path());
	}

	tableOnly(): boolean {
		return this.#receipt?.stream === null && this.#receipt.ifnames.length === 0;
	}

	removeTable(): Promise<void> {
		this.#tableCleanup ??= this.#classifier
			.apply()
			.then(async () => {
				if (this.tableOnly()) {
					await rm(path(), { force: true });
					this.#receipt = undefined;
				}
			})
			.finally(() => {
				this.#tableCleanup = undefined;
			});
		return this.#tableCleanup;
	}

	async receipt(): Promise<Receipt | undefined> {
		if (this.#receipt !== undefined || !existsSync(path()))
			return this.#receipt;
		const stored = await readStoredStateJson(
			path(),
			STORED_STATE_LIMITS.intent,
		);
		if (stored !== undefined) this.#receipt = receiptSchema.parse(stored);
		return this.#receipt;
	}

	#save(receipt: Receipt): void {
		const dest = path();
		const temp = `${dest}.${process.pid}.tmp`;
		writeFileSync(temp, JSON.stringify(receipt), { mode: 0o600 });
		renameSync(temp, dest);
		this.#receipt = receipt;
	}

	async apply(request: ShaperApplyRequest): Promise<ShaperAlgorithm> {
		const collision = request.collision;
		if (!collision) throw new Error("Missing collision topology");
		await this.#tableCleanup;
		const prior = await this.receipt();
		const current = () =>
			collision.current() && request.currentStream?.() !== false;
		const ifnames = request.uplinks.map(({ ifname }) => ifname);
		try {
			const roots = await Promise.all(
				ifnames.map(async (ifname) => {
					const root = await readRootQdisc(ifname);
					if (
						root.handle !== COLLISION_ROOT &&
						root.handle !== SHAPER_CONFIG.rootHandle &&
						!(root.handle === "0:" && defaults.has(root.kind))
					)
						throw new ShaperUnavailableError(
							"foreign_qdisc",
							`${ifname} owns custom root ${root.kind} ${root.handle}`,
						);
					return [ifname, root] as const;
				}),
			);
			interfaceEffect(current, () => undefined);
			if (ifnames.length === 0) {
				await this.retire();
				return this.#algorithm;
			}
			// Record every possible effect before either subsystem can mutate.
			this.#save({
				stream: null,
				ifnames: [...new Set([...(prior?.ifnames ?? []), ...ifnames])],
			});
			await this.#classifier.apply(
				request.mode === "streaming" ? { ...collision, current } : undefined,
			);
			for (const omitted of prior?.ifnames ?? [])
				if (!ifnames.includes(omitted)) await removeRoot(omitted);
			const kind = request.mode === "idle" ? "fq_codel" : "prio";
			for (const [ifname, root] of roots)
				if (root.handle === COLLISION_ROOT && root.kind !== kind)
					await interfaceEffect(current, () => removeRoot(ifname));
			const apply = async (cakeAvailable: boolean) => {
				for (const { argv } of buildShaperPlan({
					...request,
					rootHandle: COLLISION_ROOT,
					cakeAvailable,
				}))
					await interfaceEffect(current, () => applyTrafficControl(argv));
			};
			if (request.mode === "idle") await apply(false);
			else {
				try {
					await apply(true);
					this.#algorithm = "cake";
				} catch (error) {
					if (error instanceof InterfaceReplacedError) throw error;
					await apply(false);
					this.#algorithm = "htb-fq_codel";
				}
			}
			interfaceEffect(current, () => undefined);
			this.#save({ stream: request.streamKey ?? null, ifnames });
			return this.#algorithm;
		} catch (error) {
			try {
				await this.retire();
			} catch (cleanupError) {
				throw effectFailure(
					[error, cleanupError],
					"Collision shaping and its cleanup failed",
				);
			}
			throw error;
		}
	}

	// Run normal tc as soon as our roots are retired; nft cannot gate it.
	async retire(afterRoots?: () => Promise<void>): Promise<void> {
		const prior = await this.receipt();
		if (!prior) return;
		const errors: unknown[] = [];
		try {
			if (prior.stream !== null) this.#save({ ...prior, stream: null });
		} catch (error) {
			errors.push(error);
		}
		const roots = await Promise.allSettled(prior.ifnames.map(removeRoot));
		for (const outcome of roots)
			if (outcome.status === "rejected") errors.push(outcome.reason);
		if (errors.length === 0 && !this.tableOnly()) {
			try {
				this.#save({ stream: null, ifnames: [] });
			} catch (error) {
				errors.push(error);
			}
		}
		const classifier = this.removeTable().catch((error: unknown) => {
			errors.push(error);
		});
		// Do not let a failed collision cleanup suppress the ordinary path.
		const normal = afterRoots?.();
		const [ordinary] = await Promise.allSettled([normal, classifier]);
		if (ordinary.status === "rejected") throw ordinary.reason;
		if (errors.length)
			throw effectFailure(errors, "Collision shaping cleanup failed");
	}
}

async function removeRoot(ifname: string): Promise<void> {
	const current = captureInterface(ifname);
	try {
		if ((await readRootQdisc(ifname)).handle !== COLLISION_ROOT) return;
		await interfaceEffect(current, () =>
			// Name alone is not ownership; the kernel checks the reserved handle too.
			applyTrafficControl([
				"qdisc",
				"del",
				"dev",
				ifname,
				"root",
				"handle",
				COLLISION_ROOT,
			]),
		);
	} catch (error) {
		const receipt =
			error instanceof ShaperUnavailableError ? error.cause : error;
		if (
			!(
				receipt instanceof Error &&
				"code" in receipt &&
				receipt.code === 1 &&
				"stdout" in receipt &&
				receipt.stdout === "" &&
				"stderr" in receipt &&
				typeof receipt.stderr === "string" &&
				receipt.stderr.trim() === `Cannot find device "${ifname}"`
			)
		)
			throw error;
	}
}
