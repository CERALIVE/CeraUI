import { lstatSync } from "node:fs";
import { logger } from "../../helpers/logger.ts";
import type { BoundStream } from "./authority-stop.ts";
import {
	initialOtaStreamLiveness,
	otaStreamingMarkerPath,
	setOtaStreamingMarker,
} from "./ota-streaming-marker.ts";
import { type SenderView, senderView } from "./sender-identity.ts";
import {
	type EngineWrite,
	followsWrite,
	type LaunchRecord,
	LaunchStore,
	launchUuid,
} from "./stream-launch-record.ts";

export type SenderDeparture =
	"departed" | "unproven" | "inspection_unavailable";

type StreamIdentity = Pick<BoundStream, "instance" | "id">;
type Child = {
	readonly pid: number;
	readonly exited: Promise<number>;
	readonly kill?: (signal: "SIGHUP") => void;
};
type MarkerAction = (() => boolean) | (() => void);

/** One per backend lifetime. The caller's streaming lease is shorter lived.
 * A recovery read must never replace an in-process child exit promise. */
export class LaunchProof {
	private readonly store = new LaunchStore(otaStreamingMarkerPath());
	private ready = false;
	private retryInspection: (() => boolean) | undefined;
	private observedBeforeReady = false;

	private inspectedBoot: string | undefined;
	private protected = true;
	private record: LaunchRecord | undefined;
	private local: "waiting" | "exited" | undefined;
	private ticket: symbol | undefined;
	private observationBoot: string | undefined;

	constructor(private readonly view: SenderView = senderView) {}

	retryRestore(): void {
		if (this.retryInspection) this.restore(this.retryInspection);
	}

	get sameBoot(): boolean {
		try {
			return (
				this.ready &&
				this.view.boot() === (this.record?.boot ?? this.inspectedBoot)
			);
		} catch (error) {
			logger.warn("launch boot identity unavailable", { error });
			return false;
		}
	}

	get held(): boolean {
		return this.protected;
	}

	get evidence(): Readonly<LaunchRecord> | undefined {
		return this.record && structuredClone(this.record);
	}

	restore(priorAbsent: () => boolean): void {
		if (this.ready) return;
		this.retryInspection = priorAbsent;
		try {
			this.store.prepare();
			this.record = this.store.read();
			this.inspectedBoot = launchUuid.parse(this.view.boot());
			if (!this.record && priorAbsent() !== true) {
				setOtaStreamingMarker();
				return;
			}
			this.ready = true;
			this.retryInspection = undefined;
			this.protected =
				this.observedBeforeReady ||
				this.record !== undefined ||
				initialOtaStreamLiveness() !== "idle";
			if (this.record) this.mark();
		} catch (error) {
			this.protected = true;
			setOtaStreamingMarker();
			logger.warn("stream launch evidence unavailable", { error });
		}
	}

	private markerPresent(): boolean {
		const marker = lstatSync(this.store.marker);
		return (
			marker.isFile() && marker.nlink === 1 && marker.uid === process.getuid?.()
		);
	}

	mark(write: MarkerAction = setOtaStreamingMarker): boolean {
		if (!this.ready || this.store.marker !== otaStreamingMarkerPath())
			return false;
		const held = this.protected;
		this.protected = true;
		this.store.check(this.record);
		if (write() !== true || !this.markerPresent()) return false;
		this.protected = held;
		return true;
	}

	/** A late acquisition can outlive the admission lease even before spawn. */
	requireVacancy(): void {
		this.ticket = undefined;
		this.protected = true;
	}

