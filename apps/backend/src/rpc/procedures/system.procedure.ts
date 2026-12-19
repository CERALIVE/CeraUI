/**
 * System Procedures
 * Wraps existing system logic from modules/system/
 */

import {
	allowCellularOnceInputSchema,
	autostartAfterUpdateInputSchema,
	autostartAfterUpdateOutputSchema,
	autostartInputSchema,
	autostartOutputSchema,
	cloudProviderEndpointSchema,
	installUpdatesNowInputSchema,
	KIOSK_UNAVAILABLE_ERROR,
	kioskConfigureInputSchema,
	kioskConfigureOutputSchema,
	kioskOskInputSchema,
	kioskStatusSchema,
	kioskToggleOutputSchema,
	logInputSchema,
	logOutputSchema,
	previewTokenOutputSchema,
	remoteConfigInputSchema,
	revisionsSchema,
	sensorsStatusSchema,
	sshPersistentInputSchema,
	successResponseSchema,
	syslogInputSchema,
	updateCapabilitiesSchema,
	updateDetailsSchema,
	updateOutcomeInputSchema,
	updateOutcomeSchema,
	updateSettingsInputSchema,
	updateSettingsSchema,
} from "@ceraui/rpc/schemas";
import { os } from "@orpc/server";
import { z } from "zod";

import { logger } from "../../helpers/logger.ts";
import { isDevelopment } from "../../mocks/mock-config.ts";
import { shouldUseMocks } from "../../mocks/mock-service.ts";
import {
	getCloudProviders,
	setRemoteConfig,
} from "../../modules/remote/remote.ts";
import { setAutostartAfterUpdate } from "../../modules/streaming/streamloop/autostart.ts";
import { setAutostart } from "../../modules/streaming/streamloop.ts";
import { DisruptiveActionRefusedError } from "../../modules/system/disruptive-action-error.ts";
import {
	PowerSubmissionError,
	resetDisruptiveActionReservationForTest,
} from "../../modules/system/disruptive-action-reservation.ts";
import {
	getKioskStatus,
	isRealDevice,
	kioskConfigure,
	kioskOsk,
	kioskStart,
	kioskStop,
	resolveActiveKioskDeps,
} from "../../modules/system/kiosk.ts";
import { getLog } from "../../modules/system/logs.ts";
import { submitPowerCommand } from "../../modules/system/power-submission.ts";
import {
	getRevisions,
	refreshEngineRevision,
} from "../../modules/system/revisions.ts";
import { getSensors } from "../../modules/system/sensors.ts";
import {
	aptUpdatesEnabled,
	readSoftwareUpdateOutcome,
	startSoftwareUpdate,
	triggerManualUpdateCheck,
} from "../../modules/system/software-updates.ts";
import {
	resetSshPassword,
	setSshPersistent,
	startStopSsh,
} from "../../modules/system/ssh.ts";
import { sshDisruptiveResponse } from "../../modules/system/ssh-disruptive-response.ts";
import { reconcileAptChannel } from "../../modules/system/update-apt-channel.ts";
import { readUpdateCapabilities } from "../../modules/system/update-capabilities.ts";
import { readUpdateDetails } from "../../modules/system/update-orchestrator/details.ts";
import {
	allowCellularOnce,
	checkUpdatesNow,
	installUpdatesNow,
} from "../../modules/system/update-orchestrator/runtime.ts";
import {
	loadUpdateSettings,
	saveUpdateSettings,
} from "../../modules/system/update-settings.ts";
import { mintPreviewToken } from "../../modules/ui/preview-token.ts";
import { simulateDevReboot } from "../events.ts";
import { authMiddleware } from "../middleware/auth.middleware.ts";
import type { RPCContext } from "../types.ts";

// Base procedure with context
const baseProcedure = os.$context<RPCContext>();

// Authenticated procedure
const authedProcedure = baseProcedure.use(authMiddleware);

export const getUpdateSettingsProcedure = authedProcedure
	.output(updateSettingsSchema)
	.handler(() => loadUpdateSettings());

export const setUpdateSettingsProcedure = authedProcedure
	.input(updateSettingsInputSchema)
	.output(updateSettingsSchema)
	.handler(async ({ input }) => {
		const mode = (await readUpdateCapabilities()).mode;
		if (mode === "capable") await reconcileAptChannel(mode);
		return saveUpdateSettings(input);
	});

