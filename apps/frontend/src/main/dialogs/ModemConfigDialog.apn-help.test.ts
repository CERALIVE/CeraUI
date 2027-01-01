// @vitest-environment jsdom
/**
 * ModemConfigDialog: copied APN settings, optional APN help, and the SIM a
 * draft belongs to.
 *
 * Four promises are pinned here, against the rendered dialog and the requests
 * it sends:
 *
 *   - Settings the device copied from another SIM say so, only while the form
 *     still holds exactly those settings.
 *   - Help is read-only advice. Opening it costs one read, never a write, and a
 *     published example never reaches the form or shows a saved login.
 *   - A draft and a help answer belong to the SIM and modem they were opened
 *     for. After a swap neither may be applied to the new one.
 *   - A save answer belongs to one save. Answers may arrive late or out of order,
 *     and none of them discards text typed since.
 *
 * Broadcasts go through the real `mergeModemList`, because the frames that must
 * not disturb an open dialog are the partial ones it folds.
 */

import { resolveMessageKey } from "@ceraui/i18n/svelte";
import type {
	Modem,
	ModemApnHelpOutput,
	ModemConfigInput,
	ModemConfigOutput,
	ModemList,
} from "@ceraui/rpc/schemas";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/svelte";
import { tick } from "svelte";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { DESKTOP_CHROME_QUERY } from "$lib/layout";
import { MODEM_READ_BOUND_MS } from "$lib/modem/async-surface";
import {
	ASYNC_OP_TTL_MS,
	destroyAsyncOperations,
	initAsyncOperations,
	sweepOperations,
} from "$lib/rpc/async-operation.svelte";
import { mergeModemList } from "$lib/rpc/modem-list-merge";
import {
	installMediaQueries,
	type MediaQueryControl,
} from "../../tests/helpers/media-query";
import {
	publishModems,
	resetModemsFeed,
	setFeedConnected,
} from "../../tests/helpers/modem-feed.svelte";
import ModemConfigDialog from "./ModemConfigDialog.svelte";

const getApnHelp = vi.hoisted(() =>
	vi.fn<(input: { device: number }) => Promise<ModemApnHelpOutput>>(),
);
const configure = vi.hoisted(() =>
	vi.fn<(input: ModemConfigInput) => Promise<ModemConfigOutput>>(),
);

vi.mock("$lib/rpc", () => ({
	rpc: {
		modems: {
			getApnHelp,
			configure,
			getBands: vi.fn(async () => ({ success: false, error: "unsupported" })),
			getFccUnlock: vi.fn(async () => ({ success: false })),
			getUsbModeOptions: vi.fn(async () => ({ certified: [] })),
			scan: vi.fn(),
			setUsbMode: vi.fn(),
		},
	},
}));

vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const feed = await import("../../tests/helpers/modem-feed.svelte");
	return {
		getModems: feed.getModemsFeed,
		getConfig: () => ({}),
		getStatus: () => ({}),
		getIsConnected: feed.isFeedConnected,
	};
});

vi.mock("svelte-sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn() },
}));

const SIM_A = "8900000000000000001";
const SIM_B = "8900000000000000002";
const SAVED_LOGIN = { username: "saved-user", password: "saved-secret" };

const EXAMPLE: ModemApnHelpOutput = {
	kind: "example",
	apn: "web",
	providerUsername: "published-user",
	providerPassword: "published-pass",
	plan: "postpaid",
};

type WireModemConfig = NonNullable<Modem["config"]>;

function modem(
	config: Partial<WireModemConfig> = {},
	overrides: Partial<Modem> = {},
): Modem {
	return {
		ifname: "wwan0",
		name: "Quectel RM520N-GL",
		network_type: { supported: ["4g"], active: "4g" },
		device_class: "usb",
		no_sim: false,
		sim_presence: "present",
		iccid: SIM_A,
		stable_key: "platform-usb-1:2",
		status: {
			connection: "connected",
			network_type: "4g",
			signal: 72,
			roaming: false,
		},
		config: {
			apn: "internet",
			...SAVED_LOGIN,
			roaming: false,
			network: "",
			autoconfig: false,
			autoconfig_supported: true,
			...config,
		},
		...overrides,
	};
}

function applied(input: ModemConfigInput): ModemConfigOutput {
	return {
		success: true,
		applied: {
			device: input.device,
			network_type: input.network_type,
			roaming: input.roaming ?? false,
			network: input.network ?? "",
			autoconfig: input.autoconfig ?? false,
			apn: input.apn,
			username: input.username,
			password: input.password,
		},
	};
}

function mount(value: Modem = modem(), id = "7") {
	let roster: ModemList = mergeModemList(undefined, { [id]: value });
	publishModems(roster);
	const view = render(ModemConfigDialog, {
		props: { open: true, modem: roster[id] as Modem, deviceId: id },
	});
	return {
		...view,
		/** One broadcast: full descriptors replace, status-only frames merge. */
		async broadcast(frame: Partial<Modem>) {
			roster = mergeModemList(roster, { [id]: frame as Modem });
			publishModems(roster);
			await view.rerender({ modem: roster[id] as Modem });
		},
		async close() {
			await view.rerender({ open: false });
		},
		async reopen(next: Partial<{ modem: Modem; deviceId: string }> = {}) {
			await view.rerender({ open: true, ...next });
		},
	};
}

const byId = (testid: string) => screen.queryByTestId(testid);
const helpToggle = () => screen.getByTestId("modem-apn-help-toggle");
const example = () => byId("modem-apn-help-example");
const status = () => byId("modem-apn-help-status")?.textContent?.trim();
const copiedNotice = () => byId("modem-apn-copied");
const identityNotice = () => byId("modem-identity-changed");
/** A dialog that is closing stays in the DOM for a moment, marked `closed`. */
const dialogState = () =>
	screen.queryByRole("dialog")?.getAttribute("data-state");
const apnInput = () => document.getElementById("modem-apn") as HTMLInputElement;
const field = (key: string) =>
	screen.getByLabelText(resolveMessageKey(key)) as HTMLInputElement;
