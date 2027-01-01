// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
	clearRequestedDialog,
	getRequestedDialog,
	getRequestedDialogContext,
	requestDialog,
} from "./dialog-request.svelte";
import {
	getCurrentNavigation,
	goBack,
	resetNavigation,
	setNavigationError,
} from "./navigation.svelte";
import { navigateToDestination } from "./navigation-lazy";

const noop = vi.hoisted(() => () => ({ default: () => undefined }));
vi.mock("$main/LiveView.svelte", noop);
vi.mock("$main/tabs/DevTools.svelte", noop);
vi.mock("$main/tabs/IdentityPreview.svelte", noop);

afterEach(() => {
	clearRequestedDialog();
	resetNavigation();
});

it.each(["network", "live"] as const)(
	"does not pull the operator back to Settings after choosing %s before the helper resolves",
	async (destination) => {
		requestDialog("logs", { tab: "storage" });
		navigateToDestination(destination);
		await vi.dynamicImportSettled();
		expect(Object.keys(getCurrentNavigation())).toEqual([destination]);
		expect(getRequestedDialog()).toBeUndefined();
	},
);

// Leave Settings unmounted to hold the gap between route selection and consumption.
it.each([
	["tab", () => navigateToDestination("network")],
	["back", goBack],
	["reset", resetNavigation],
] as const)(
	"does not reopen abandoned Logs after %s and return",
	async (_, leave) => {
		requestDialog("logs", { tab: "storage" });
		await vi.dynamicImportSettled();
		expect(Object.keys(getCurrentNavigation())).toEqual(["settings"]);
		expect(getRequestedDialogContext()).toEqual({ tab: "storage" });
		leave();
		navigateToDestination("settings");
		expect(getRequestedDialog()).toBeUndefined();
		expect(getRequestedDialogContext()).toBeUndefined();
	},
);

it("keeps the request when entering Settings and retrying without leaving", async () => {
	requestDialog("logs", { tab: "storage" });
	await vi.dynamicImportSettled();
	setNavigationError("offline");
	setNavigationError(null);
	navigateToDestination("settings");
	expect(getRequestedDialog()).toBe("logs");
	expect(getRequestedDialogContext()).toEqual({ tab: "storage" });
});
