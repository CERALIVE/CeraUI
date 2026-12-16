import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type {
	UpdateCapabilities,
	UpdateDetails,
	UpdateSettings,
} from "@ceraui/rpc/schemas";
import { ZodError } from "zod";
import { logger } from "../../../helpers/logger.ts";
import {
	hasKernelAptStage,
	hasKernelStageRecover,
	readUpdateCapabilityFile,
} from "../update-capabilities.ts";
import { createSystemCellularConsentRead } from "../update-settings.ts";
import { reportNoticeSafely } from "./download-paused-notices.ts";
import { ensureHealthyStateForStage } from "./healthy-state-refresh.ts";
import {
	downloadKernelPackage,
	type KernelPackageRecord,
	readAuthenticatedKernelPackages,
	readBootedKernel,
	selectKernelPackage,
} from "./kernel-packages.ts";
import { judgeKernelState } from "./kernel-recovery.ts";
import {
	armKernelActivation,
	inspectKernelRecovery,
	inspectKernelStage,
	type KernelAttempt,
	type KernelStageObservation,
	launchKernelRecovery,
	launchKernelStage,
} from "./kernel-stage-job.ts";
import {
	acknowledgeKernelState,
	baseInstalledImageSchema,
	type KernelState,
	KernelUpdateError,
	kernelIdentityMatches,
	kernelPending,
	readKernelQuarantine,
	readKernelState,
	readSlotOverlay,
} from "./kernel-state.ts";
import { notifyUpdate } from "./notifications.ts";
import { decideCellularGate } from "./schedule.ts";
import { AuthorityJsonError } from "./strict-authority-json.ts";
import type { OrchestratorPhase, OrchestratorState } from "./types.ts";

export const KERNEL_ACTIVATION_ESCALATION_MS = 7 * 24 * 60 * 60_000;
export const KERNEL_RECOVERY_RETRY_MS = 15 * 60_000;
export const defaultKernelEffects = {
	readState: readKernelState,
	readOverlay: readSlotOverlay,
	readBooted: readBootedKernel,
	discover: async (caps: UpdateCapabilities) => {
		if (!hasKernelAptStage(caps)) return null;
		return selectKernelPackage(
			caps,
			await readAuthenticatedKernelPackages(),
			await readBootedKernel(),
			await readKernelQuarantine(),
		);
	},
	download: async (
		record: KernelPackageRecord,
		signal: AbortSignal,
		authorize: () => Promise<() => void>,
	) => {
		const caps = await readUpdateCapabilityFile();
		if (!caps?.features.includes("kernel-apt-stage"))
			throw new KernelUpdateError("kernel_download_failed");
		const directory = await mkdtemp(join(tmpdir(), "ceraui-kernel-"));
		try {
			return await downloadKernelPackage(record, caps.apt_uid, directory, {
				signal,
				authorize,
			});
		} catch (error) {
			await rm(directory, { recursive: true, force: true });
			throw error;
		}
	},
	ensureHealthyState: ensureHealthyStateForStage,
	launch: launchKernelStage,
	inspect: inspectKernelStage,
	recover: launchKernelRecovery,
	inspectRecovery: inspectKernelRecovery,
	arm: armKernelActivation,
	acknowledge: acknowledgeKernelState,
	removeDownload: async (attempt: KernelAttempt) => {
		if (!attempt.deb) return;
		const directory = dirname(attempt.deb);
		if (
			resolve(attempt.deb) !== attempt.deb ||
			dirname(directory) !== tmpdir() ||
			!/^ceraui-kernel-[A-Za-z0-9]+$/.test(basename(directory))
		)
			throw new KernelUpdateError("kernel_download_ownership_unknown");
		await rm(directory, { recursive: true, force: true });
	},
	notify: notifyUpdate,
};
export type KernelEffects = typeof defaultKernelEffects;
export type KernelRuntimePort = {
	readonly effects: () => KernelEffects;
	readonly state: () => OrchestratorState;
	readonly set: (patch: Partial<OrchestratorState>) => void;
	readonly onAdmissionChange?: () => void;
	readonly now: () => number;
	readonly capabilities: () => Promise<UpdateCapabilities>;
	readonly settings: () => Promise<UpdateSettings>;
	readonly idle: (schedule: UpdateSettings["schedule"]) => Promise<boolean>;
	readonly metered: () => Promise<boolean>;
	readonly busy: () => boolean;
	readonly bootedSlot: () => Promise<string>;
	readonly activate: (
		now: boolean,
		action: () => Promise<void>,
	) => Promise<boolean>;
};
const openPhases: readonly OrchestratorPhase[] = [
	"kernel-downloading",
	"kernel-staging",
	"kernel-staged",
	"kernel-verifying",
];

