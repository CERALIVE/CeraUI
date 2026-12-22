// @vitest-environment jsdom
import { m } from "@ceraui/i18n/svelte";
import {
	type UpdateCapabilities,
	type UpdateOrchestratorPhase,
	updateSettingsSchema,
} from "@ceraui/rpc/schemas";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rpc } from "../../lib/rpc/client";
import { reactiveUpdateState } from "../../tests/fixtures/reactive-subscriptions.svelte";
import UpdatesDialog from "./UpdatesDialog.svelte";

let phase: UpdateOrchestratorPhase | undefined;
let failureReason: string | null;
let canCheckNow: boolean | undefined;
let capabilities: UpdateCapabilities;
let packagesAuto: boolean;

vi.mock("$lib/rpc/client", () => ({
	rpc: {
		system: {
			startUpdate: vi.fn(async () => ({ success: true })),
			installUpdatesNow: vi.fn(async () => ({ success: true })),
			checkForUpdates: vi.fn(async () => ({ success: true })),
			checkUpdatesNow: vi.fn(async () => ({ success: true })),
			getUpdateCapabilities: vi.fn(async () => capabilities),
			getUpdateSettings: vi.fn(async () =>
				updateSettingsSchema.parse({ packagesAuto }),
			),
			getUpdateDetails: vi.fn(async () => ({
				slots: null,
				os: { bootedVersion: null, staged: null, candidate: null },
				checks: {
					packages: {
						lastAttemptAt: null,
						lastSuccessAt: null,
						nextAttemptAt: null,
					},
					os: { lastAttemptAt: null, lastSuccessAt: null, nextAttemptAt: null },
				},
				pendingCellular: null,
				transport: null,
			})),
		},
	},
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getUpdateState: () => reactiveUpdateState.value,
	getUpdateOrchestratorState: () =>
		phase === undefined
			? undefined
			: {
					schema: 1,
					phase,
					progress: phase.endsWith("-staging")
						? { percent: 48, etaSeconds: 120 }
						: null,
					failure_reason: failureReason,
					...(canCheckNow === undefined ? {} : { can_check_now: canCheckNow }),
					cellular_override_id: null,
				},
}));
vi.mock("$lib/rpc/async-operation.svelte", () => ({
	osCommand: async (opts: { rpc: () => Promise<unknown> }) => opts.rpc(),
	getOperationPhase: () => "idle",
	confirmOperation: vi.fn(),
}));

beforeEach(() => {
	phase = "available";
	failureReason = null;
	canCheckNow = true;
	packagesAuto = true;
	capabilities = { mode: "capable", features: ["apt-all-packages"] };
	reactiveUpdateState.value = {
		kind: "available",
		identity: { version: "pkg", packages: ["cerastream"] },
		package_count: 1,
		actionable_count: 1,
	};
	vi.mocked(rpc.system.installUpdatesNow).mockResolvedValue({ success: true });
});
afterEach(() => {
	reactiveUpdateState.reset();
	vi.clearAllMocks();
});

async function clickPackageUpdate(): Promise<void> {
	await screen.findByTestId("update-install");
	await waitFor(() =>
		expect(screen.queryByTestId("update-details-loading")).toBeNull(),
	);
	await fireEvent.click(screen.getByTestId("update-install"));
	const confirm = await screen.findByRole("dialog", {
		name: m["general.areYouSure"](),
	});
	const button = [...confirm.querySelectorAll("button")].find(
		(item) => item.textContent?.trim() === "Update",
	);
	if (!button) throw new Error("package confirmation action missing");
	await fireEvent.click(button);
}

it.each(["available", "awaiting-idle"] as const)(
	"%s package confirmation dispatches scoped install and disables repeat clicks",
	async (next) => {
		// Given a capable package phase and a held install reply.
		phase = next;
		const reply = Promise.withResolvers<{ success: boolean }>();
		vi.mocked(rpc.system.installUpdatesNow).mockReturnValueOnce(reply.promise);
		render(UpdatesDialog, { open: true });
		// When the confirmed package button dispatches.
		await clickPackageUpdate();
		// Then it uses the scoped path and cannot be clicked while pending.
		expect(rpc.system.installUpdatesNow).toHaveBeenCalledExactlyOnceWith({
			scope: "packages",
		});
		expect(rpc.system.startUpdate).not.toHaveBeenCalled();
		await waitFor(() =>
			expect(screen.queryByTestId("update-install")).toBeNull(),
		);
		reply.resolve({ success: true });
		await screen.findByTestId("update-install");
	},
);

