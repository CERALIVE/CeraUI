// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/svelte";
import { beforeAll, describe, expect, it, vi } from "vitest";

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

const getStatus = vi.hoisted(() => vi.fn(() => undefined));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getStatus,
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

describe("Settings › Devices", () => {
	it("opens the Device group's read-only dialog without replacing the index", async () => {
		render(SettingsView);
		const entry = screen.getByTestId("settings-entry-devices");
		expect(entry.textContent).toContain("USB devices");
		expect(entry.textContent).toContain(
			"USB devices your CeraLive device detects",
		);
		expect(entry.closest("section")?.querySelector("h2")?.textContent).toBe(
			"Device",
		);
		expect(getStatus).not.toHaveBeenCalled();
		expect(screen.queryByRole("dialog")).toBeNull();
		entry.focus();
		await fireEvent.click(entry);
		const dialog = await screen.findByRole("dialog", { name: "USB devices" });
		expect(screen.getByTestId("settings-entry-devices")).toBe(entry);
		expect(dialog.contains(screen.getByTestId("devices-checking"))).toBe(true);
		await vi.waitFor(() =>
			expect(dialog.contains(document.activeElement)).toBe(true),
		);
		await fireEvent.click(screen.getByTestId("app-dialog-close"));
		await vi.waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull();
			expect(document.activeElement).toBe(entry);
		});
	});
});
