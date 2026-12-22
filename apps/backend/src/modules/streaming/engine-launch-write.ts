import {
	type CerastreamClient,
	CerastreamConnectionError,
	type FencePrepareParams,
	type PrepareWriteGate,
} from "@ceraui/cerastream";
import { releaseReservation } from "./cerastream-start-attempt.ts";
import {
	assertEngineDispatch,
	currentSenderLaunch,
} from "./stream-launch-ownership.ts";
import type { EngineWrite } from "./stream-launch-record.ts";

/** Captured by the transaction, including after the public caller leaves.
 * Never look up a new launch from a late reply or an independent Stop. */
export class EngineLaunchWrite {
	private readonly sender = currentSenderLaunch();
	private engine: EngineWrite | undefined;
	private retired = false;

	constructor(
		private readonly instance: string | undefined,
		private readonly fence: FencePrepareParams | undefined,
		private readonly current: () => boolean,
	) {}

	private submit(engine: EngineWrite): void {
		assertEngineDispatch();
		if (this.retired || !this.current())
			throw new CerastreamConnectionError("Launch ownership lost");
		this.sender?.beforeWrite(engine);
		this.engine = engine;
	}

	readonly prepare: PrepareWriteGate = (key) => {
		if (
			key?.instance_id !== this.fence?.instance_id ||
			key?.prepare_handle !== this.fence?.prepare_handle
		)
			throw new CerastreamConnectionError("Prepare offer changed");
		this.submit({
			mode: key ? "fenced" : "scoped",
			instance: this.instance ?? null,
			handle: key?.prepare_handle ?? null,
			stage: "prepare",
			attempt: null,
		});
	};

	prepared(attempt: string): void {
		const engine = this.engine;
		if (this.retired)
			throw new CerastreamConnectionError("Preparation retired");
		if (!engine || engine.mode === "legacy")
			throw new CerastreamConnectionError("Missing Prepare intent");
		this.engine = { ...engine, stage: "prepared", attempt };
		this.sender?.beforeWrite(this.engine);
	}

	start(attempt: string | undefined): void {
		if (attempt === undefined) {
			this.submit({
				mode: "legacy",
				instance: this.instance ?? null,
				stage: "start",
			});
			return;
		}
		const engine = this.engine;
		if (engine?.stage !== "prepared" || engine.attempt !== attempt)
			throw new CerastreamConnectionError("Missing prepared attempt");
		this.submit({ ...engine, stage: "start" });
	}

	reply(stage: "answered" | "refused"): void {
		if (this.engine?.stage !== "start") return;
		this.engine = { ...this.engine, stage };
		this.sender?.startReply(stage);
	}

	readonly released = (): void => this.sender?.released();

	async rollback(
		connect: () => Promise<CerastreamClient>,
		cancel: boolean,
	): Promise<void> {
		this.retired = true;
		const engine = this.engine;
		if (!engine || engine.mode === "legacy") return;
		if (!cancel && engine.mode === "scoped") return;
		if (engine.mode === "scoped" && engine.attempt === null) return;
		if (cancel && engine.mode === "fenced" && engine.attempt !== null) {
			// A failed exact Cancel still leaves a separate reservation proof
			// available. Keep the media failure visible to transaction cleanup.
			let cancelled = false;
			try {
				cancelled = await releaseReservation(connect, engine, true);
			} finally {
				if (cancelled || (await releaseReservation(connect, engine, false)))
					this.released();
			}
			return;
		}
		if (await releaseReservation(connect, engine, cancel)) this.released();
	}
}