	begin(publicId: string, onExit?: () => void) {
		if (
			!this.ready ||
			this.protected ||
			this.record ||
			this.store.marker !== otaStreamingMarkerPath()
		)
			throw new Error("launch already held");
		this.protected = true;
		this.ticket = undefined;
		if (!this.markerPresent()) throw new Error("missing launch protection");
		const physicalId = crypto.randomUUID();
		this.record = this.store.write(undefined, {
			version: 1,
			physicalId,
			publicId,
			boot: this.view.boot(),
			namespace: this.view.namespace(),
			sender: "possible",
			state: "pending",
			engine: null,
			reservationReleased: false,
			stream: null,
			restrictSuccessor: true,
		});
		this.local = "waiting";
		const own = () => {
			if (this.record?.physicalId !== physicalId)
				throw new Error("obsolete physical launch");
			return this.record;
		};
		let observed: Child | undefined;
		return {
			physicalId,
			notCreated: () => {
				if (observed || own().sender !== "possible") return;
				this.local = "exited";
				this.replace({ ...own(), sender: "not-created" });
			},
			reload: (): boolean => {
				const record = this.record;
				if (
					!observed?.kill ||
					record?.physicalId !== physicalId ||
					record.state === "abandoned" ||
					this.local !== "waiting" ||
					typeof record.sender === "string"
				)
					return false;
				try {
					if (record.namespace !== this.view.namespace()) return false;
					const current = this.view.process(record.sender.pid);
					if (
						current?.pid !== observed.pid ||
						current.parent !== process.pid ||
						current.birth !== record.sender.birth
					)
						return false;
					observed.kill("SIGHUP");
					return true;
				} catch (error) {
					logger.warn("sender reload unconfirmed", { error });
					return false;
				}
			},
			observe: (child: Child) => {
				if (observed || own().sender !== "possible")
					throw new Error("duplicate sender");
				observed = child;
				void child.exited.then(
					() => {
						if (this.record?.physicalId !== physicalId) return;
						this.local = "exited";
						onExit?.();
					},
					(error) => logger.warn("sender exit unconfirmed", { error }),
				);
				const identity = this.view.process(child.pid);
				if (
					!identity ||
					identity.parent !== process.pid ||
					identity.pid !== child.pid
				)
					throw new Error("sender not a verified child");
				this.replace({
					...own(),
					sender: { pid: child.pid, birth: identity.birth },
				});
			},
			beforeWrite: (engine: EngineWrite) => {
				const current = own();
				if (
					current.state !== "pending" ||
					typeof current.sender === "string" ||
					this.local !== "waiting" ||
					current.reservationReleased ||
					!followsWrite(current.engine, engine) ||
					!this.markerPresent()
				)
					throw new Error("sender unavailable");
				this.replace({ ...current, engine });
			},
			startReply: (stage: "answered" | "refused") => {
				const current = own();
				const engine = current.engine;
				if (engine?.stage !== "start")
					throw new Error("unexpected Start answer");
				this.replace({
					...current,
					engine: { ...engine, stage },
					reservationReleased:
						current.reservationReleased ||
						(stage === "answered" && engine.mode !== "legacy"),
				});
			},
			released: () => this.noteReservationReleased(physicalId),
		};
	}

	private replace(next: LaunchRecord): void {
		this.ticket = undefined;
		this.record = this.store.write(this.record, next);
	}

	settle(
		physicalId: string,
		state: "committed" | "abandoned",
		target?: StreamIdentity,
	): boolean {
		const current = this.record;
		if (current?.physicalId !== physicalId || current.state !== "pending")
			return false;
		// A live session does not prove the answer reached durable storage.
		if (
			state === "committed" &&
			current.engine &&
			current.engine.stage !== "answered"
		)
			return false;
		const stream =
			state === "committed" && target
				? { instance: target.instance, id: target.id }
				: null;
		try {
			this.replace({ ...current, state, stream, restrictSuccessor: !stream });
			return true;
		} catch (error) {
			logger.warn("physical launch settlement unconfirmed", { error });
			return false;
		}
	}

	/** Bind a Stop receipt to the physical owner at admission, even after restart. */
	releaseFor(target: StreamIdentity): (() => void) | undefined {
		const record = this.record;
		const engine = record?.engine;
		if (
			!record ||
			record.reservationReleased ||
			!engine ||
			engine.mode === "legacy" ||
			engine.instance !== target.instance ||
			engine.attempt !== target.id
		)
			return;
		return () => this.noteReservationReleased(record.physicalId);
	}