it.each(["os-available", "idle", "failed", "quarantined", "legacy"] as const)(
	"%s package confirmation preserves the base legacy route",
	async (regime) => {
		// Given known capabilities, independently of the browser's pushed phase.
		if (regime === "legacy") capabilities = { mode: "legacy", features: [] };
		else phase = regime;
		render(UpdatesDialog, { open: true });
		// When the package confirmation is accepted.
		await clickPackageUpdate();
		// Then known non-package phases retain the documented D478 residual, not a dead end.
		expect(rpc.system.startUpdate).toHaveBeenCalledOnce();
		expect(rpc.system.installUpdatesNow).not.toHaveBeenCalled();
	},
);

it.each(["rauc-verity-streaming", "kernel-apt-stage"] as const)(
	"keeps one shared check separate from the package refresh with %s",
	async (feature) => {
		capabilities = { mode: "capable", features: ["apt-all-packages", feature] };
		phase = "idle";
		render(UpdatesDialog, { open: true });
		await screen.findByTestId("update-automation-toggle");
		const check = screen.getByRole("button", { name: "Check for updates" });
		expect(check.closest("[data-app-dialog-footer]")).not.toBeNull();
		expect(screen.queryByTestId("update-kernel-check")).toBeNull();
		await fireEvent.click(check);
		expect(rpc.system.checkUpdatesNow).toHaveBeenCalledOnce();
		expect(rpc.system.checkForUpdates).not.toHaveBeenCalled();
		const refresh = screen.getByRole("button", {
			name: "Check packages",
		});
		await waitFor(() => expect(refresh.hasAttribute("disabled")).toBe(false));
		await fireEvent.click(refresh);
		expect(rpc.system.checkForUpdates).toHaveBeenCalledOnce();
		expect(rpc.system.checkUpdatesNow).toHaveBeenCalledOnce();
	},
);

it.each(["pending", "failed"])(
	"blocks a packages-only shortcut while capabilities are %s",
	async (state) => {
		const read = Promise.withResolvers<UpdateCapabilities>();
		vi.mocked(rpc.system.getUpdateCapabilities).mockReturnValueOnce(
			read.promise,
		);
		capabilities = { mode: "capable", features: ["kernel-apt-stage"] };
		render(UpdatesDialog, { open: true });
		if (state === "failed") {
			read.reject(new Error("unavailable"));
			await screen.findByTestId("update-details-failed");
		}
		const check = screen.getByRole("button", { name: "Check for updates" });
		check.click();
		expect(rpc.system.checkForUpdates).not.toHaveBeenCalled();
		expect(check.hasAttribute("disabled")).toBe(true);
		if (state === "failed") {
			await fireEvent.click(
				screen.getByRole("button", {
					name: m["settings.updates.retryDetails"](),
				}),
			);
		} else read.resolve(capabilities);
		await fireEvent.click(await screen.findByTestId("update-system-check"));
		expect(rpc.system.checkUpdatesNow).toHaveBeenCalledOnce();
		expect(rpc.system.checkForUpdates).not.toHaveBeenCalled();
	},
);

it.each(["idle", undefined] as const)(
	"keeps the shared check on a legacy device without an admission flag (phase %s)",
	async (next) => {
		capabilities = { mode: "capable", features: ["kernel-apt-stage"] };
		phase = next;
		canCheckNow = undefined;
		render(UpdatesDialog, { open: true });
		const check = await screen.findByTestId("update-system-check");
		expect(check.hasAttribute("disabled")).toBe(false);
		await fireEvent.click(check);
		expect(rpc.system.checkUpdatesNow).toHaveBeenCalledOnce();
		expect(rpc.system.checkForUpdates).not.toHaveBeenCalled();
	},
);

it.each([
	"checking",
	"downloading",
	"awaiting-idle",
	"committing",
	"restarting-services",
	"settled",
	"os-staged",
	"os-activation-armed",
	"os-verifying",
	"kernel-downloading",
	"kernel-staging",
	"kernel-staged",
	"kernel-verifying",
	"sync-eligible",
	"syncing",
	"synced",
	"quarantined",
] as const)("blocks the shared check in phase %s", async (next) => {
	capabilities = {
		mode: "capable",
		features: ["apt-all-packages", "rauc-verity-streaming"],
	};
	phase = next;
	if (next === "quarantined") failureReason = "rauc_recovery_unproven";
	canCheckNow = false;
	render(UpdatesDialog, { open: true });
	const check = await screen.findByTestId("update-system-check");
	check.click();
	expect(rpc.system.checkUpdatesNow).not.toHaveBeenCalled();
	expect(check.hasAttribute("disabled")).toBe(true);
});

