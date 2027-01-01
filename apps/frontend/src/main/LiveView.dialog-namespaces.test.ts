// @vitest-environment jsdom
import { ensureNamespace } from "@ceraui/i18n/svelte";
import { fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import {
	destroyStreamingOptimism,
	getStreamingAttemptGeneration,
	revertStreamingOptimismFailure,
} from "$lib/rpc/streaming-optimism.svelte";
import { recordStartRetry } from "$lib/streaming/start-failure-presentation.svelte";
import { streamLifecycleFixture as device } from "../tests/fixtures/reactive-stream-lifecycle.svelte";
import {
	deferred,
	installJsdomShims,
} from "../tests/fixtures/real-cockpit-harness";
import { en } from "../tests/helpers/catalog";
import LiveView from "./LiveView.svelte";
import LayoutToastHost from "./layout/LayoutToastHost.svelte";

// Component setup registers all messages. Hold the cold namespace boundary
// separately so a fast dialog import cannot mask a missing await.
vi.mock("@ceraui/i18n/svelte", async (original) => ({
	...(await original<typeof import("@ceraui/i18n/svelte")>()),
	ensureNamespace: vi.fn(),
}));
vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));
vi.mock("$lib/rpc/subscriptions.svelte", async (original) =>
	(await import("../tests/fixtures/real-cockpit-harness")).subscriptionsMock(
		await original<typeof import("$lib/rpc/subscriptions.svelte")>(),
		vi.fn(),
	),
);
vi.mock(
	"$lib/components/preview/PreviewCanvas.svelte",
	() => import("../tests/fixtures/Noop.svelte"),
);

afterEach(() => {
	destroyStreamingOptimism();
	device.reset();
	vi.clearAllMocks();
});

it.each(["server", "power"])(
	"#996 cold Live waits for advanced before mounting %s",
	async (dialog) => {
		installJsdomShims(vi.fn());
		device.lifecycle = "idle";
		const advanced = deferred<void>();
		vi.mocked(ensureNamespace).mockImplementation(() => advanced.promise);
		render(LayoutToastHost);
		render(LiveView);
		expect(ensureNamespace).not.toHaveBeenCalled();

		if (dialog === "server") {
			await fireEvent.click(screen.getByTestId("open-server-dialog"));
		} else {
			recordStartRetry(getStreamingAttemptGeneration());
			flushSync(() =>
				revertStreamingOptimismFailure({
					attemptId: "repeat",
					class: "engine_unavailable",
					phase: "connect",
					retriable: true,
				}),
			);
			await fireEvent.click(
				screen.getByRole("button", {
					name: en.live.startFailure.action.restartBox,
				}),
			);
		}

		const name =
			dialog === "server"
				? en.settings.receiverServer
				: en.settings.index.power;
		await vi.dynamicImportSettled();
		expect(ensureNamespace).toHaveBeenCalledWith("advanced");
		expect(screen.queryByRole("dialog", { name })).toBeNull();
		advanced.resolve();
		expect(await screen.findByRole("dialog", { name })).toBeDefined();
	},
);
