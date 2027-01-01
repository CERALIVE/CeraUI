// @vitest-environment jsdom
import { m } from "@ceraui/i18n/svelte";
import type {
	RelayValidateOutput,
	StreamingSetConfigOutput,
} from "@ceraui/rpc/schemas";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	destroyDirtyRegistry,
	isPending,
} from "$lib/rpc/dirty-registry.svelte";
import { getConfig, resetState } from "$lib/rpc/subscriptions.svelte";
import { ingest } from "../../tests/harness/device-loop";
import ServerDialog from "./ServerDialog.svelte";

const { validate, setConfig } = vi.hoisted(() => ({
	validate: vi.fn<() => Promise<RelayValidateOutput>>(),
	setConfig: vi.fn<() => Promise<StreamingSetConfigOutput>>(),
}));
vi.mock("$lib/rpc", () => ({
	rpc: { relay: { validate }, streaming: { setConfig } },
}));
vi.mock("svelte-sonner", () => ({
	toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock(
	"./CloudRemoteDialog.svelte",
	() => import("../../tests/fixtures/Noop.svelte"),
);

afterEach(() => {
	cleanup();
	resetState();
	destroyDirtyRegistry();
	vi.resetAllMocks();
});

const save = () =>
	screen.getByRole<HTMLButtonElement>("button", { name: "Save" });
const address = () =>
	screen.getByLabelText<HTMLInputElement>(m["settings.srtlaServerAddress"]());
const edit = (value: string) =>
	fireEvent.input(address(), { target: { value } });
// The sheet can remain mounted during its exit transition.
const isOpen = () => screen.queryByRole("dialog")?.dataset.state === "open";

async function openReceiver() {
	ingest("config", { srtla_addr: "initial.example", srtla_port: 5000 });
	const onSaved = vi.fn();
	const { rerender } = render(ServerDialog, { props: { open: true, onSaved } });
	expect(isOpen()).toBe(true);
	await edit("a.example");
	return {
		onSaved,
		async reopen() {
			await rerender({ open: false });
			expect(isOpen()).toBe(false);
			await rerender({ open: true });
			expect(isOpen()).toBe(true);
			expect(address().value).toBe("initial.example");
			await edit("a.example");
		},
	};
}

async function settle<T>(reply: PromiseWithResolvers<T>, outcome: T | Error) {
	if (outcome instanceof Error) reply.reject(outcome);
	else reply.resolve(outcome);
	await Promise.allSettled([reply.promise]);
	await tick();
}

async function checkEndpoint() {
	const reply = Promise.withResolvers<RelayValidateOutput>();
	validate.mockReturnValueOnce(reply.promise);
	await fireEvent.click(screen.getByRole("button", { name: "Validate" }));
	expect(screen.getByTestId("validate-stages")).toBeTruthy();
	expect(save().disabled).toBe(true);
	return reply;
}

function verdict() {
	return {
		status: screen.queryByRole("status")?.textContent?.trim(),
		alert: screen.queryByRole("alert")?.textContent?.trim(),
		stages: Boolean(screen.queryByTestId("validate-stages")),
		saveDisabled: save().disabled,
	};
}

const idle = { stages: false, saveDisabled: false };
const pass = { valid: true, stage: "probe" } as const;
const fail = { valid: false, stage: "dns", reason: "Unknown host" } as const;

describe("Custom receiver validation", () => {
	it.each([
		{ older: fail, newer: pass },
		{ older: new Error("Offline"), newer: pass },
		{ older: pass, newer: fail },
	])("keeps $newer when $older arrives last", async ({ older, newer }) => {
		await openReceiver();
		const a = await checkEndpoint();
		await edit("b.example");
		expect(verdict()).toEqual(idle);
		const b = await checkEndpoint();
		await settle(b, newer);
		const expected = newer.valid
			? {
					stages: true,
					status: m["settings.validationPassed"](),
					saveDisabled: false,
				}
			: {
					stages: true,
					alert: `${m["settings.validationFailed"]()} (dns): Unknown host`,
					saveDisabled: true,
				};
		expect(verdict()).toEqual(expected);
		await settle(a, older);
		expect(address().value).toBe("b.example");
		expect(verdict()).toEqual(expected);
	});

	it("keeps an edited draft idle without another Validate", async () => {
		await openReceiver();
		const a = await checkEndpoint();
		await edit("b.example");
		await settle(a, fail);
		expect(verdict()).toEqual(idle);
	});

	it("ignores a previous opening even for the same address", async () => {
		const dialog = await openReceiver();
		const a = await checkEndpoint();
		await dialog.reopen();
		await settle(a, pass);
		expect(verdict()).toEqual(idle);
	});
});

async function submit() {
	const reply = Promise.withResolvers<StreamingSetConfigOutput>();
	setConfig.mockReturnValueOnce(reply.promise);
	expect(save().disabled).toBe(false);
	await fireEvent.click(save());
	expect(setConfig.mock.results.at(-1)?.value).toBe(reply.promise);
	expect(isPending("srtla_addr")).toBe(true);
	return reply;
}

const refused = { success: false, error: "config_write_failed" };
const accepted = { success: true, applied: { srtla_addr: "a.example" } };
const remote = { srtla_addr: "other.example", srtla_port: 6000 };

describe("Custom receiver Save", () => {
	it.each([refused, new Error("Disconnected")])(
		"keeps the draft but accepts another tab's update after %o",
		async (failure) => {
			const { onSaved } = await openReceiver();
			const port = screen.getByLabelText(m["settings.srtlaServerPort"]());
			await fireEvent.input(port, { target: { value: "5001" } });
			const reply = await submit();
			await settle(reply, failure);
			expect(onSaved).not.toHaveBeenCalled();
			expect(getConfig()?.srtla_addr).toBe("initial.example");
			const pending = [
				"srtla_addr",
				"srtla_port",
				"srt_latency",
				"srt_streamid",
				"relay_protocol",
				"selected_ingest_endpoint",
			].filter(isPending);
			ingest("config", remote);
			expect(address().value).toBe("a.example");
			expect(screen.getByDisplayValue("5001")).toBeTruthy();
			expect(save().disabled).toBe(false);
			expect({ pending, config: getConfig() }).toMatchObject({
				pending: [],
				config: remote,
			});
		},
	);

	it.each([refused, accepted])(
		"an older %o cannot settle the reopened draft's same-value Save",
		async (outcome) => {
			const dialog = await openReceiver();
			const a = await submit();
			await dialog.reopen();
			const b = await submit();
			await settle(a, outcome);
			// Matching echoes can apply during B, but only B's reply can permit release.
			ingest("config", { srtla_addr: "a.example" });
			const pending = isPending("srtla_addr");
			ingest("config", remote);
			const shown = getConfig()?.srtla_addr;
			const open = isOpen();
			await settle(b, refused);
			expect({ pending, shown, open }).toEqual({
				pending: true,
				shown: "a.example",
				open: true,
			});
		},
	);

	it("protects a successful Save until the confirming echo", async () => {
		const { onSaved } = await openReceiver();
		const reply = await submit();
		await settle(reply, accepted);
		expect(onSaved).toHaveBeenCalledOnce();
		expect(isOpen()).toBe(false);
		ingest("config", remote);
		expect(isPending("srtla_addr")).toBe(true);
		expect(getConfig()?.srtla_addr).toBe("initial.example");
		ingest("config", { srtla_addr: "a.example" });
		expect(isPending("srtla_addr")).toBe(false);
		expect(getConfig()?.srtla_addr).toBe("a.example");
		ingest("config", remote);
		expect(getConfig()?.srtla_addr).toBe("other.example");
	});
});

const latency = () => screen.getByTestId("latency-value").textContent?.trim();
function moveSlider() {
	const slider = screen.getByRole<HTMLInputElement>("slider");
	expect(slider.disabled).toBe(false);
	return fireEvent.input(slider, { target: { value: "3000" } });
}

describe.each(["slider", "config push"])("Latency-only %s", (source) => {
	const endpoint = { srtla_addr: "a.example", srtla_port: 5000 };
	const checking = { stages: true, saveDisabled: true };
	const failed = {
		...checking,
		alert: `${m["settings.validationFailed"]()} (dns): Unknown host`,
	};

	it.each(["pending", "failed"])("keeps a %s endpoint check", async (phase) => {
		ingest("config", { ...endpoint, srt_latency: 2000 });
		render(ServerDialog, { props: { open: true } });
		expect(latency()).toBe("2 s");
		const reply = await checkEndpoint();
		if (phase === "failed") await settle(reply, fail);
		const expected = phase === "pending" ? checking : failed;
		expect(verdict()).toEqual(expected);

		if (source === "slider") await moveSlider();
		else ingest("config", { ...endpoint, srt_latency: 3000 });
		const changed = verdict();
		if (phase === "pending") await settle(reply, fail);

		expect(latency()).toBe("3 s");
		expect(address().value).toBe("a.example");
		expect(screen.getByDisplayValue("5000")).toBeTruthy();
		expect([changed, verdict()]).toEqual([expected, failed]);
	});
});

it("ignores an older Save clamp after a latency edit", async () => {
	const { onSaved } = await openReceiver();
	expect(latency()).toBe("2 s");
	const reply = await submit();
	await moveSlider();
	await settle(reply, { success: true, applied: { srt_latency: 4000 } });
	expect(onSaved).toHaveBeenCalledOnce();
	expect(isOpen()).toBe(true);
	expect(latency()).toBe("3 s");
	expect(screen.queryByTestId("latency-clamped")).toBeNull();
});
