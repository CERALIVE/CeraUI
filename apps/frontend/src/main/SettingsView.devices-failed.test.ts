// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/svelte";
import { beforeAll, describe, expect, it, vi } from "vitest";

import type { lazyDialog } from "$lib/components/dialogs";
import SettingsView from "./SettingsView.svelte";

const noop = vi.hoisted(
	() => async () =>
		({ default: (await import("../tests/fixtures/Noop.svelte")).default }) as {
			default: unknown;
		},
);
vi.mock("./dialogs/CloudRemoteDialog.svelte", noop);
vi.mock("./dialogs/NetworkIngestDialog.svelte", noop);
vi.mock("./dialogs/LogsDialog.svelte", noop);
vi.mock("./dialogs/PasswordDialog.svelte", noop);
vi.mock("./dialogs/PowerDialog.svelte", noop);
vi.mock("./dialogs/SshDialog.svelte", noop);
vi.mock("./dialogs/UpdatesDialog.svelte", noop);
vi.mock("./dialogs/VersionsDialog.svelte", noop);
vi.mock("./settings/AddonsSection.svelte", noop);
vi.mock("./settings/DeviceStatsSection.svelte", noop);
vi.mock("./settings/OnDeviceDisplaySection.svelte", noop);
vi.mock("./settings/PreviewEncodeSetting.svelte", noop);
vi.mock("./settings/RemoteControlStatus.svelte", noop);
vi.mock("$lib/components/custom/LocaleSelector.svelte", noop);
vi.mock("$lib/components/custom/LowDiskBanner.svelte", noop);
vi.mock("$lib/components/custom/mode-toggle.svelte", noop);

// Reject the first import, not the registry, fallback or actual dialog.
const attempts = vi.hoisted(() => vi.fn());
vi.mock("$lib/components/dialogs", async (importOriginal) => {
	const dialogs =
		await importOriginal<typeof import("$lib/components/dialogs")>();
	return {
		...dialogs,
		lazyDialog: (load: Parameters<typeof lazyDialog>[0]) =>
			dialogs.lazyDialog(() => {
				attempts();
				if (attempts.mock.calls.length === 1)
					return Promise.reject(new Error("chunk fetch failed"));
				return load();
			}),
	};
});
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getStatus: () => undefined,
	getUplinks: () => undefined,
	getConfig: () => ({ autostart: false }),
	getKiosk: () => undefined,
	getDeviceStats: () => ({ socTemp: null }),
	getTailscale: () => undefined,
}));

beforeAll(() => {
	if (!window.matchMedia) {
		window.matchMedia = vi.fn().mockImplementation((query: string) => ({
			matches: true,
			media: query,
			onchange: null,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			addListener: vi.fn(),
			removeListener: vi.fn(),
			dispatchEvent: vi.fn(),
		}));
	}
});

describe("Settings › Devices, chunk failure", () => {
	for (const retry of [false, true]) {
		it(
			retry
				? "retries the import and opens the actual dialog"
				: "can dismiss the failed download and return to the row",
			async () => {
				attempts.mockClear();
				const error = vi
					.spyOn(console, "error")
					.mockImplementation(() => undefined);
				try {
					render(SettingsView);
					const entry = screen.getByTestId("settings-entry-devices");
					entry.focus();
					await fireEvent.click(entry);
					const failed = await screen.findByRole("dialog", {
						name: "Something went wrong",
					});
					expect(failed.textContent).toContain(
						"Your device and stream are unaffected",
					);
					expect(error).toHaveBeenCalledWith(
						"[lazy-dialog] dialog chunk failed to load",
						expect.objectContaining({ message: "chunk fetch failed" }),
					);
					expect(attempts).toHaveBeenCalledTimes(1);
					const action = screen.getByRole("button", { name: "Try again" });
					if (retry) {
						action.focus();
						await fireEvent.click(action);
						const dialog = await screen.findByRole("dialog", {
							name: "USB devices",
						});
						expect(attempts).toHaveBeenCalledTimes(2);
						expect(
							dialog.contains(screen.getByTestId("devices-checking")),
						).toBe(true);
						expect(
							screen.queryByRole("button", { name: "Try again" }),
						).toBeNull();
					}
					await fireEvent.click(screen.getByTestId("app-dialog-close"));
					await vi.waitFor(() => {
						expect(screen.queryByRole("dialog")).toBeNull();
						expect(document.activeElement).toBe(entry);
					});
				} finally {
					error.mockRestore();
				}
			},
		);
	}
});