it.each([
	null,
	"apt-exit-nonzero",
	"commit_unit_absent_on_resume",
	"rauc_install_failed_extra",
	"rauc_stage_failed",
])("blocks failed updates unrelated to manual recovery: %s", async (reason) => {
	canCheckNow = false;
	capabilities = {
		mode: "capable",
		features: ["apt-all-packages", "rauc-verity-streaming"],
	};
	phase = "failed";
	failureReason = reason;
	render(UpdatesDialog, { open: true });
	const check = await screen.findByTestId("update-system-check");
	check.click();
	expect(check.hasAttribute("disabled")).toBe(true);
	expect(rpc.system.checkUpdatesNow).not.toHaveBeenCalled();
});

it.each([
	["kernel-failed", "kernel_interrupted", false],
	["kernel-failed", "kernel_identity_mismatch", false],
	["kernel-failed", "kernel_interrupted", true],
	["failed", "rauc_recovery_unproven", false],
	["idle", null, false],
] as const)(
	"uses device admission for %s / %s / %s",
	async (next, reason, allowed) => {
		capabilities = { mode: "capable", features: ["kernel-apt-stage"] };
		phase = next;
		failureReason = reason;
		canCheckNow = allowed;
		render(UpdatesDialog, { open: true });
		const check = await screen.findByTestId("update-system-check");
		expect(check.hasAttribute("disabled")).toBe(!allowed);
		check.click();
		expect(rpc.system.checkUpdatesNow).toHaveBeenCalledTimes(allowed ? 1 : 0);
		expect(rpc.system.checkForUpdates).not.toHaveBeenCalled();
	},
);

it.each([
	"rauc_recovery_unproven",
	"os_stage_outcome_unknown_after_restart",
	"rauc_install_failed",
])("lets the device evaluate recovery for failed / %s", async (reason) => {
	capabilities = {
		mode: "capable",
		features: ["apt-all-packages", "rauc-verity-streaming"],
	};
	phase = "failed";
	failureReason = reason;
	vi.mocked(rpc.system.checkUpdatesNow).mockResolvedValueOnce({
		success: false,
		error: "busy",
	});
	render(UpdatesDialog, { open: true });
	const check = await screen.findByTestId("update-system-check");
	expect(check.hasAttribute("disabled")).toBe(false);
	await fireEvent.click(check);
	expect(rpc.system.checkUpdatesNow).toHaveBeenCalledOnce();
	expect(rpc.system.checkForUpdates).not.toHaveBeenCalled();
	await screen.findByTestId("update-action-refused");
	expect(check.hasAttribute("disabled")).toBe(false);
});

it.each([
	"available",
	"os-available",
	"os-staging",
	"kernel-succeeded",
	"kernel-rolled-back",
	"kernel-failed",
] as const)("allows a shared check from %s", async (next) => {
	capabilities = {
		mode: "capable",
		features: ["apt-all-packages", "rauc-verity-streaming", "kernel-apt-stage"],
	};
	phase = next;
	render(UpdatesDialog, { open: true });
	const check = await screen.findByTestId("update-system-check");
	expect(check.hasAttribute("disabled")).toBe(false);
	await fireEvent.click(check);
	expect(rpc.system.checkUpdatesNow).toHaveBeenCalledOnce();
});

it("retires a package refusal after a successful shared check", async () => {
	capabilities = { mode: "capable", features: ["kernel-apt-stage"] };
	vi.mocked(rpc.system.checkForUpdates).mockResolvedValueOnce({
		success: false,
		error: "check_unavailable",
	});
	render(UpdatesDialog, { open: true });
	await fireEvent.click(
		await screen.findByRole("button", { name: "Check packages" }),
	);
	await screen.findByTestId("update-check-refused");
	await fireEvent.click(screen.getByTestId("update-system-check"));
	expect(rpc.system.checkUpdatesNow).toHaveBeenCalledOnce();
	await waitFor(() =>
		expect(
			screen.getByTestId("update-system-check").getAttribute("aria-busy"),
		).toBe("false"),
	);
	expect(screen.queryByTestId("update-check-refused")).toBeNull();
});

it("ignores a package refusal arriving after a newer shared check", async () => {
	capabilities = { mode: "capable", features: ["kernel-apt-stage"] };
	const reply = Promise.withResolvers<{ success: boolean; error: string }>();
	vi.mocked(rpc.system.checkForUpdates).mockReturnValueOnce(reply.promise);
	render(UpdatesDialog, { open: true });
	const refresh = await screen.findByRole("button", { name: "Check packages" });
	await fireEvent.click(refresh);
	expect(rpc.system.checkForUpdates).toHaveBeenCalledOnce();
	await fireEvent.click(screen.getByTestId("update-system-check"));
	expect(rpc.system.checkUpdatesNow).toHaveBeenCalledOnce();
	reply.resolve({ success: false, error: "check_unavailable" });
	await waitFor(() => expect(refresh.hasAttribute("disabled")).toBe(false));
	expect(screen.queryByTestId("update-check-refused")).toBeNull();
});