	/** Called only after the engine owner has validated an exact receipt. */
	noteReservationReleased(physicalId: string): void {
		if (
			this.record?.physicalId !== physicalId ||
			this.record.reservationReleased
		)
			return;
		try {
			this.replace({ ...this.record, reservationReleased: true });
		} catch (error) {
			this.protected = true;
			logger.warn("launch reservation receipt could not be persisted", {
				error,
			});
		}
	}

	/** A missing local handle after restart says nothing about the old sender. */
	senderDeparted(): boolean {
		return this.senderDeparture() === "departed";
	}

	/** Only the process read may defer a positively matched automatic end.
	 * Store, boot and namespace failures do not establish that provenance. */
	senderDeparture(): SenderDeparture {
		if (!this.sameBoot) return "unproven";
		try {
			this.store.check(this.record);
			if (!this.record) return "departed";
			return this.record.state === "committed"
				? this.departure(this.record)
				: "unproven";
		} catch (error) {
			logger.warn("sender loss unproven", { error });
			return "unproven";
		}
	}

	private departure(record: LaunchRecord): SenderDeparture {
		if (this.local !== undefined)
			return this.local === "exited" ? "departed" : "unproven";
		if (record.sender === "not-created") return "departed";
		if (
			record.sender === "possible" ||
			record.namespace !== this.view.namespace()
		)
			return "unproven";
		let current: ReturnType<SenderView["process"]>;
		try {
			current = this.view.process(record.sender.pid);
		} catch (error) {
			logger.warn("sender inspection unavailable", { error });
			return "inspection_unavailable";
		}
		return current === undefined ||
			(current.pid === record.sender.pid &&
				/^[1-9]\d{0,19}$/.test(current.birth) &&
				current.birth !== record.sender.birth)
			? "departed"
			: "unproven";
	}

	/** Take the cut BEFORE asking the engine. Never promote a query already in flight. */
	beforeObservation(): symbol | undefined {
		this.ticket = undefined;
		if (!this.ready) {
			this.observedBeforeReady = true;
			return;
		}
		try {
			const record = this.record;
			this.store.check(record);
			if (record) {
				const boot = launchUuid.parse(this.view.boot());
				this.observationBoot = boot;
				if (this.local !== undefined || record.boot === boot) {
					if (this.departure(record) !== "departed") return;
					if (
						record.engine &&
						record.engine.mode !== "legacy" &&
						!record.reservationReleased
					)
						return;
				}
			}
			this.ticket = Symbol();
			return this.ticket;
		} catch (error) {
			this.protected = true;
			logger.warn("sender absence unproven", { error });
			return;
		}
	}

	clear(ticket: symbol | undefined, unmark: MarkerAction): boolean {
		if (!this.ready || this.store.marker !== otaStreamingMarkerPath())
			return false;
		if (this.protected && (!ticket || ticket !== this.ticket)) return false;
		this.ticket = undefined;
		this.protected = true;
		try {
			this.store.check(this.record);
			if (
				this.record ? this.view.boot() !== this.observationBoot : !this.sameBoot
			)
				return false;
			if (initialOtaStreamLiveness() !== "idle" && !this.markerPresent())
				return false;
			if (unmark() !== true || initialOtaStreamLiveness() !== "idle")
				return false;
			if (this.record) this.store.remove(this.record);
			if (this.record) this.inspectedBoot = this.observationBoot;
			this.record = undefined;
			this.local = undefined;
			this.protected = false;
			return true;
		} catch (error) {
			if (this.record && initialOtaStreamLiveness() === "idle")
				setOtaStreamingMarker();
			logger.warn("launch clearance unconfirmed", { error });
			return false;
		}
	}
}

export type SenderLaunch = ReturnType<LaunchProof["begin"]>;