const usernameInput = () => field("network.modem.username");
const passwordInput = () => field("network.modem.password");
const autoApnSwitch = () =>
	screen.getByRole("switch", {
		name: resolveMessageKey("network.modem.autoapn"),
	});
const saveButton = () =>
	screen.getByRole("button", {
		name: resolveMessageKey("network.modem.save"),
	}) as HTMLButtonElement;

async function type(input: HTMLInputElement, value: string) {
	await fireEvent.input(input, { target: { value } });
}

/** Drain every settled promise, then the effects they trigger. */
async function settle() {
	await new Promise<void>((done) => setImmediate(done));
	await tick();
}

/** Hold the next save open; the returned handle answers it. */
function holdSave() {
	const reply = Promise.withResolvers<ModemConfigOutput>();
	configure.mockReturnValueOnce(reply.promise);
	return reply;
}

function holdHelp() {
	const reply = Promise.withResolvers<ModemApnHelpOutput>();
	getApnHelp.mockReturnValueOnce(reply.promise);
	return reply;
}

async function save(apn: string) {
	await type(apnInput(), apn);
	await fireEvent.click(saveButton());
}

const sent = (index: number) =>
	configure.mock.calls[index]?.[0] as ModemConfigInput;

/** The save has waited past its limit. Its request is still unanswered. */
async function outliveSave() {
	sweepOperations(Date.now() + ASYNC_OP_TTL_MS + 1);
	await settle();
}

async function cancel(view: ReturnType<typeof mount>) {
	await fireEvent.click(
		screen.getByRole("button", { name: resolveMessageKey("dialogs.cancel") }),
	);
	expect(dialogState()).not.toBe("open");
	await view.close();
}

beforeAll(() => {
	// jsdom has no Web Animations. Svelte unmounts a block that slides out only
	// once `onfinish` fires, so the stand-in ends every animation at once.
	Element.prototype.animate = () => {
		const animation: Partial<Animation> = {
			cancel: () => {
				animation.onfinish = null;
			},
		};
		queueMicrotask(() =>
			animation.onfinish?.call(
				animation as Animation,
				new Event("finish") as AnimationPlaybackEvent,
			),
		);
		return animation as Animation;
	};
});

beforeEach(() => {
	resetModemsFeed();
	destroyAsyncOperations();
	// As at app start. A store first created while the dialog renders is not
	// tracked by it, and Save would never show as pending.
	initAsyncOperations();
	getApnHelp.mockReset();
	getApnHelp.mockResolvedValue(EXAMPLE);
	configure.mockReset();
	configure.mockImplementation(async (input) => applied(input));
});

afterEach(() => {
	vi.useRealTimers();
	cleanup();
	destroyAsyncOperations();
});

describe("settings copied from another SIM", () => {
	const copied = () => modem({ apn_copied: true });

	it("say so beside the APN, with nothing to click and nothing sent", () => {
		mount(copied());

		expect(copiedNotice()).not.toBeNull();
		expect(copiedNotice()?.textContent?.trim()).toBe(
			resolveMessageKey("network.modem.apnCopied"),
		);
		expect(apnInput().getAttribute("aria-describedby")).toBe(
			copiedNotice()?.id,
		);
		expect(passwordInput().type).toBe("password");
		expect(getApnHelp).not.toHaveBeenCalled();
		expect(configure).not.toHaveBeenCalled();
	});

	it("say nothing without the device's own evidence", () => {
		mount();

		expect(copiedNotice()).toBeNull();
		expect(apnInput().hasAttribute("aria-describedby")).toBe(false);
	});

	it.each([
		["APN", apnInput, "internet"],
		["username", usernameInput, SAVED_LOGIN.username],
		["password", passwordInput, SAVED_LOGIN.password],
	] as const)(
		"stop saying so while the %s differs",
		async (_name, input, saved) => {
			mount(copied());
			expect(copiedNotice()).not.toBeNull();

			await type(input(), `${saved}-edited`);
			expect(copiedNotice()).toBeNull();

			await type(input(), saved);
			expect(copiedNotice()).not.toBeNull();
		},
	);

	it("stop saying so when the device withdraws its evidence, not on a status frame", async () => {
		const view = mount(copied());

		await view.broadcast({
			status: {
				connection: "searching",
				network_type: "",
				signal: 9,
				roaming: false,
			},
		});
		expect(copiedNotice()).not.toBeNull();

		await view.broadcast(modem());
		expect(copiedNotice()).toBeNull();
	});

	it("give way to Automatic APN with one switch and one Save", async () => {
		const view = mount(copied());
		expect(byId("modem-autoapn-clears-manual")).toBeNull();

		await fireEvent.click(autoApnSwitch());
		await settle();

		expect(apnInput()).toBeNull();
		expect(copiedNotice()).toBeNull();
		expect(byId("modem-autoapn-clears-manual")).not.toBeNull();
		expect(configure).not.toHaveBeenCalled();

		await fireEvent.click(saveButton());
		await fireEvent.click(saveButton());

		await settle();
		expect(saveButton().disabled).toBe(true);
		expect(configure).toHaveBeenCalledTimes(1);
		expect(configure.mock.calls[0]?.[0]).toMatchObject({
			device: "7",
			autoconfig: true,
			roaming: false,
			network: "",
		});

		// The old manual settings are not proof; the device's own echo is.
		expect(dialogState()).toBe("open");
		await view.broadcast(
			modem({ apn: "", username: "", password: "", autoconfig: true }),
		);
		await settle();
		expect(dialogState()).not.toBe("open");
	});

	it("stay on screen with the reason when the device refuses the switch", async () => {
		configure.mockResolvedValue({ success: false, error: "write_failed" });
		mount(copied());
		await fireEvent.click(autoApnSwitch());

		await fireEvent.click(saveButton());
		await settle();

		expect(dialogState()).toBe("open");
		expect(byId("modem-save-refused")?.getAttribute("data-refusal")).toBe(
			"write_failed",
		);
	});

	it("send one request when Save is clicked twice on unchanged settings", async () => {
		mount(copied());
		const save = saveButton();

		await fireEvent.click(save);
		await fireEvent.click(save);
		await settle();

		expect(configure).toHaveBeenCalledTimes(1);
	});

	it("promise no clearing where Automatic APN has nothing to clear", () => {
		mount(modem({ apn: "", username: "", password: "", autoconfig: true }));

		expect(byId("modem-autoapn-clears-manual")).toBeNull();
	});
});

