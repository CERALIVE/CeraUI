import type { StatusMessage } from "@ceraui/rpc/schemas";
import { afterEach, describe, expect, it, vi } from "vitest";

import { en } from "../../tests/helpers/catalog";
import { VIEW_LOGS_TOAST_CLASS } from "../device-logs/view-logs";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("svelte-sonner", () => ({ toast }));

import {
	announceLegacyInstallOutcome,
	announceMissedInstallOutcome,
} from "./legacy-install-notice";

type Updating = StatusMessage["updating"];

function finished(result: string | number): Updating {
	return {
		downloading: 1,
		unpacking: 1,
		setting_up: 1,
		total: 1,
		result,
	} as Updating;
}

afterEach(() => {
	toast.success.mockReset();
	toast.error.mockReset();
});

describe("Layout: a missed result reported through update_state", () => {
	const copy = en.settings.updates;
	it.each([
		["unsupported_package_architecture", copy.unsupportedPackageArchitecture],
		["unsupported_package_plan", copy.unsupportedPackagePlan],
		["package_plan_save_failed", copy.packagePlanSaveFailed],
	] as const)(
		"explains %s instead of announcing the token",
		(reason, description) => {
			announceMissedInstallOutcome({ kind: "failed", reason });
			expect(toast.error).toHaveBeenCalledExactlyOnceWith(
				en.updatingOverlay.failedMessage,
				{ description },
			);
		},
	);

	it("offers logs instead of displaying free-form failure text", () => {
		announceMissedInstallOutcome({
			kind: "failed",
			reason: "unsupported_package_plan: E: dpkg error",
		});
		expect(toast.error).toHaveBeenCalledExactlyOnceWith(
			en.updatingOverlay.failedMessage,
			expect.objectContaining({
				description: copy.failedReasonGeneric,
				action: expect.objectContaining({ label: en.notifications.viewLogs }),
			}),
		);
	});
});

describe("announceLegacyInstallOutcome: View logs on a failure", () => {
	it("offers View logs when the device sent no reason", () => {
		announceLegacyInstallOutcome(finished("  "));

		expect(toast.error).toHaveBeenCalledWith(en.updatingOverlay.failedMessage, {
			description: en.settings.updates.failedReasonGeneric,
			class: VIEW_LOGS_TOAST_CLASS,
			action: {
				label: en.notifications.viewLogs,
				onClick: expect.any(Function),
			},
		});
	});

	it("shows the device's own words with no action", () => {
		announceLegacyInstallOutcome(finished("E: Unable to locate package"));

		expect(toast.error).toHaveBeenCalledWith(en.updatingOverlay.failedMessage, {
			description: "E: Unable to locate package",
		});
	});

	it("announces a success with no action", () => {
		announceLegacyInstallOutcome(finished(0));

		expect(toast.success).toHaveBeenCalledWith(
			en.updatingOverlay.successMessage,
			{ description: en.updatingOverlay.installedDescription },
		);
		expect(toast.error).not.toHaveBeenCalled();
	});
});