export const getUpdateCapabilitiesProcedure = authedProcedure
	.output(updateCapabilitiesSchema)
	.handler(() => readUpdateCapabilities());

/**
 * Get revisions procedure
 */
export const getRevisionsProcedure = authedProcedure
	.output(revisionsSchema)
	.handler(async () => {
		// The engine is a separate systemd-owned process that can be restarted or
		// upgraded mid-session, so this pull re-reads its version over a
		// short-lived probe instead of serving whatever was observed at boot.
		await refreshEngineRevision();
		return revisionsSchema.parse(getRevisions());
	});

/**
 * Get sensors procedure
 */
export const getSensorsProcedure = authedProcedure
	.output(sensorsStatusSchema)
	.handler(() => {
		return sensorsStatusSchema.parse(getSensors());
	});

/**
 * Get application (CeraLive) log procedure.
 *
 * The device log defaults to the `ceralive.service` unit journal; an explicit
 * `service` overrides it. getLog ALSO pushes a `log` event the frontend turns
 * into a file download, and we return the contents so the RPC is a real data
 * source rather than the previous empty stub.
 */
export const getLogProcedure = authedProcedure
	.input(logInputSchema)
	.output(logOutputSchema)
	.handler(async ({ input, context }) => {
		const result = await getLog(
			context.ws,
			input?.service ?? "ceralive.service",
			input?.request,
		);
		return { log: result?.contents ?? "" };
	});

/**
 * Get system log procedure — the full boot journal (no unit filter).
 */
export const getSyslogProcedure = authedProcedure
	.input(syslogInputSchema)
	.output(logOutputSchema)
	.handler(async ({ input, context }) => {
		const result = await getLog(context.ws, undefined, input?.request);
		return { log: result?.contents ?? "" };
	});

// Host-power runner DI seam (mirrors setKioskDeps): the default issues the real
// Bun.spawnSync([command]) so the production path is unchanged; tests inject a
// spy to assert the spawn without powering off the host.
type PowerCommand = "poweroff" | "reboot";
type PowerCommandRunner = (command: PowerCommand) => void;

const defaultPowerCommandRunner: PowerCommandRunner = (command) => {
	const result = Bun.spawnSync([command]);
	if (result.exitCode !== 0)
		throw new PowerSubmissionError(command, result.exitCode);
};

let powerCommandRunner: PowerCommandRunner = defaultPowerCommandRunner;

export function setPowerCommandRunner(runner: PowerCommandRunner): void {
	powerCommandRunner = runner;
}

export function resetPowerCommandRunner(): void {
	resetDisruptiveActionReservationForTest();
	powerCommandRunner = defaultPowerCommandRunner;
}

// Gate on isDevelopment() — NOT isRealDevice(), which is false for an
// unrecognised board and would make a real device silently skip poweroff.
export const poweroffProcedure = authedProcedure
	.output(successResponseSchema)
	.handler(() => {
		if (isDevelopment()) {
			logger.info("dev: skipping spawn", {
				module: "system.power",
				action: "poweroff",
				dev: true,
			});
			simulateDevReboot(); // close authed sockets → frontend reconnect banner
			return { success: true };
		}
		return submitPowerCommand("poweroff", powerCommandRunner);
	});

export const rebootProcedure = authedProcedure
	.output(successResponseSchema)
	.handler(() => {
		if (isDevelopment()) {
			logger.info("dev: skipping spawn", {
				module: "system.power",
				action: "reboot",
				dev: true,
			});
			simulateDevReboot(); // close authed sockets → frontend reconnect banner
			return { success: true };
		}
		return submitPowerCommand("reboot", powerCommandRunner);
	});

/**
 * Start update procedure
 */
// Post-acceptance limits: root AGENTS.md D8 Known gaps (c).
export const startUpdateProcedure = authedProcedure
	.output(successResponseSchema)
	.handler(() => {
		const outcome = startSoftwareUpdate();
		if (!outcome.started) {
			logger.info(`System: software update refused (${outcome.reason})`);
			return { success: false, error: outcome.reason };
		}
		logger.info("System: software update started");
		return { success: true };
	});

/** Read-only: what an install a tab watched did, once CeraUI restarted under it. */
export const updateOutcomeProcedure = authedProcedure
	.input(updateOutcomeInputSchema)
	.output(updateOutcomeSchema)
	.handler(({ input }) => readSoftwareUpdateOutcome(input.targets));