describe("where help is offered", () => {
	it.each([
		["manual settings on a connected modem", modem()],
		["Automatic APN", modem({ apn: "", autoconfig: true })],
		[
			"a modem still searching",
			modem(
				{},
				{
					status: {
						connection: "searching",
						network_type: "",
						signal: 0,
						roaming: false,
					},
				},
			),
		],
		["a SIM with no saved profile yet", modem({}, { config: undefined })],
		[
			"an older descriptor without a device class",
			modem({}, { device_class: undefined }),
		],
	])("is offered, closed and without a request, for %s", (_name, value) => {
		mount(value);

		expect(byId("modem-apn-help-toggle")).not.toBeNull();
		expect(helpToggle().getAttribute("aria-expanded")).toBe("false");
		expect(helpToggle().textContent?.trim()).toBe(
			resolveMessageKey("network.modem.apnHelp.title"),
		);
		expect(getApnHelp).not.toHaveBeenCalled();
	});

	it.each([
		[
			"no SIM",
			modem({}, { no_sim: true, sim_presence: "absent", iccid: undefined }),
		],
		[
			"a SIM waiting for its PIN",
			modem({}, { sim_lock: { required: "sim-pin" } }),
		],
		[
			"a transport this build does not manage",
			modem({}, { device_class: "future-bus" as Modem["device_class"] }),
		],
		["a router dongle", modem({}, { device_class: "router-ethernet" })],
	] as Array<[string, Modem]>)(
		"keeps the existing guidance for %s",
		(_name, value) => {
			mount(value);

			expect(byId("modem-advanced-toggle")).not.toBeNull();
			expect(byId("modem-apn-help-toggle")).toBeNull();
		},
	);

	it("sits after Automatic APN and before Advanced, one tap deep", () => {
		mount();
		const follows = (a: Element, b: Element) =>
			Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

		expect(byId("modem-apn-help-toggle")).not.toBeNull();
		expect(follows(autoApnSwitch(), helpToggle())).toBe(true);
		expect(
			follows(helpToggle(), screen.getByTestId("modem-advanced-toggle")),
		).toBe(true);
		expect(
			screen.getByTestId("modem-advanced-body").contains(helpToggle()),
		).toBe(false);
	});
});

describe("what help says", () => {
	const steps = () =>
		[
			...document.querySelectorAll("[data-testid='modem-apn-help-steps'] li"),
		].map((item) => item.textContent?.trim());
	const ask = () => resolveMessageKey("network.modem.apnHelp.stepAsk");
	const turnOff = () =>
		resolveMessageKey("network.modem.apnHelp.stepTurnOffAuto");
	const enter = () => resolveMessageKey("network.modem.apnHelp.stepEnter");

	it("tells an Automatic APN user to switch it off first", async () => {
		mount(modem({ apn: "", username: "", password: "", autoconfig: true }));
		await fireEvent.click(helpToggle());

		expect(steps()).toEqual([ask(), turnOff(), enter()]);
	});

	it.each([
		["it is already off", modem()],
		[
			"the device cannot use it",
			modem({ autoconfig: true, autoconfig_supported: false }),
		],
	])("skips that step when %s", async (_name, value) => {
		mount(value);
		await fireEvent.click(helpToggle());

		expect(steps()).toEqual([ask(), enter()]);
	});

	it("shows the published example beside unchanged form values", async () => {
		mount();
		await fireEvent.click(helpToggle());
		await settle();

		expect(getApnHelp.mock.calls).toEqual([[{ device: 7 }]]);
		expect(status()).toBe(
			resolveMessageKey("network.modem.apnHelp.exampleTitle"),
		);
		const shown = within(screen.getByTestId("modem-apn-help-example"));
		expect(shown.getByTestId("modem-apn-help-apn").textContent).toBe("web");
		expect(shown.getByTestId("modem-apn-help-username").textContent).toBe(
			"published-user",
		);
		expect(shown.getByTestId("modem-apn-help-password").textContent).toBe(
			"published-pass",
		);
		expect(shown.getByTestId("modem-apn-help-plan").textContent?.trim()).toBe(
			resolveMessageKey("network.modem.apnHelp.plan.postpaid"),
		);
		expect(byId("modem-apn-help-missing-login")).toBeNull();
		expect(apnInput().value).toBe("internet");
		expect(usernameInput().value).toBe(SAVED_LOGIN.username);
		expect(passwordInput().value).toBe(SAVED_LOGIN.password);
		expect(configure).not.toHaveBeenCalled();
	});

	it("never fills a field the database does not list from the saved profile", async () => {
		getApnHelp.mockResolvedValue({
			kind: "example",
			apn: "web",
			plan: "unspecified",
		});
		mount();
		await fireEvent.click(helpToggle());
		await settle();

		expect(example()).not.toBeNull();
		expect(byId("modem-apn-help-username")).toBeNull();
		expect(byId("modem-apn-help-password")).toBeNull();
		expect(byId("modem-apn-help-plan")).toBeNull();
		expect(byId("modem-apn-help-missing-login")).not.toBeNull();
		expect(example()?.textContent).not.toContain(SAVED_LOGIN.username);
		expect(example()?.textContent).not.toContain(SAVED_LOGIN.password);
	});

	it("shows published text as text, isolated from the page direction", async () => {
		const hostile = "<img src=x onerror=alert(1)>";
		getApnHelp.mockResolvedValue({
			kind: "example",
			apn: "web",
			providerUsername: hostile,
			plan: "both",
		});
		mount();
		await fireEvent.click(helpToggle());
		await settle();

		const value = screen.getByTestId("modem-apn-help-username");
		expect(value.textContent).toBe(hostile);
		expect(value.childElementCount).toBe(0);
		expect(value.tagName).toBe("BDI");
		expect(value.getAttribute("dir")).toBe("ltr");
		expect(document.querySelector("img[src='x']")).toBeNull();
	});

	it("keeps the guidance, quietly, when there is no example to show", async () => {
		const answers: Array<() => Promise<ModemApnHelpOutput>> = [
			() => Promise.resolve({ kind: "unavailable" }),
			// An older backend has no such route.
			() => Promise.reject(new Error("No procedure matched")),
		];
		for (const answer of answers) {
			getApnHelp.mockImplementationOnce(answer);
			mount();
			await fireEvent.click(helpToggle());
			await settle();

			expect(status()).toBe(resolveMessageKey("network.modem.apnHelp.none"));
			expect(steps()).toEqual([ask(), enter()]);
			expect(example()).toBeNull();
			expect(
				screen.getByTestId("modem-apn-help").querySelector("[role='alert']"),
			).toBeNull();
			expect(saveButton().disabled).toBe(false);
			cleanup();
		}
	});

	it("gives up on a silent device without holding the guidance back", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		getApnHelp.mockReturnValue(new Promise(() => undefined));
		mount();
		await fireEvent.click(helpToggle());

		expect(steps()).toEqual([ask(), enter()]);
		expect(status()).toBe(resolveMessageKey("network.modem.apnHelp.looking"));

		vi.advanceTimersByTime(MODEM_READ_BOUND_MS);
		await settle();

		expect(status()).toBe(resolveMessageKey("network.modem.apnHelp.none"));
		expect(getApnHelp).toHaveBeenCalledTimes(1);
	});

	it.each([
		["the SIM was never identified", { iccid: undefined }],
		["the slot could not be read", { sim_presence: "unknown" }],
	] as Array<[string, Partial<Modem>]>)(
		"asks for no example when %s",
		async (_name, overrides) => {
			mount(modem({}, overrides));
			await fireEvent.click(helpToggle());
			await settle();

			expect(getApnHelp).not.toHaveBeenCalled();
			expect(status()).toBe(resolveMessageKey("network.modem.apnHelp.none"));
			expect(steps()).toEqual([ask(), enter()]);
		},
	);

	it("announces politely through a region that exists before it speaks", async () => {
		mount();
		const region = byId("modem-apn-help-status");

		expect(region).not.toBeNull();
		expect(region?.getAttribute("role")).toBe("status");
		expect(region?.getAttribute("aria-live")).toBe("polite");
		expect(status()).toBe("");

		await fireEvent.click(helpToggle());
		await settle();
		expect(byId("modem-apn-help-status")).toBe(region);
		expect(status()).not.toBe("");
	});
});

