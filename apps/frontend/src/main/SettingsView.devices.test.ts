// @vitest-environment jsdom
/**
 * Settings › Devices. The Device group lists Devices; Network's Devices card and
 * Live's calm line open the same page here, and it remembers where they came from.
 */
import { fireEvent, render, screen } from "@testing-library/svelte";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
	consumeDevicesOpen,
	requestDevicesOpen,
} from "./network/devices-open.svelte";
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
vi.mock("./settings/DevicesSubpage.svelte", async () => ({
	default: (await import("../tests/fixtures/DevicesSubpageStub.svelte"))
		.default,
}));
vi.mock("$lib/components/custom/LocaleSelector.svelte", noop);
vi.mock("$lib/components/custom/LowDiskBanner.svelte", noop);
vi.mock("$lib/components/custom/mode-toggle.svelte", noop);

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

beforeEach(() => {
	consumeDevicesOpen();
});

describe("Settings › Devices", () => {
	it("lists Devices in the Device group and opens it in place of the index", async () => {
		render(SettingsView);
		const entry = screen.getByTestId("settings-entry-devices");
		expect(entry.textContent).toContain("Devices");
		expect(entry.closest("section")?.querySelector("h2")?.textContent).toBe(
			"Device",
		);
		await fireEvent.click(entry);
		const page = await screen.findByTestId("devices-subpage-stub");
		expect(page.dataset.origin).toBe("settings");
		expect(screen.queryByTestId("settings-entry-devices")).toBeNull();
		await fireEvent.click(screen.getByTestId("devices-subpage-close"));
		const back = await screen.findByTestId("settings-entry-devices");
		await vi.waitFor(() => expect(document.activeElement).toBe(back));
	});

	it("opens Devices straight away when Network asked for it", async () => {
		requestDevicesOpen("network");
		render(SettingsView);
		const page = await screen.findByTestId("devices-subpage-stub");
		expect(page.dataset.origin).toBe("network");
		expect(consumeDevicesOpen()).toBeNull();
	});
});