/**
 * Both actions bypass idle. `checkUpdatesNow` has no stream check;
 * `installUpdatesNow` checks for a live stream, not a starting one (root
 * AGENTS.md D8 Known gaps (f)).
 */
export const checkUpdatesNowProcedure = authedProcedure
	.output(successResponseSchema)
	.handler(async () => {
		const outcome = await checkUpdatesNow();
		if (!outcome.started) {
			logger.info(`System: manual update check refused (${outcome.reason})`);
			return { success: false, error: outcome.reason };
		}
		logger.info("System: manual update check started (orchestrator)");
		return { success: true };
	});

export const installUpdatesNowProcedure = authedProcedure
	.input(installUpdatesNowInputSchema)
	.output(successResponseSchema)
	.handler(async ({ input }) => {
		const outcome = await installUpdatesNow(input);
		if (!outcome.started) {
			logger.info(`System: manual update install refused (${outcome.reason})`);
			return { success: false, error: outcome.reason };
		}
		logger.info("System: manual update install started (orchestrator)");
		return { success: true };
	});

// Re-exported from its `@ceraui/rpc` home (Todo 41 moved it there so the
// contract and the frontend share one definition); the name stays exported here
// for existing importers.
export { allowCellularOnceInputSchema };

// All agent.json mutations enter the runtime's validated-startup barrier:
// checkUpdatesNow, installUpdatesNow and this synchronous cellular grant.
// There is no pause or confirmation RPC; confirmation runs inside manual Check.

export const allowCellularOnceProcedure = authedProcedure
	.input(allowCellularOnceInputSchema)
	.output(successResponseSchema)
	.handler(({ input }) => {
		allowCellularOnce(input.id);
		logger.info(`System: one-time cellular override granted (${input.id})`);
		return { success: true };
	});

/**
 * The Updates dialog's pull — see
 * `update-orchestrator/details.ts` for the per-block honest-absence rules.
 */
export const getUpdateDetailsProcedure = authedProcedure
	.output(updateDetailsSchema)
	.handler(() => readUpdateDetails());

/**
 * Manual "check for updates now". Runs the same discovery the periodic loop
 * uses; success:false when skipped (streaming/updating/apt busy).
 */
export const checkForUpdatesProcedure = authedProcedure
	.output(successResponseSchema)
	.handler(() => {
		const started = triggerManualUpdateCheck();
		if (started) {
			logger.info("System: manual software update check started");
			return { success: true };
		}
		if (!aptUpdatesEnabled()) {
			logger.info("System: software update check refused (updates_disabled)");
			return { success: false, error: "updates_disabled" };
		}
		return { success: false, error: "check_unavailable" };
	});

/**
 * Start SSH procedure
 */
export const sshStartProcedure = authedProcedure
	.output(successResponseSchema)
	.handler(async ({ context }) => {
		return sshDisruptiveResponse(() => startStopSsh(context.ws, "start_ssh"));
	});

/**
 * Stop SSH procedure
 */
export const sshStopProcedure = authedProcedure
	.output(successResponseSchema)
	.handler(async ({ context }) => {
		return sshDisruptiveResponse(() => startStopSsh(context.ws, "stop_ssh"));
	});

/**
 * Set SSH boot persistence procedure.
 *
 * A SEPARATE mutation from sshStart/sshStop, on the SAME auth + streaming/update
 * gating: `systemctl enable|disable ssh` writes only the `[Install]` symlink, so
 * it never disturbs the running service in either direction.
 */
export const sshSetPersistentProcedure = authedProcedure
	.input(sshPersistentInputSchema)
	.output(successResponseSchema)
	.handler(async ({ input }) => {
		return sshDisruptiveResponse(() => setSshPersistent(input.enabled));
	});

/**
 * Reset SSH password procedure
 */
export const sshResetPasswordProcedure = authedProcedure
	.output(
		z.object({
			success: z.boolean(),
			password: z.string().optional(),
		}),
	)
	.handler(async ({ context }) => {
		const password = await resetSshPassword(context.ws);
		return password === undefined
			? { success: false }
			: { success: true, password };
	});

/**
 * Get available cloud providers
 */
export const getCloudProvidersProcedure = authedProcedure
	.output(
		z.object({
			providers: z.array(cloudProviderEndpointSchema),
			current: cloudProviderEndpointSchema,
		}),
	)
	.handler(() => {
		return getCloudProviders();
	});

/**
 * Set remote configuration (key and provider)
 */