describe("help costs one read per opening", () => {
	it("does not read again for status or full broadcasts, or when the link moves", async () => {
		const view = mount();
		await fireEvent.click(helpToggle());
		await settle();

		await view.broadcast({
			status: {
				connection: "searching",
				network_type: "",
				signal: 12,
				roaming: false,
			},
		});
		await view.broadcast(modem({}, { name: "Quectel" }));
		await settle();

		expect(getApnHelp).toHaveBeenCalledTimes(1);
		expect(example()).not.toBeNull();
		expect(identityNotice()).toBeNull();
	});

	it("drops an answer that arrives after a double click closed it", async () => {
		const reply = Promise.withResolvers<ModemApnHelpOutput>();
		getApnHelp.mockReturnValueOnce(reply.promise);
		mount();

		await fireEvent.click(helpToggle());
		await fireEvent.click(helpToggle());
		expect(helpToggle().getAttribute("aria-expanded")).toBe("false");
		reply.resolve({ ...EXAMPLE, apn: "stale" });
		await settle();
		expect(example()).toBeNull();
		expect(getApnHelp).toHaveBeenCalledTimes(1);

		await fireEvent.click(helpToggle());
		await settle();
		expect(getApnHelp).toHaveBeenCalledTimes(2);
		expect(screen.getByTestId("modem-apn-help-apn").textContent).toBe("web");
	});

	it("clears on a dropped control channel and ignores the late answer", async () => {
		const reply = Promise.withResolvers<ModemApnHelpOutput>();
		mount();
		await fireEvent.click(helpToggle());
		await settle();
		expect(example()).not.toBeNull();

		setFeedConnected(false);
		await settle();
		expect(example()).toBeNull();

		await fireEvent.click(helpToggle());
		await fireEvent.click(helpToggle());
		await settle();
		expect(getApnHelp).toHaveBeenCalledTimes(1);

		setFeedConnected(true);
		getApnHelp.mockReturnValueOnce(reply.promise);
		await fireEvent.click(helpToggle());
		await fireEvent.click(helpToggle());
		expect(getApnHelp).toHaveBeenCalledTimes(2);
		setFeedConnected(false);
		await settle();
		setFeedConnected(true);
		reply.resolve(EXAMPLE);
		await settle();
		expect(example()).toBeNull();
		expect(status()).toBe(
			resolveMessageKey("network.modem.apnHelp.connectionLost"),
		);
	});

	it("starts closed and empty when the dialog is cancelled and reopened", async () => {
		const reply = Promise.withResolvers<ModemApnHelpOutput>();
		getApnHelp.mockReturnValueOnce(reply.promise);
		const view = mount();
		await fireEvent.click(helpToggle());
		await type(apnInput(), "typed.apn");

		await fireEvent.click(
			screen.getByRole("button", { name: resolveMessageKey("dialogs.cancel") }),
		);
		await view.close();
		await view.reopen();
		reply.resolve(EXAMPLE);
		await settle();

		expect(helpToggle().getAttribute("aria-expanded")).toBe("false");
		expect(example()).toBeNull();
		expect(status()).toBe("");
		expect(apnInput().value).toBe("internet");
		expect(configure).not.toHaveBeenCalled();
	});
});