export function terminalKernelPhase(phase: OrchestratorPhase): boolean {
	return (
		phase === "kernel-succeeded" ||
		phase === "kernel-rolled-back" ||
		phase === "kernel-failed"
	);
}

function matchesAttempt(
	record: KernelState,
	attempt: KernelAttempt | undefined,
): boolean {
	return !attempt || record.attempt === attempt.id;
}

export function createKernelRuntime(port: KernelRuntimePort) {
	let candidate: KernelPackageRecord | null = null;
	let flight: AbortController | null = null;
	let record: Awaited<ReturnType<KernelEffects["readState"]>> = null;
	let conflictingJournal = false;
	let forced: string | null = null;
	let reconciling: Promise<boolean> | null = null;
	let cleanedRefusal: string | undefined;
	let failure: { readonly attemptId: string; readonly reason: string } | null =
		null;
	let recovery: { readonly attemptId: string; readonly at: number } | null =
		null;
	const busyWith = (journal: KernelState | null) =>
		flight !== null ||
		conflictingJournal ||
		kernelPending(journal) ||
		openPhases.includes(port.state().phase);
	// Reconciliation ignores other attempts; disruptive operations still
	// respect every pending journal, regardless of ownership.
	const holdsManualCheck = () =>
		busyWith(
			record && matchesAttempt(record, port.state().kernelAttempt)
				? record
				: null,
		);
	const publish = (
		phase: OrchestratorPhase,
		failureReason: string | null = null,
	) => {
		const attempt = port.state().kernelAttempt;
		if (phase === "kernel-failed" && failureReason !== null && attempt)
			failure = { attemptId: attempt.id, reason: failureReason };
		if (
			port.state().phase !== phase ||
			port.state().failureReason !== failureReason
		)
			port.set({
				phase,
				failureReason,
				progress: null,
				enteredAt: port.now(),
			});
	};
	async function check(): Promise<void> {
		const before = port.state();
		const caps = await port.capabilities();
		const found = hasKernelAptStage(caps)
			? await port.effects().discover(caps)
			: null;
		if (port.state() === before) candidate = found;
	}
	async function install(manual: boolean): Promise<boolean> {
		if (
			flight ||
			reconciling ||
			conflictingJournal ||
			port.busy() ||
			!["idle", "available", "os-available"].includes(port.state().phase)
		)
			return false;
		if (!manual && !candidate) return false;
		const caps = await port.capabilities();
		if (!hasKernelAptStage(caps)) return false;
		const readConsent = createSystemCellularConsentRead(port.settings);
		const settings = await port.settings();
		if (
			!manual &&
			(!settings.systemAuto || !(await port.idle(settings.schedule)))
		)
			return false;
		// Re-read authenticated records and quarantine; an old offer is not install authority.
		const fresh = await port.effects().discover(caps);
		if (!fresh || kernelPending(await port.effects().readState())) return false;
		const gate = decideCellularGate({
			onlyMeteredCandidateExists: await port.metered(),
			kind: "os",
			stage: "install",
			allowPackagesOverCellular: settings.allowPackagesOverCellular,
			allowSystemOverCellular: settings.allowSystemOverCellular,
			cellularOverrideId: port.state().cellularOverrideId,
			candidateId: fresh.version,
		});
		if (!gate.allowed) {
			if (gate.needsOverride)
				port.effects().notify({
					kind: "cellular-approval",
					id: fresh.version,
					size: String(fresh.size),
				});
			return false;
		}
		if (
			flight ||
			reconciling ||
			conflictingJournal ||
			port.busy() ||
			!["idle", "available", "os-available"].includes(port.state().phase)
		)
			return false;
		candidate = fresh;
		const previous = port.state();
		const approvedOnce = previous.cellularOverrideId === fresh.version;
		const controller = new AbortController();
		flight = controller;
		const authorizeDownload = async () => {
			const onlyMetered = await port.metered();
			const consent = await readConsent();
			return () => {
				if (onlyMetered && !approvedOnce && !consent())
					throw new KernelUpdateError("os_cellular_approval_required");
			};
		};
		let attempt: KernelAttempt = {
			id: randomUUID(),
			package: fresh.package,
			version: fresh.version,
			deb_sha256: fresh.deb_sha256,
			deb: null,
		};
		try {
			port.set({
				kernelAttempt: attempt,
				phase: "kernel-downloading",
				enteredAt: port.now(),
				failureReason: null,
				progress: null,
				cellularOverrideId: null,
			});
			await port.effects().ensureHealthyState();
			(await authorizeDownload())();
			if (
				controller.signal.aborted ||
				flight !== controller ||
				port.state().phase !== "kernel-downloading"
			)
				return false;
			const deb = await port
				.effects()
				.download(fresh, controller.signal, authorizeDownload);
			attempt = { ...attempt, deb };
			if (
				controller.signal.aborted ||
				flight !== controller ||
				port.state().phase !== "kernel-downloading"
			) {
				await port.effects().removeDownload(attempt);
				return false;
			}
			// Persist exact argv identity before PID 1 can create the writer.
			port.set({
				kernelAttempt: attempt,
				phase: "kernel-staging",
				enteredAt: port.now(),
			});
			await port.effects().launch(attempt);
			candidate = null;
			return true;
		} catch (error) {
			if (!controller.signal.aborted && flight === controller) {
				if (
					error instanceof KernelUpdateError &&
					error.reason === "os_cellular_approval_required"
				) {
					port.set({ kernelAttempt: previous.kernelAttempt });
					publish(previous.phase);
					port.effects().notify({
						kind: "cellular-approval",
						id: fresh.version,
						size: String(fresh.size),
					});
					return false;
				}
				candidate = null;
				if (attempt.deb && port.state().phase === "kernel-staging") {
					// A lost submission reply cannot prove that PID 1 did not start the writer.
					publish("kernel-staging", "kernel_stage_ownership_unknown");
					return false;
				}
				const reason =
					error instanceof KernelUpdateError
						? error.reason
						: "kernel_download_failed";
				publish("kernel-failed", reason);
				port.effects().notify({ kind: "refused", id: attempt.id, reason });
			}
			return false;
		} finally {
			if (flight === controller) {
				flight = null;
				if (!holdsManualCheck()) port.onAdmissionChange?.();
			}
		}
	}
	/** Settlement is read from the next record, never from this submission or its exit. */
	async function recover(
		attempt: KernelAttempt,
		unit: KernelStageObservation,
		reason: string,
	): Promise<boolean> {
		const last = recovery?.attemptId === attempt.id ? recovery.at : null;
		if (
			// Even a failed unit owns this name until systemd collects it.
			unit.kind !== "absent" ||
			port.busy() ||
			(last !== null && port.now() - last < KERNEL_RECOVERY_RETRY_MS)
		) {
			publish("kernel-failed", reason);
			return true;
		}
		recovery = { attemptId: attempt.id, at: port.now() };
		publish("kernel-staging");
		try {
			await port.effects().recover(attempt);
		} catch {
			// A lost submission reply cannot prove that PID 1 did not start the recoverer.
			publish("kernel-staging", "kernel_stage_ownership_unknown");
		}
		return true;
	}
	async function reconcile(): Promise<boolean> {
		if (flight) return true;
		const effects = port.effects();
		const { phase, kernelAttempt: attempt } = port.state();
		const ownsAttempt = () => {
			const current = port.state();
			return current.phase === phase && current.kernelAttempt === attempt;
		};
		const observation = attempt?.deb
			? await effects.inspect(attempt).catch(async (error: unknown) => {
					// A unit that cannot be inspected must still hold the lane.
					record = await effects.readState();
					throw error;
				})
			: { kind: "absent" as const };
		if (!ownsAttempt()) return true;
		// A terminal observation can arrive after the writer commits its record.
		const persisted = await effects.readState();
		if (!ownsAttempt()) return true;
		record = persisted;
		if (observation.kind === "running") {
			conflictingJournal = false;
			publish("kernel-staging");
			return true;
		}
		if (!record || !matchesAttempt(record, attempt)) {
			conflictingJournal = false;
			if (
				attempt?.deb &&
				observation.kind === "terminal" &&
				cleanedRefusal !== attempt.id &&
				(phase === "kernel-staging" || phase === "kernel-failed")
			) {
				// The writer has settled; do not reopen admission if removal fails.
				await effects.removeDownload(attempt);
				if (!ownsAttempt()) return true;
				cleanedRefusal = attempt.id;
			}
			if (openPhases.includes(phase))
				publish(
					"kernel-failed",
					observation.kind === "terminal"
						? "kernel_staging_failed"
						: "kernel_interrupted",
				);
			else if (phase.startsWith("kernel-"))
				// Keep only an old-schema diagnostic after releasing workflow admission.
				publish(
					"idle",
					phase === "kernel-failed" ? "kernel_interrupted" : null,
				);
			return openPhases.includes(port.state().phase);
		}
		const identityMismatch =
			attempt !== undefined && !kernelIdentityMatches(record, attempt);
		const holdConflict =
			identityMismatch && hasKernelStageRecover(await port.capabilities());
		if (!ownsAttempt()) return true;
		conflictingJournal = holdConflict;
		if (conflictingJournal) {
			// A same-UUID contradiction is neither a missing record nor a settled attempt.
			if (phase.startsWith("kernel-") || !port.busy())
				publish("kernel-failed", "kernel_identity_mismatch");
			return true;
		}
		if (record.acknowledged && !kernelPending(record)) {
			if (phase.startsWith("kernel-")) publish("idle");
			return false;
		}
		if (!phase.startsWith("kernel-") && port.busy())
			return kernelPending(record);
		const recoveryOwner =
			!identityMismatch &&
			attempt?.deb &&
			(record.state === "staging" || record.state === "staged") &&
			hasKernelStageRecover(await port.capabilities())
				? attempt
				: null;
		if (!ownsAttempt()) return true;
		const checkStagedOverlay =
			recoveryOwner !== null && record.state === "staged";
		const overlay = await effects
			.readOverlay(record.target_slot)
			.catch((error: unknown) => {
				// Parsed damage cannot authorize activation. The producer rechecks it under the lock.
				if (
					checkStagedOverlay &&
					(error instanceof AuthorityJsonError || error instanceof ZodError)
				)
					return null;
				throw error;
			});
		const verdict = judgeKernelState(
			record,
			await port.bootedSlot(),
			await effects.readBooted(),
			checkStagedOverlay &&
				overlay?.status === "pending" &&
				!baseInstalledImageSchema.safeParse(overlay.base_bundle_identity)
					.success
				? null
				: overlay,
		);
		if (!ownsAttempt()) return true;
		const staleExit =
			observation.kind === "terminal" && observation.exitCode !== 0;
		if (recoveryOwner) {
			const unit = await effects
				.inspectRecovery(recoveryOwner)
				.catch((error: unknown) => {
					reportNoticeSafely(() =>
						logger.warn(
							"update-orchestrator: kernel recovery unit probe failed",
							{ error },
						),
					);
					return { kind: "unknown" as const };
				});
			if (!ownsAttempt()) return true;
			if (unit.kind === "unknown") {
				publish("kernel-staging", "kernel_stage_ownership_unknown");
				return true;
			}
			if (unit.kind === "running") {
				publish("kernel-staging");
				return true;
			}
			if (record.state === "staging")
				return recover(recoveryOwner, unit, "kernel_interrupted_reconnect");
			if (verdict.phase === "kernel-failed")
				return recover(
					recoveryOwner,
					unit,
					staleExit ? "kernel_staging_failed" : verdict.reason,
				);
			// A validated pending commit outranks the stage unit's stale exit.
		} else {
			if (record.state === "staging" && observation.kind === "absent") {
				publish("kernel-failed", "kernel_interrupted");
				return true; // Device startup recovery must invalidate the slot before reopening admission.
			}
			if (record.state === "staged" && staleExit) {
				publish("kernel-failed", "kernel_staging_failed");
				return true;
			}
		}
		const alreadyTerminal =
			phase === verdict.phase && terminalKernelPhase(phase);
		publish(verdict.phase, verdict.reason);
		if (verdict.phase === "kernel-staged") {
			effects.notify({
				kind: "kernel-staged",
				id: record.attempt,
				version: record.version,
			});
			const staged = record.timestamps.staged;
			if (staged === undefined)
				throw new KernelUpdateError("kernel_staged_timestamp_missing");
			const now =
				port.now() - Date.parse(staged) >= KERNEL_ACTIVATION_ESCALATION_MS &&
				forced !== record.attempt;
			if (record.state === "staged" || now) {
				const submitted = await port.activate(now, () => effects.arm(now));
				if (now && submitted) forced = record.attempt;
			}
		}
		if (!kernelPending(record) && verdict.phase !== "kernel-verifying") {
			if (
				verdict.phase === "kernel-succeeded" ||
				verdict.phase === "kernel-rolled-back"
			)
				effects.notify({
					kind: verdict.phase,
					id: record.attempt,
					version: record.version,
				});
			else
				effects.notify({
					kind: "refused",
					id: record.attempt,
					reason: verdict.reason ?? "kernel_staging_failed",
				});
			if (alreadyTerminal) {
				effects.acknowledge(record.attempt);
				if (attempt) await effects.removeDownload(attempt);
				if (!ownsAttempt()) return true;
				publish("idle");
				return false;
			}
		}
		return true;
	}
	return {
		check,
		install,
		reconcile: () => {
			if (reconciling) return reconciling;
			const before = port.state();
			const held = holdsManualCheck();
			reconciling = reconcile().finally(() => {
				reconciling = null;
				// The journal can change admission without changing phase or reason.
				if (before === port.state() && held !== holdsManualCheck())
					port.onAdmissionChange?.();
			});
			return reconciling;
		},
		cancelDownload: () => {
			if (port.state().phase !== "kernel-downloading") return;
			flight?.abort();
			publish("idle");
		},
		busy: () => busyWith(record),
		holdsManualCheck,
		summary: async (): Promise<NonNullable<UpdateDetails["kernel"]>> => {
			const booted = await port.effects().readBooted();
			const state = port.state();
			const attempt = state.kernelAttempt;
			const persistedFailure =
				state.phase === "kernel-failed" ||
				(state.phase === "idle" && state.failureReason === "kernel_interrupted")
					? "kernel_interrupted"
					: null;
			const reason =
				failure && failure.attemptId === attempt?.id
					? failure.reason
					: persistedFailure;
			const outcome =
				record && matchesAttempt(record, attempt)
					? {
							state: record.state,
							version: record.version,
							reason: record.reason,
							...(record.state === "rolled_back"
								? { rollbackAttemptId: record.attempt }
								: {}),
						}
					: {
							state: attempt && reason !== null ? "failed" : null,
							version: attempt?.version ?? null,
							reason: attempt ? reason : null,
						};
			return {
				booted,
				candidate: candidate
					? {
							package: candidate.package,
							version: candidate.version,
							sizeBytes: candidate.size,
						}
					: null,
				...outcome,
			};
		},
		reset: () => {
			flight?.abort();
			flight = null;
			candidate = null;
			record = null;
			conflictingJournal = false;
			forced = null;
			cleanedRefusal = undefined;
			failure = null;
			recovery = null;
		},
	};
}