export const setRemoteConfigProcedure = authedProcedure
	.input(remoteConfigInputSchema)
	.output(successResponseSchema)
	.handler(async ({ input }) => {
		await setRemoteConfig({
			...(input.remote_key !== undefined
				? { remote_key: input.remote_key }
				: {}),
			...(input.token !== undefined ? { token: input.token } : {}),
			provider: input.provider,
			...(input.custom_provider !== undefined
				? { custom_provider: input.custom_provider }
				: {}),
		});
		return { success: true };
	});

/**
 * Set autostart procedure
 */
export const setAutostartProcedure = authedProcedure
	.input(autostartInputSchema)
	.output(autostartOutputSchema)
	.handler(({ input }) => {
		const autostart = setAutostart(input.autostart);
		return { success: true, applied: { autostart } };
	});

export const setAutostartAfterUpdateProcedure = authedProcedure
	.input(autostartAfterUpdateInputSchema)
	.output(autostartAfterUpdateOutputSchema)
	.handler(({ input }) => ({
		success: true,
		applied: {
			autostart_after_update: setAutostartAfterUpdate(
				input.autostart_after_update,
			),
		},
	}));

/**
 * Get the live kiosk status (DC-2): persisted toggle + live polled state.
 */
export const kioskStatusProcedure = authedProcedure
	.output(kioskStatusSchema)
	.handler(() => {
		return getKioskStatus();
	});

/**
 * Kiosk toggle-on (T1). Waits for add-on enablement before returning the
 * committed enabled-stopped state.
 */
export const kioskStartProcedure = authedProcedure
	.output(kioskToggleOutputSchema)
	.handler(async () => {
		if (!shouldUseMocks() && !(await isRealDevice())) {
			return { success: false, error: KIOSK_UNAVAILABLE_ERROR };
		}
		let status: ReturnType<typeof getKioskStatus>;
		try {
			status = await kioskStart(resolveActiveKioskDeps());
		} catch (error) {
			if (!(error instanceof DisruptiveActionRefusedError)) throw error;
			return { success: false, error: error.reason };
		}
		return {
			success: true,
			applied: { enabled: status.enabled, state: status.state },
		};
	});

/**
 * Kiosk toggle-off (T3). Waits for the unit/add-on teardown before returning
 * the committed disabled state.
 */
export const kioskStopProcedure = authedProcedure
	.output(kioskToggleOutputSchema)
	.handler(async () => {
		if (!shouldUseMocks() && !(await isRealDevice())) {
			return { success: false, error: KIOSK_UNAVAILABLE_ERROR };
		}
		let status: ReturnType<typeof getKioskStatus>;
		try {
			status = await kioskStop(resolveActiveKioskDeps());
		} catch (error) {
			if (!(error instanceof DisruptiveActionRefusedError)) throw error;
			return { success: false, error: error.reason };
		}
		return {
			success: true,
			applied: { enabled: status.enabled, state: status.state },
		};
	});

/**
 * Persist the kiosk display profile (display + touch + motion + performance).
 */
export const kioskConfigureProcedure = authedProcedure
	.input(kioskConfigureInputSchema)
	.output(kioskConfigureOutputSchema)
	.handler(async ({ input }) => {
		if (!shouldUseMocks() && !(await isRealDevice())) {
			return { success: false, error: KIOSK_UNAVAILABLE_ERROR };
		}
		const applied = kioskConfigure(input, resolveActiveKioskDeps());
		return { success: true, applied };
	});

/**
 * Show/hide the on-device on-screen keyboard (wvkbd) via SIGUSR2/SIGUSR1.
 */
export const kioskOskProcedure = authedProcedure
	.input(kioskOskInputSchema)
	.output(successResponseSchema)
	.handler(async ({ input }) => {
		if (!shouldUseMocks() && !(await isRealDevice())) {
			return { success: false, error: KIOSK_UNAVAILABLE_ERROR };
		}
		await kioskOsk(input.visible, resolveActiveKioskDeps());
		return { success: true };
	});

/**
 * Mint a single-use, short-lived token for the backend `/preview` WebSocket
 * proxy. Authed-only: a fresh preview upgrade starts unauthenticated, so
 * `PreviewCanvas` calls this over its already-authenticated RPC socket and dials
 * `/preview?token=<t>` — the stored password/RPC credential never rides the URL.
 */
export const mintPreviewTokenProcedure = authedProcedure
	.output(previewTokenOutputSchema)
	.handler(() => {
		return mintPreviewToken();
	});