describe("help while the device cannot be reached", () => {
	const lost = () => resolveMessageKey("network.modem.apnHelp.connectionLost");

	it.each([
		["an example on screen", undefined],
		["a request still waiting", holdHelp],
	])(
		"blames the lost connection, not the SIM, over %s",
		async (_name, hold) => {
			hold?.();
			mount();
			await fireEvent.click(helpToggle());
			await settle();

			setFeedConnected(false);
			await settle();
			expect(example()).toBeNull();
			expect(status()).toBe(lost());

			await fireEvent.click(helpToggle());
			await fireEvent.click(helpToggle());
			await settle();
			expect(status()).toBe(lost());
			expect(getApnHelp).toHaveBeenCalledTimes(1);

			setFeedConnected(true);
			await settle();
			expect(status()).toBe(lost());
			await fireEvent.click(helpToggle());
			await fireEvent.click(helpToggle());
			await settle();
			expect(status()).toBe(
				resolveMessageKey("network.modem.apnHelp.exampleTitle"),
			);
		},
	);
});

describe("turning a phone rebuilds the dialog in its other form", () => {
	let media: MediaQueryControl;
	const turn = async (sideways: boolean) => {
		media.set((query) => sideways && query === DESKTOP_CHROME_QUERY);
		await settle();
	};

	beforeEach(() => {
		media = installMediaQueries(() => false);
	});
	afterEach(() => media.restore());

	it("keeps open help open with its example, both ways", async () => {
		mount();
		const upright = screen.getByRole("dialog");
		await type(apnInput(), "typed.apn");
		await fireEvent.click(helpToggle());
		await settle();

		for (const sideways of [true, false]) {
			await turn(sideways);
			expect(helpToggle().getAttribute("aria-expanded")).toBe("true");
			expect(byId("modem-apn-help-apn")?.textContent).toBe("web");
			expect(apnInput().value).toBe("typed.apn");
		}
		expect(upright.isConnected).toBe(false);
		expect(configure).not.toHaveBeenCalled();
	});

	it("finds an example the device had not answered yet", async () => {
		const reply = holdHelp();
		mount();
		await fireEvent.click(helpToggle());
		await turn(true);
		reply.resolve({ ...EXAMPLE, apn: "stale" });
		await settle();

		expect(byId("modem-apn-help-apn")?.textContent).toBe("web");
	});

	it("keeps closed help closed, and asks for nothing", async () => {
		mount();
		await turn(true);

		expect(helpToggle().getAttribute("aria-expanded")).toBe("false");
		expect(getApnHelp).not.toHaveBeenCalled();
	});

	it("still closes help with the dialog", async () => {
		const view = mount();
		await fireEvent.click(helpToggle());
		await turn(true);
		await cancel(view);
		await view.reopen();
		await settle();

		expect(helpToggle().getAttribute("aria-expanded")).toBe("false");
		expect(status()).toBe("");
		expect(getApnHelp).toHaveBeenCalledTimes(2);
	});
});