it("blocks package retry until the shared check settles", async () => {
	capabilities = { mode: "capable", features: ["kernel-apt-stage"] };
	reactiveUpdateState.value = { kind: "failed", reason: "repos_unreachable" };
	const reply = Promise.withResolvers<{ success: boolean }>();
	vi.mocked(rpc.system.checkUpdatesNow).mockReturnValueOnce(reply.promise);
	render(UpdatesDialog, { open: true });
	await fireEvent.click(await screen.findByTestId("update-system-check"));
	const retry = screen.getByTestId("update-retry");
	retry.click();
	expect(rpc.system.checkForUpdates).not.toHaveBeenCalled();
	expect(retry.hasAttribute("disabled")).toBe(true);
	reply.resolve({ success: true });
	await waitFor(() => expect(retry.hasAttribute("disabled")).toBe(false));
	await fireEvent.click(retry);
	expect(rpc.system.checkForUpdates).toHaveBeenCalledOnce();
});

it.each([
	["os-staging", "settings.updates.system.title"],
	["kernel-staging", "settings.updates.kernel.title"],
] as const)("names the %s progress bar", async (next, key) => {
	capabilities = {
		mode: "capable",
		features: ["apt-all-packages", "rauc-verity-streaming", "kernel-apt-stage"],
	};
	phase = next;
	render(UpdatesDialog, { open: true });
	await screen.findByTestId("updates-kernel");
	expect(
		screen
			.getByRole("progressbar", { name: m[key]() })
			.getAttribute("aria-valuenow"),
	).toBe("48");
});

it("names a refused shared check after the button that started it", async () => {
	capabilities = {
		mode: "capable",
		features: ["apt-all-packages", "rauc-verity-streaming"],
	};
	phase = "idle";
	vi.mocked(rpc.system.checkUpdatesNow).mockResolvedValueOnce({
		success: false,
		error: "busy",
	});
	render(UpdatesDialog, { open: true });
	const check = await screen.findByTestId("update-system-check");
	const label = check.textContent?.trim();

	await fireEvent.click(check);

	const outcome = await screen.findByTestId("update-action-label");
	expect(outcome.textContent?.trim()).toBe(label);
});

it("disables capable package installation until a phase is received", async () => {
	// Given a capable declaration without the orchestrator status hydrate.
	phase = undefined;
	render(UpdatesDialog, { open: true });
	await waitFor(() =>
		expect(screen.queryByTestId("update-details-loading")).toBeNull(),
	);
	// When the operator tries the package trigger.
	const button = screen.getByTestId("update-install");
	button.click();
	// Then it stays disabled and neither installer nor confirmation opens.
	expect(button.hasAttribute("disabled")).toBe(true);
	expect(
		screen.queryByRole("dialog", { name: m["general.areYouSure"]() }),
	).toBeNull();
	expect(rpc.system.startUpdate).not.toHaveBeenCalled();
	expect(rpc.system.installUpdatesNow).not.toHaveBeenCalled();
});

it("installs after Packages Check on an idle capable device with automatic packages off", async () => {
	// Given D523's idle capable device; scoped admission would refuse this phase.
	phase = "idle";
	packagesAuto = false;
	reactiveUpdateState.value = { kind: "idle", checked_at: 1_000 };
	vi.mocked(rpc.system.installUpdatesNow).mockResolvedValueOnce({
		success: false,
		error: "not_available",
	});
	render(UpdatesDialog, { open: true });
	// When the operator follows the Packages section's Check -> offer -> Update flow.
	await screen.findByTestId("update-automation-toggle");
	await fireEvent.click(
		screen.getByRole("button", { name: m["general.checkForUpdates"]() }),
	);
	expect(rpc.system.checkForUpdates).toHaveBeenCalledOnce();
	reactiveUpdateState.value = {
		kind: "available",
		identity: {
			version: "pkg",
			packages: ["nginx", "nginx-common", "nginx-light"],
		},
		package_count: 3,
		actionable_count: 3,
		checked_at: 2_000,
	};
	await clickPackageUpdate();
	// Then the known idle phase keeps the working legacy route with no nothing-to-install refusal.
	expect(phase).toBe("idle");
	expect(rpc.system.checkUpdatesNow).not.toHaveBeenCalled();
	expect(rpc.system.startUpdate).toHaveBeenCalledOnce();
	expect(rpc.system.installUpdatesNow).not.toHaveBeenCalled();
	expect(screen.queryByTestId("update-action-refused")).toBeNull();
	expect(screen.queryByTestId("update-start-refused")).toBeNull();
});

