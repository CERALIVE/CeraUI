// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import { lazyDialog } from "$lib/components/dialogs/lazy-dialog.svelte";
import {
	clearRequestedDialog,
	getRequestedDialogContext,
	requestDialog,
} from "$lib/stores/dialog-request.svelte";
import {
	goBack,
	navigateTo,
	resetNavigation,
} from "$lib/stores/navigation.svelte";
import Noop from "../../tests/fixtures/Noop.svelte";
import NavigationRenderer from "./NavigationRenderer.svelte";

const imports = vi.hoisted(() => ({
	evaluated: [] as string[],
	network: vi.fn<() => Promise<void>>(),
	settings: vi.fn<() => Promise<void>>(),
}));

vi.mock("$main/NetworkView.svelte", async () => {
	imports.evaluated.push("network");
	await imports.network();
	return import("../../tests/fixtures/Noop.svelte");
});
vi.mock("$main/SettingsView.svelte", async () => {
	imports.evaluated.push("settings");
	await imports.settings();
	return import("../../tests/fixtures/Noop.svelte");
});
vi.mock(
	"$main/LiveView.svelte",
	() => import("../../tests/fixtures/Noop.svelte"),
);
vi.mock(
	"$main/tabs/DevTools.svelte",
	() => import("../../tests/fixtures/Noop.svelte"),
);
vi.mock(
	"$main/tabs/IdentityPreview.svelte",
	() => import("../../tests/fixtures/Noop.svelte"),
);
vi.mock("$lib/transitions", () => ({
	einkGatedFade: () => ({ duration: 0 }),
	einkGatedFly: () => ({ duration: 0 }),
}));

const copy = vi.hoisted(() => ({
	areDestinationNamespacesLoaded: vi.fn(() => true),
	ensureDestinationNamespaces: vi.fn<() => Promise<void>>(),
}));
vi.mock("$lib/i18n/namespace-activation", () => copy);

const destination = () =>
	screen.queryByTestId("destination-content")?.getAttribute("data-destination");

afterEach(() => {
	clearRequestedDialog();
	copy.areDestinationNamespacesLoaded.mockReturnValue(true);
	resetNavigation();
	history.replaceState(null, "", "#live");
	vi.restoreAllMocks();
});

it("keeps both views off cold Live and ignores late Network after a Settings dialog request (#996)", async () => {
	const network = Promise.withResolvers<void>();
	const settings = Promise.withResolvers<void>();
	imports.network.mockReturnValue(network.promise);
	imports.settings.mockReturnValue(settings.promise);
	const live = render(NavigationRenderer);
	expect(destination()).toBe("live");
	expect(imports.evaluated).toEqual([]);
	live.unmount();

	history.replaceState(null, "", "#network");
	render(NavigationRenderer);
	await waitFor(() => expect(imports.network).toHaveBeenCalledOnce());
	expect(destination()).toBeUndefined();
	requestDialog("logs", { tab: "storage" });
	await waitFor(() => expect(imports.settings).toHaveBeenCalledOnce());
	expect(getRequestedDialogContext()).toEqual({ tab: "storage" });
	settings.resolve();
	await waitFor(() => expect(destination()).toBe("settings"));
	network.resolve();
	await vi.dynamicImportSettled();
	expect(destination()).toBe("settings");
	expect(location.hash).toBe("#settings");
	goBack();
	await tick();
	expect(destination()).toBe("network");
});

it("retries a failed view and returns to Live", async () => {
	const load = vi
		.fn()
		.mockRejectedValueOnce(new Error("offline"))
		.mockResolvedValueOnce({ default: Noop });
	vi.spyOn(console, "error").mockImplementation(() => {});
	render(NavigationRenderer);
	navigateTo({ network: { label: "network", lazy: lazyDialog(load) } });
	const retry = await screen.findByRole("button", { name: "Try Again" });
	await fireEvent.click(retry);
	await waitFor(() => expect(destination()).toBe("network"));
	expect(load).toHaveBeenCalledTimes(2);
	goBack();
	await tick();
	expect(destination()).toBe("live");
});

it("shares a pending import across quick returns and keeps a late failure off Live", async () => {
	const pending = Promise.withResolvers<{ default: typeof Noop }>();
	const load = vi.fn(() => pending.promise);
	const network = { label: "network", lazy: lazyDialog(load) };
	vi.spyOn(console, "error").mockImplementation(() => {});
	render(NavigationRenderer);
	for (let visit = 0; visit < 2; visit++) {
		navigateTo({ network });
		await tick();
		expect(destination()).toBeUndefined();
		goBack();
		await tick();
	}
	expect(load).toHaveBeenCalledOnce();
	pending.reject(new Error("offline"));
	await tick();
	expect(destination()).toBe("live");
	expect(screen.queryByRole("alert")).toBeNull();
});

it("withholds a ready view on copy failure and offers retry and refresh", async () => {
	copy.areDestinationNamespacesLoaded.mockImplementation(
		(key?: string) => key !== "settings",
	);
	copy.ensureDestinationNamespaces
		.mockRejectedValueOnce(new Error("offline"))
		.mockResolvedValueOnce(undefined);
	render(NavigationRenderer);
	navigateTo({ settings: { label: "settings", component: Noop } });
	const retry = await screen.findByRole("button", { name: "Try Again" });
	expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
	expect(destination()).toBeUndefined();
	await fireEvent.click(retry);
	await waitFor(() => expect(destination()).toBe("settings"));
});