describe("a draft and its help belong to one SIM in one modem", () => {
	describe.each([
		["another SIM", { iccid: SIM_B }],
		["a SIM the modem stopped identifying", { iccid: undefined }],
		["another modem in the port", { stable_key: "platform-usb-1:3" }],
		["a modem that lost its port identity", { stable_key: undefined }],
		["another interface", { ifname: "wwan1" }],
	] as Array<[string, Partial<Modem>]>)(
		"after a change to %s",
		(_name, swap) => {
			it("does not save the old draft, and does not erase it either", async () => {
				const view = mount();
				await type(apnInput(), "typed.for.sim.a");

				await view.broadcast(modem({ apn: "other" }, swap));
				await fireEvent.click(saveButton());

				expect(configure).not.toHaveBeenCalled();
				expect(saveButton().disabled).toBe(true);
				expect(identityNotice()).not.toBeNull();
				expect(apnInput().value).toBe("typed.for.sim.a");
			});

			it("stops promising what the old draft would have saved", async () => {
				const view = mount();
				await fireEvent.click(autoApnSwitch());
				expect(byId("modem-autoapn-clears-manual")).not.toBeNull();

				await view.broadcast(modem({}, swap));
				expect(byId("modem-autoapn-clears-manual")).toBeNull();
			});

			it("withdraws the example and ignores the late one", async () => {
				const view = mount();
				await fireEvent.click(helpToggle());
				await settle();
				expect(example()).not.toBeNull();
				const reply = Promise.withResolvers<ModemApnHelpOutput>();
				getApnHelp.mockReturnValueOnce(reply.promise);
				await fireEvent.click(helpToggle());
				await fireEvent.click(helpToggle());

				await view.broadcast(modem({}, swap));
				reply.resolve(EXAMPLE);
				await settle();

				expect(example()).toBeNull();
				expect(getApnHelp).toHaveBeenCalledTimes(2);
			});
		},
	);

	it("stays retired when the first SIM comes back, until it is reopened", async () => {
		const reply = Promise.withResolvers<ModemApnHelpOutput>();
		getApnHelp.mockReturnValueOnce(reply.promise);
		const view = mount();
		await fireEvent.click(helpToggle());

		await view.broadcast(modem({}, { iccid: SIM_B }));
		await view.broadcast(modem());
		reply.resolve(EXAMPLE);
		await settle();
		expect(example()).toBeNull();
		expect(saveButton().disabled).toBe(true);

		await view.close();
		await view.reopen();
		expect(identityNotice()).toBeNull();
		expect(saveButton().disabled).toBe(false);
		expect(helpToggle().getAttribute("aria-expanded")).toBe("false");
	});

	it("does not call a fact learned later a swap, but holds on to it", async () => {
		const view = mount(modem({}, { stable_key: undefined, iccid: undefined }));

		await view.broadcast(modem());
		await fireEvent.click(helpToggle());
		await settle();
		expect(identityNotice()).toBeNull();
		expect(example()).not.toBeNull();
		expect(saveButton().disabled).toBe(false);

		await view.broadcast(modem({}, { stable_key: "platform-usb-1:3" }));
		await settle();
		expect(identityNotice()).not.toBeNull();
		expect(example()).toBeNull();
	});

	it("leaves the no-SIM banner to explain a pulled SIM", async () => {
		const view = mount();
		await fireEvent.click(helpToggle());
		await settle();

		await view.broadcast(
			modem({}, { no_sim: true, sim_presence: "absent", iccid: undefined }),
		);

		expect(byId("modem-no-sim-banner")).not.toBeNull();
		expect(identityNotice()).toBeNull();
		expect(byId("modem-apn-help-toggle")).toBeNull();
		expect(saveButton().disabled).toBe(true);
	});

	it("keeps a late save answer off the new SIM's settings", async () => {
		const reply = Promise.withResolvers<ModemConfigOutput>();
		configure.mockReturnValueOnce(reply.promise);
		const view = mount();
		await type(apnInput(), "typed.for.sim.a");
		await fireEvent.click(saveButton());

		// The new SIM already stores exactly what was sent for the old one.
		await view.broadcast(modem({ apn: "typed.for.sim.a" }, { iccid: SIM_B }));
		reply.resolve({
			success: true,
			applied: {
				device: "7",
				network_type: "4g",
				roaming: false,
				network: "",
				autoconfig: false,
				apn: "applied.for.sim.a",
				...SAVED_LOGIN,
			},
		});
		await settle();

		expect(dialogState()).toBe("open");
		expect(apnInput().value).toBe("typed.for.sim.a");
		expect(identityNotice()).not.toBeNull();
		expect(byId("modem-save-unconfirmed")).toBeNull();
	});

	it("opens the new SIM's settings while the old save is still unanswered", async () => {
		const reply = Promise.withResolvers<ModemConfigOutput>();
		configure.mockReturnValueOnce(reply.promise);
		const view = mount();
		await type(apnInput(), "typed.for.sim.a");
		await fireEvent.click(saveButton());

		const simB = modem({ apn: "sim.b" }, { iccid: SIM_B });
		await view.broadcast(simB);
		await view.close();
		await view.reopen();
		expect(identityNotice()).toBeNull();
		expect(apnInput().value).toBe("sim.b");
		expect(saveButton().disabled).toBe(true);

		reply.resolve(applied(configure.mock.calls[0]?.[0] as ModemConfigInput));
		await settle();
		expect(apnInput().value).toBe("sim.b");
		expect(saveButton().disabled).toBe(false);
	});

	it("keeps a late save answer off the next modem's form", async () => {
		const reply = Promise.withResolvers<ModemConfigOutput>();
		configure.mockReturnValueOnce(reply.promise);
		const view = mount();
		await type(apnInput(), "for.modem.seven");
		await fireEvent.click(saveButton());

		await view.close();
		await view.reopen({
			deviceId: "8",
			modem: modem(
				{ apn: "modem.eight" },
				{ ifname: "wwan8", iccid: SIM_B, stable_key: "platform-usb-1:8" },
			),
		});
		expect(apnInput().value).toBe("modem.eight");
		reply.resolve(
			applied({ ...configure.mock.calls[0]?.[0] } as ModemConfigInput),
		);
		await settle();

		expect(apnInput().value).toBe("modem.eight");
		expect(saveButton().disabled).toBe(false);
	});

	it("keeps help open and the text typed when the device refuses a save", async () => {
		configure.mockResolvedValue({ success: false, error: "write_failed" });
		mount();
		await fireEvent.click(helpToggle());
		await settle();
		await type(apnInput(), "refused.apn");

		await fireEvent.click(saveButton());
		await settle();

		expect(byId("modem-save-refused")).not.toBeNull();
		expect(example()).not.toBeNull();
		expect(apnInput().value).toBe("refused.apn");
		expect(getApnHelp).toHaveBeenCalledTimes(1);
	});
});

/** Every way the wire says the slot is empty, or can no longer vouch for it. */
const REMOVALS: Array<[string, Modem]> = [
	[
		"an empty slot",
		modem(
			{},
			{
				no_sim: true,
				sim_presence: "absent",
				iccid: undefined,
				config: undefined,
			},
		),
	],
	[
		"an empty slot whose profile is still listed",
		modem({}, { no_sim: undefined, sim_presence: "absent", iccid: undefined }),
	],
	[
		"no SIM and no profile",
		modem(
			{},
			{
				no_sim: true,
				sim_presence: "unknown",
				iccid: undefined,
				config: undefined,
			},
		),
	],
];

describe("a SIM that was taken out ends the draft, identified or not", () => {
	describe.each([
		["an identified SIM", SIM_A],
		["a SIM the modem never identified", undefined],
	])("opened on %s", (_opened, iccid) => {
		it.each(
			REMOVALS.flatMap(([name, removed]) => [
				[name, "another SIM", removed, SIM_B] as const,
				[name, "a SIM it cannot identify", removed, undefined] as const,
			]),
		)(
			"%s, then %s: nothing is sent until reopened",
			async (_name, _next, removed, inserted) => {
				const view = mount(modem({}, { iccid }));
				await type(apnInput(), "old.apn");

				await view.broadcast(removed);
				await view.broadcast(
					modem({ apn: "different.apn" }, { iccid: inserted }),
				);
				await fireEvent.click(saveButton());
				await settle();

				expect(configure).not.toHaveBeenCalled();
				expect(saveButton().disabled).toBe(true);
				expect(identityNotice()).not.toBeNull();
				expect(apnInput().value).toBe("old.apn");

				await cancel(view);
				await view.reopen();
				expect(identityNotice()).toBeNull();
				expect(apnInput().value).toBe("different.apn");
				await fireEvent.click(saveButton());
				expect(sent(0).apn).toBe("different.apn");
			},
		);
	});

	it("does not offer an empty slot's blank form to the SIM that arrives", async () => {
		const view = mount(REMOVALS[0]?.[1]);
		await view.broadcast(modem());
		await fireEvent.click(saveButton());

		expect(configure).not.toHaveBeenCalled();
		expect(identityNotice()).not.toBeNull();
	});

	it("notices a swap that happened while the dialog was closed on a pending save", async () => {
		const reply = holdSave();
		const view = mount(modem({}, { iccid: undefined }));
		await save("for.the.old.sim");
		await cancel(view);

		await view.broadcast(REMOVALS[0]?.[1] as Modem);
		await view.broadcast(modem({ apn: "sim.b" }, { iccid: SIM_B }));
		await view.reopen();
		expect(apnInput().value).toBe("sim.b");
		expect(identityNotice()).toBeNull();

		reply.resolve(applied(sent(0)));
		await settle();
		expect(apnInput().value).toBe("sim.b");
		expect(dialogState()).toBe("open");
	});

	it.each([
		["an identified SIM", SIM_A],
		["a SIM the modem never identified", undefined],
	])(
		"keeps the draft of %s while the slot merely cannot be read",
		async (_name, iccid) => {
			const view = mount(modem({}, { iccid }));
			await type(apnInput(), "typed.apn");

			await view.broadcast(modem({}, { iccid, sim_presence: "unknown" }));
			await view.broadcast({
				status: {
					connection: "searching",
					network_type: "",
					signal: 0,
					roaming: false,
				},
			});
			await view.broadcast(modem({}, { iccid }));

			expect(identityNotice()).toBeNull();
			await fireEvent.click(saveButton());
			expect(sent(0).apn).toBe("typed.apn");
		},
	);
});