it("disables package installation until a delayed declaration lands", async () => {
	// Given an offer whose capability read is still pending.
	const read = Promise.withResolvers<UpdateCapabilities>();
	vi.mocked(rpc.system.getUpdateCapabilities).mockReturnValueOnce(read.promise);
	render(UpdatesDialog, { open: true });
	const button = await screen.findByTestId("update-install");
	await waitFor(() => expect(button.hasAttribute("disabled")).toBe(true));
	// When the image declaration lands and the operator confirms.
	read.resolve(capabilities);
	await clickPackageUpdate();
	// Then the capable route, never a legacy request, owns the action.
	expect(rpc.system.startUpdate).not.toHaveBeenCalled();
	expect(rpc.system.installUpdatesNow).toHaveBeenCalledExactlyOnceWith({
		scope: "packages",
	});
});

it("keeps package installation disabled after a failed declaration until Retry succeeds", async () => {
	// Given a failed capability read despite a visible package offer.
	vi.mocked(rpc.system.getUpdateCapabilities).mockRejectedValueOnce(
		new Error("read failed"),
	);
	render(UpdatesDialog, { open: true });
	await screen.findByTestId("update-details-failed");
	expect(screen.getByTestId("update-install").hasAttribute("disabled")).toBe(
		true,
	);
	// When the operator retries the existing details read and confirms the offer.
	await fireEvent.click(
		screen.getByRole("button", { name: m["settings.updates.retryDetails"]() }),
	);
	await clickPackageUpdate();
	// Then only the now-confirmed capable route dispatches.
	expect(rpc.system.startUpdate).not.toHaveBeenCalled();
	expect(rpc.system.installUpdatesNow).toHaveBeenCalledExactlyOnceWith({
		scope: "packages",
	});
});

it.each(["busy", "not_available", "stream_active"])(
	"scoped %s refusal uses existing localized feedback and re-enables",
	async (reason) => {
		// Given a server refusal after a capable package click.
		vi.mocked(rpc.system.installUpdatesNow).mockResolvedValueOnce({
			success: false,
			error: reason,
		});
		render(UpdatesDialog, { open: true });
		// When the server answers.
		await clickPackageUpdate();
		// Then the orchestrator refusal band is readable, with no legacy retry.
		const band = await screen.findByTestId("update-action-refused");
		expect(band.getAttribute("data-action")).toBe("install");
		expect(band.textContent).toContain(m["settings.updates.refusal.title"]());
		expect(band.textContent).not.toContain(reason);
		expect(screen.getByTestId("update-install").hasAttribute("disabled")).toBe(
			false,
		);
		expect(rpc.system.startUpdate).not.toHaveBeenCalled();
	},
);

it("a failed copy to the standby slot says why updates wait, and Check copies again", async () => {
	phase = "failed";
	failureReason = "slot-sync failed (exit 1)";
	capabilities = {
		mode: "capable",
		features: ["apt-all-packages", "slot-sync", "rauc-verity-streaming"],
	};
	render(UpdatesDialog, { open: true });
	expect(
		(await screen.findByTestId("update-spare-copy-unfinished")).textContent,
	).toContain(m["settings.updates.spareCopyUnfinished"]());
	const check = await screen.findByTestId("update-system-check");
	await waitFor(() => expect(check.hasAttribute("disabled")).toBe(false));
	await fireEvent.click(check);
	expect(rpc.system.checkUpdatesNow).toHaveBeenCalledOnce();
});

it("another failure does not blame the copy", async () => {
	phase = "failed";
	failureReason = "apt-exit-nonzero";
	render(UpdatesDialog, { open: true });
	await screen.findByTestId("update-activity");
	expect(screen.queryByTestId("update-spare-copy-unfinished")).toBeNull();
});

it("a package install refused for the copy shows that reason", async () => {
	phase = "failed";
	failureReason = "slot-sync-unit-absent";
	vi.mocked(rpc.system.startUpdate).mockResolvedValueOnce({
		success: false,
		error: "repair_pending",
	});
	render(UpdatesDialog, { open: true });
	const reason = m["settings.updates.spareCopyUnfinished"]();
	await waitFor(() => expect(screen.getAllByText(reason)).toHaveLength(1));
	await clickPackageUpdate();
	await waitFor(() =>
		expect(document.body.textContent?.split(reason)).toHaveLength(3),
	);
});
