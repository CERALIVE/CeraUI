// @vitest-environment jsdom
/**
 * SettingsView — native-feel async state for the autostart toggle (Todo 14, S7).
 *
 * The autostart AsyncSwitch now routes its `setAutostart` dispatch through the
 * keyed async-operation machine (`osCommand`), which owns the re-entry guard, the
 * in-flight `pending` phase, and the single failure toast; the pessimistic switch
 * reverts on any non-applied outcome. These tests drive the REAL SettingsView
 * (osCommand runs unmocked) with the heavy child dialogs replaced by an inert
 * Noop stub so only the autostart switch + its handler are exercised.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { destroyAsyncOperations } from "$lib/rpc/async-operation.svelte";
import SettingsView from "./SettingsView.svelte";

// --- Heavy children replaced by an inert stub (they each pull a subscription
//     graph we don't need to test the autostart switch). ----------------------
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

const state = vi.hoisted(() => ({
	autostart: false,
	autostart_after_update: false,
}));
const setAutostart = vi.hoisted(() => vi.fn());
const setAutostartAfterUpdate = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

// `osCommand`'s catch arm narrows on `ConnectionResetError`, so a mock without
// it throws a vitest "no export defined" error before the failure toast can
// fire and the revert leg reports as a missing toast rather than a real
// regression. Import the real class rather than restating its shape.
vi.mock("$lib/rpc/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/rpc/client")>()),
	rpc: { system: { setAutostart, setAutostartAfterUpdate } },
}));

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getConfig: () => ({ ...state }),
	getKiosk: () => undefined,
	getStatus: () => undefined,
}));

vi.mock("svelte-sonner", () => ({
	toast: { error: toastError, success: vi.fn() },
}));

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

const autostartSwitch = () =>
	screen.getByTestId("settings-autostart-switch") as HTMLButtonElement;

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
	state.autostart = false;
	state.autostart_after_update = false;
	setAutostart.mockReset();
	setAutostartAfterUpdate.mockReset();
	toastError.mockClear();
});

afterEach(() => {
	destroyAsyncOperations();
});

describe("SettingsView — autostart async state", () => {
	it("shows in-flight (switch disabled), blocks re-entry, then adopts the applied value", async () => {
		const d = deferred<{ success: boolean; applied: { autostart: boolean } }>();
		setAutostart.mockReturnValueOnce(d.promise);

		render(SettingsView);
		const sw = autostartSwitch();
		expect(sw.getAttribute("aria-checked")).toBe("false");

		await fireEvent.click(sw); // dispatch 1 → in flight
		await Promise.resolve();
		expect(setAutostart).toHaveBeenCalledOnce();
		await waitFor(() => expect(sw.disabled).toBe(true));

		// Re-entrant toggle while pending must not dispatch a second write.
		await fireEvent.click(sw);
		await Promise.resolve();
		expect(setAutostart).toHaveBeenCalledOnce();

		d.resolve({ success: true, applied: { autostart: true } });
		await waitFor(() => expect(sw.getAttribute("aria-checked")).toBe("true"));
	});

	it("reverts and surfaces a failure, then releases re-entry", async () => {
		setAutostart.mockRejectedValue(new Error("boom"));

		render(SettingsView);
		const sw = autostartSwitch();

		await fireEvent.click(sw);
		await waitFor(() => expect(toastError).toHaveBeenCalled());
		// Pessimistic revert: the switch stays on its prior (off) value.
		await waitFor(() => expect(sw.getAttribute("aria-checked")).toBe("false"));

		// Re-entry released by the failure → a retry dispatches again.
		await fireEvent.click(sw);
		await waitFor(() => expect(setAutostart).toHaveBeenCalledTimes(2));
	});
});

describe("SettingsView — autostart after updates", () => {
	const afterUpdateSwitch = () =>
		screen.getByTestId(
			"settings-autostart-after-update-switch",
		) as HTMLButtonElement;

	it("is offered only while autostart is on", async () => {
		setAutostart.mockResolvedValue({
			success: true,
			applied: { autostart: true },
		});
		render(SettingsView);
		expect(screen.queryByTestId("settings-autostart-after-update")).toBeNull();

		await fireEvent.click(autostartSwitch());
		await waitFor(() =>
			expect(afterUpdateSwitch().getAttribute("aria-checked")).toBe("false"),
		);
	});

	it("saves only its own setting and adopts the applied value", async () => {
		state.autostart = true;
		setAutostartAfterUpdate.mockResolvedValue({
			success: true,
			applied: { autostart_after_update: true },
		});
		render(SettingsView);

		await fireEvent.click(afterUpdateSwitch());
		await waitFor(() =>
			expect(afterUpdateSwitch().getAttribute("aria-checked")).toBe("true"),
		);
		expect(setAutostartAfterUpdate).toHaveBeenCalledExactlyOnceWith({
			autostart_after_update: true,
		});
		expect(setAutostart).not.toHaveBeenCalled();
	});

	it("keeps its position and says so when the save fails", async () => {
		state.autostart = true;
		setAutostartAfterUpdate.mockRejectedValue(new Error("boom"));
		render(SettingsView);

		await fireEvent.click(afterUpdateSwitch());
		await waitFor(() => expect(toastError).toHaveBeenCalled());
		expect(afterUpdateSwitch().getAttribute("aria-checked")).toBe("false");
	});
});