describe("a save answer belongs to the save that asked for it", () => {
	const REFUSED: ModemConfigOutput = { success: false, error: "write_failed" };

	it("ignores an outlived save once a newer one was refused", async () => {
		const first = holdSave();
		mount();
		await save("first");
		await outliveSave();
		expect(byId("modem-save-unconfirmed")).not.toBeNull();

		configure.mockResolvedValueOnce(REFUSED);
		await save("second");
		await settle();
		expect(byId("modem-save-refused")).not.toBeNull();

		first.resolve(applied(sent(0)));
		await settle();
		expect(apnInput().value).toBe("second");
		expect(byId("modem-save-refused")).not.toBeNull();
		expect(byId("modem-save-unconfirmed")).toBeNull();
		expect(dialogState()).toBe("open");
	});

	it.each([
		["receipt", (): ModemConfigOutput => applied(sent(0))],
		["refusal", () => REFUSED],
	] as Array<[string, () => ModemConfigOutput]>)(
		"ignores the %s of an outlived save while a newer one is pending",
		async (_name, answer) => {
			const first = holdSave();
			const second = holdSave();
			const view = mount();
			await save("first");
			await outliveSave();
			await save("second");

			first.resolve(answer());
			await settle();
			expect(apnInput().value).toBe("second");
			expect(saveButton().disabled).toBe(true);
			expect(byId("modem-save-refused")).toBeNull();

			// The device repeating the first settings is not the second's receipt.
			await view.broadcast(modem({ apn: "first" }));
			await settle();
			expect(dialogState()).toBe("open");

			second.resolve(applied(sent(1)));
			await settle();
			await view.broadcast(modem({ apn: "second" }));
			await settle();
			expect(dialogState()).not.toBe("open");
		},
	);

	it("adopts what the device stored when the form still holds what was sent", async () => {
		const reply = holdSave();
		const view = mount();
		await save("Internet ");

		reply.resolve({
			success: true,
			applied: { ...applied(sent(0)).applied, apn: "internet2" },
		} as ModemConfigOutput);
		await settle();
		expect(apnInput().value).toBe("internet2");
		expect(dialogState()).toBe("open");

		await view.broadcast(modem({ apn: "internet2" }));
		await settle();
		expect(dialogState()).not.toBe("open");
	});

	it("still adopts a late receipt when nothing newer replaced it", async () => {
		const reply = holdSave();
		mount();
		await save("typed.apn");
		await outliveSave();

		reply.resolve({
			success: true,
			applied: { ...applied(sent(0)).applied, apn: "stored.apn" },
		} as ModemConfigOutput);
		await settle();
		expect(apnInput().value).toBe("stored.apn");
		expect(byId("modem-save-unconfirmed")).not.toBeNull();
		expect(saveButton().disabled).toBe(false);
	});

	it.each([
		["apn", apnInput, "typed.while.pending"],
		["username", usernameInput, "typed-user"],
		["password", passwordInput, "typed-pass"],
	] as const)(
		"keeps an edited %s through the receipt and the echo of the save before it",
		async (name, input, text) => {
			const reply = holdSave();
			const view = mount();
			await save("sent.apn");
			await type(input(), text);

			reply.resolve(applied(sent(0)));
			await settle();
			expect(input().value).toBe(text);

			await view.broadcast(modem({ apn: "sent.apn" }));
			await settle();
			expect(dialogState()).toBe("open");
			expect(input().value).toBe(text);
			expect(saveButton().disabled).toBe(false);

			await fireEvent.click(saveButton());
			expect(configure).toHaveBeenCalledTimes(2);
			expect(sent(1)[name]).toBe(text);
		},
	);

	it("keeps an edit when the echo comes before the receipt", async () => {
		const reply = holdSave();
		const view = mount();
		await save("sent.apn");
		await type(apnInput(), "typed.while.pending");

		await view.broadcast(modem({ apn: "sent.apn" }));
		await settle();
		expect(dialogState()).toBe("open");

		reply.resolve(applied(sent(0)));
		await settle();
		expect(dialogState()).toBe("open");
		expect(apnInput().value).toBe("typed.while.pending");
		expect(byId("modem-save-unconfirmed")).toBeNull();
		expect(saveButton().disabled).toBe(false);
	});

	it("keeps an edit made while a save that gets refused was pending", async () => {
		const reply = holdSave();
		mount();
		await save("sent.apn");
		await type(apnInput(), "typed.while.pending");

		reply.resolve(REFUSED);
		await settle();
		expect(apnInput().value).toBe("typed.while.pending");
		expect(byId("modem-save-refused")).not.toBeNull();
	});

	it("does not keep the next SIM waiting on an answered save", async () => {
		const view = mount();
		await save("for.sim.a");
		await settle();
		expect(saveButton().disabled).toBe(true);

		await view.broadcast(modem({ apn: "sim.b" }, { iccid: SIM_B }));
		await cancel(view);
		await view.reopen();
		expect(apnInput().value).toBe("sim.b");
		expect(saveButton().disabled).toBe(false);
	});
});

