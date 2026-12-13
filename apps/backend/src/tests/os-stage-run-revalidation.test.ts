import { afterEach, expect, test } from "bun:test";
import { OsAgentError } from "../modules/system/update-orchestrator/os-identity.ts";
import { validateSignedOsManifest } from "../modules/system/update-orchestrator/os-manifest.ts";
import { runOsStageJob } from "../modules/system/update-orchestrator/os-stage-run.ts";
import {
	getOrchestratorState,
	getOsUpdateSummary,
	runOrchestratorTick,
} from "../modules/system/update-orchestrator/runtime.ts";
import {
	cleanupRecovery,
	recoveryHarness,
} from "./helpers/os-recovery-harness.ts";
import { harness } from "./helpers/os-stage-run-harness.ts";
import {
	manifest,
	osStageFixtureValidity,
	osStageManifestAt,
} from "./helpers/os-stage-run-inputs.ts";

afterEach(cleanupRecovery);

test("an unclassified pre-install timeout cannot manufacture transport evidence", async () => {
	const h = await harness();
	await expect(
		runOsStageJob(manifest, h.control, {
			...h.deps,
			revalidate: async () => {
				throw Object.assign(new Error("validation timeout"), {
					code: "ETIMEDOUT",
				});
			},
		}),
	).rejects.toHaveProperty("reason", "rauc_install_failed");
	expect(h.attempts()).toBe(0);
	expect(h.deps.pin.unhealthyUntil("wlan0", 4)).toBeUndefined();
});

test.each([
	["stale", -1, "serial_replayed"],
	["expired", 0, "expired"],
	["changed", 1, "manifest_changed_before_stage"],
	["quarantined", 0, "version_quarantined"],
	["same version", 0, "downgrade_or_same"],
] as const)(
	"integrated characterization: %s signed pointer revalidation invalidates C's offer before write",
	async (kind, serialOffset, refusal) => {
		// Given a freshly read trusted pointer invalidating the cached offer.
		const now = Date.now();
		const offered = osStageManifestAt(now);
		const pointer = {
			...offered,
			serial: offered.serial + serialOffset,
			...(kind === "expired" ? osStageFixtureValidity(now, "expired") : {}),
		};
		const h = await harness();
		const cause = new OsAgentError(refusal);
		const stageDeps = {
			...h.deps,
			revalidate: async () => {
				const result = await validateSignedOsManifest(
					new TextEncoder().encode(JSON.stringify(pointer)),
					new Uint8Array([1]),
					{
						board: offered.board,
						compatible: offered.compatible,
						channel: offered.channel,
						serial: offered.serial - 1,
						bootedVersion:
							refusal === "downgrade_or_same" ? offered.version : "2026.9.0",
						installedVersion: "2026.9.3",
						now,
					},
					{
						verifyCms: async () => ({
							cn: "CeraLive OTA Manifest Signer",
							eku: ["codeSigning"],
							issuer: "CN=CeraLive RAUC Intermediate CA,O=CeraLive",
						}),
						compare: async (newer, older) => newer !== older,
						isQuarantined: async () => refusal === "version_quarantined",
					},
				);
				if (!result.ok) {
					if (refusal === "manifest_changed_before_stage")
						throw new Error("changed pointer should pass strict admission");
					expect(result.reason).toBe(refusal);
					throw cause;
				}
				expect(result.manifest.serial).not.toBe(offered.serial);
				throw cause;
			},
		};
		await recoveryHarness({
			checkOsManifest: async () => ({
				available: true,
				failed: false,
				rateLimited: false,
				reason: "",
				manifest: offered,
			}),
			stageOs: async (candidate, _progress, control) => {
				if (!control) throw new Error("missing stage control");
				try {
					await runOsStageJob(candidate, control, stageDeps);
				} catch (error) {
					expect(error).toMatchObject({
						reason: "rauc_install_failed",
						mode: "operator",
						cause,
					});
					throw error;
				}
			},
		});
		// When B's real job executes strict per-pair revalidation through C's runtime.
		await runOrchestratorTick();
		// CR deliberately flips ACB's operator-pause characterization: the exact
		// pre-write marker now drops the offer AFTER B's safe guardian release.
		expect(getOrchestratorState().phase).toBe("idle");
		expect(getOrchestratorState().osStageRecovery).toBeUndefined();
		expect(getOsUpdateSummary().candidate).toBeNull();
		expect(h.attempts()).toBe(0);
		expect(h.events).toContain("release");
		expect(h.events).not.toContain("prepare-receipt");
	},
);