describe("closing and reopening while a save is still pending", () => {
	async function reopenPending() {
		const help = holdHelp();
		const reply = holdSave();
		const view = mount();
		await fireEvent.click(helpToggle());
		await save("sent.apn");
		await type(apnInput(), "typed.then.cancelled");
		await cancel(view);
		await view.reopen();
		return { help, reply, view };
	}
	const expectHelpClosed = () => {
		expect(helpToggle().getAttribute("aria-expanded")).toBe("false");
		expect(status()).toBe("");
		expect(example()).toBeNull();
	};

	it("starts with help closed and drops the answer it was waiting for", async () => {
		const { help } = await reopenPending();
		expectHelpClosed();

		help.resolve({ ...EXAMPLE, apn: "stale" });
		await settle();
		expectHelpClosed();

		await fireEvent.click(helpToggle());
		await settle();
		expect(byId("modem-apn-help-apn")?.textContent).toBe("web");
		expect(getApnHelp).toHaveBeenCalledTimes(2);
		expect(configure).toHaveBeenCalledTimes(1);
	});

	it("drops an example that was already on screen", async () => {
		holdSave();
		const view = mount();
		await fireEvent.click(helpToggle());
		await settle();
		expect(example()).not.toBeNull();
		await save("sent.apn");

		await cancel(view);
		await view.reopen();
		expectHelpClosed();
	});

	it("shows what was sent, and closes on the device's confirmation", async () => {
		const { reply, view } = await reopenPending();
		expect(apnInput().value).toBe("sent.apn");
		expect(saveButton().disabled).toBe(true);

		reply.resolve(applied(sent(0)));
		await settle();
		await view.broadcast(modem({ apn: "sent.apn" }));
		await settle();
		expect(dialogState()).not.toBe("open");
	});

	it("shows a refusal, with the refused text still there", async () => {
		const { reply } = await reopenPending();

		reply.resolve({ success: false, error: "write_failed" });
		await settle();
		expect(byId("modem-save-refused")).not.toBeNull();
		expect(apnInput().value).toBe("sent.apn");
		expect(saveButton().disabled).toBe(false);
	});

	it("keeps what is typed after the reopen when the save goes unanswered", async () => {
		await reopenPending();
		await type(apnInput(), "typed.after.reopen");

		await outliveSave();
		expect(byId("modem-save-unconfirmed")).not.toBeNull();
		expect(apnInput().value).toBe("typed.after.reopen");
	});

	it.each([
		["reads the device again", undefined, "stored.meanwhile"],
		["keeps what was typed", "typed.apn", "typed.apn"],
	])(
		"%s once a save from an earlier visit to the page ends",
		async (_name, typed, expected) => {
			holdSave();
			const first = mount();
			await save("stored.meanwhile");
			first.unmount();

			const view = mount();
			expect(saveButton().disabled).toBe(true);
			if (typed) await type(apnInput(), typed);
			await view.broadcast(modem({ apn: "stored.meanwhile" }));
			await outliveSave();
			expect(apnInput().value).toBe(expected);
			expect(saveButton().disabled).toBe(false);
		},
	);

	it("does not bring back the old SIM's text on a second reopen", async () => {
		holdSave();
		const view = mount();
		await save("for.sim.a");
		await view.broadcast(modem({ apn: "sim.b" }, { iccid: SIM_B }));
		await cancel(view);
		await view.reopen();
		await type(apnInput(), "typed.then.cancelled");

		await cancel(view);
		await view.reopen();
		expect(apnInput().value).toBe("sim.b");
	});
});

describe("an example needs a confirmed SIM for as long as it is shown", () => {
	it.each([
		["the slot can no longer be read", { sim_presence: "unknown" }],
		[
			"the slot reports no SIM beside its old number",
			{ sim_presence: "absent" },
		],
	] as Array<[string, Partial<Modem>]>)(
		"withholds it when %s, before or after the answer",
		async (_name, unconfirmed) => {
			const reply = holdHelp();
			const view = mount();
			await fireEvent.click(helpToggle());
			await view.broadcast(modem({}, unconfirmed));
			reply.resolve(EXAMPLE);
			await settle();
			expect(example()).toBeNull();
			cleanup();

			const shown = mount();
			await fireEvent.click(helpToggle());
			await settle();
			expect(example()).not.toBeNull();
			await shown.broadcast(modem({}, unconfirmed));
			expect(example()).toBeNull();
			expect(status()).toBe(resolveMessageKey("network.modem.apnHelp.none"));
			expect(byId("modem-apn-help-steps")).not.toBeNull();
		},
	);

	it("keeps the draft, and asks again only when opened again", async () => {
		const view = mount();
		await type(apnInput(), "typed.apn");
		await fireEvent.click(helpToggle());
		await settle();

		await view.broadcast(modem({}, { sim_presence: "unknown" }));
		await view.broadcast(modem());
		await settle();
		expect(example()).toBeNull();
		expect(getApnHelp).toHaveBeenCalledTimes(1);
		expect(identityNotice()).toBeNull();
		expect(apnInput().value).toBe("typed.apn");
		expect(saveButton().disabled).toBe(false);

		await fireEvent.click(helpToggle());
		await fireEvent.click(helpToggle());
		await settle();
		expect(example()).not.toBeNull();
		expect(getApnHelp).toHaveBeenCalledTimes(2);
	});

	it("comes back closed after a SIM lock took its place", async () => {
		const view = mount();
		await fireEvent.click(helpToggle());
		await settle();

		await view.broadcast(modem({}, { sim_lock: { required: "sim-pin" } }));
		expect(byId("modem-apn-help-toggle")).toBeNull();
		await view.broadcast(modem());
		expect(helpToggle().getAttribute("aria-expanded")).toBe("false");
		expect(status()).toBe("");
		expect(getApnHelp).toHaveBeenCalledTimes(1);
	});
});
