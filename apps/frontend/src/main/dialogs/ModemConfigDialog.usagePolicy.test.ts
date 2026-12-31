// @vitest-environment jsdom
/**
 * ModemConfigDialog — the usage policy's TRI-STATE save, asserted on the wire
 * the dialog actually dispatches.
 *
 * `modem-usage-policy.test.ts` proves the DIFF; this proves the dialog is wired
 * to it. The split is the same one `capability-modules.test.ts` and
 * `ModemConfigDialog.capabilityTruth.test.ts` already make, and it matters here
 * for a specific reason: the defect this replaces was not in the projection, it
 * was in the CALL SITE. `toUsagePolicyWireFields(formData)` is a correct
 * function that states both bounds, and stating both bounds is exactly what
 * clears one the operator never touched.
 *
 * The fixture carries NO `config` block on purpose. The dialog seeds its form
 * from the modem, so a fixture whose stored config already equals what Save
 * dispatches satisfies the echo on the first flush, closes the dialog, and
 * unmounts everything under test.
 */

import { resolveMessageKey } from "@ceraui/i18n/svelte";
import type {
	Modem,
	ModemConfigInput,
	ModemConfigOutput,
} from "@ceraui/rpc/schemas";
import {
	fireEvent,
	render,
	screen,
	waitFor,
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

import {
	ASYNC_OP_TTL_MS,
	destroyAsyncOperations,
	initAsyncOperations,
	sweepOperations,
} from "$lib/rpc/async-operation.svelte";

import {
	publishModems,
	resetModemsFeed,
} from "../../tests/helpers/modem-feed.svelte";
import ModemConfigDialog from "./ModemConfigDialog.svelte";

const configure = vi.hoisted(() => vi.fn());

vi.mock("$lib/rpc", () => ({
	rpc: {
		modems: {
			configure,
			setUsbMode: vi.fn(),
			scan: vi.fn(),
			getSms: vi.fn(async () => ({ success: true, messages: [] })),
			getUsbModeOptions: vi.fn(async () => ({ certified: [] })),
			getBands: vi.fn(async () => ({ success: false, error: "unsupported" })),
			getGps: vi.fn(async () => ({ success: false })),
			getFccUnlock: vi.fn(async () => ({ success: false })),
		},
	},
}));

vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const feed = await import("../../tests/helpers/modem-feed.svelte");
	return {
		getModems: feed.getModemsFeed,
		getConfig: () => ({}),
		getStatus: () => ({}),
		getIsConnected: () => true,
	};
});

vi.mock("svelte-sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn() },
}));

const DEVICE_ID = "7";
const GB = 1024 ** 3;

function modem(policy?: Modem["data_usage_policy"]): Modem {
	return {
		ifname: "wwan0",
		name: "Quectel RM520N-GL",
		network_type: { supported: ["4g"], active: "4g" },
		status: {
			connection: "connected",
			network_type: "4g",
			signal: 72,
			roaming: false,
		},
		...(policy === undefined ? {} : { data_usage_policy: policy }),
	} as Modem;
}

function mount(value: Modem) {
	publishModems({ [DEVICE_ID]: value });
	return render(ModemConfigDialog, {
		props: { open: true, modem: value, deviceId: DEVICE_ID },
	});
}

const save = () =>
	fireEvent.click(screen.getByRole("button", { name: /save/i }));

/** The usage-policy half of the single `modems.configure` call Save made. */
async function dispatched(): Promise<Record<string, unknown>> {
	await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
	return configure.mock.calls[0]?.[0] as Record<string, unknown>;
}

beforeAll(() => {
	if (!window.matchMedia) {
		window.matchMedia = vi.fn().mockImplementation((query: string) => ({
			matches: true,
			media: query,
			onchange: null,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			dispatchEvent: vi.fn(),
		}));
	}
});

beforeEach(() => {
	resetModemsFeed();
	configure.mockResolvedValue({ success: true });
});

afterEach(() => {
	destroyAsyncOperations();
	vi.clearAllMocks();
});

// Every case below mounts the WHOLE ModemConfigDialog, so this file is render/transform-bound
// rather than assertion-bound: wall-clock tracks machine load, not what is asserted — the same
// class of CPU-contended-runner overrun documented in ModemConfigDialog.detail.test.ts, which
// carries the identical fix. Measured in CI: the first case alone exceeded vitest's 5000 ms
// default on a contended runner while passing locally in well under 1000 ms.
vi.setConfig({ testTimeout: 15000 });

describe("ModemConfigDialog — the usage policy is a tri-state write", () => {
	it("a threshold-only save PRESERVES the persisted cycle day by omitting it", async () => {
		mount(modem({ supported: true, cycle_day: 17, threshold_bytes: 10 * GB }));

		await fireEvent.input(screen.getByTestId("modem-usage-threshold-input"), {
			target: { value: "20" },
		});
		await save();

		const input = await dispatched();
		expect(input.data_usage_threshold_bytes).toBe(20 * GB);
		expect(input).not.toHaveProperty("data_usage_cycle_day");
	});

	it("an explicit clear REMOVES the persisted cycle day", async () => {
		mount(modem({ supported: true, cycle_day: 17, threshold_bytes: 10 * GB }));

		await fireEvent.change(screen.getByTestId("modem-usage-cycle-day-select"), {
			target: { value: "" },
		});
		await save();

		const input = await dispatched();
		expect(input.data_usage_cycle_day).toBeNull();
	});

	// The dialog seeds ONCE on the open edge and is deliberately not live-synced,
	// so a dialog opened before the policy block arrived holds an empty cycle-day
	// field for a modem that has one. This is the case the old call site got
	// wrong: it stated that empty field as a clear.
	it("a bound the operator never saw is not cleared by a save about another", async () => {
		mount(modem({ supported: true }));

		await fireEvent.input(screen.getByTestId("modem-usage-threshold-input"), {
			target: { value: "5" },
		});
		await save();

		const input = await dispatched();
		expect(input.data_usage_threshold_bytes).toBe(5 * GB);
		expect(input).not.toHaveProperty("data_usage_cycle_day");
	});

	it("a save that touched neither bound mentions neither", async () => {
		mount(modem({ supported: true, cycle_day: 17, threshold_bytes: 10 * GB }));
		await save();

		const input = await dispatched();
		expect(input).not.toHaveProperty("data_usage_cycle_day");
		expect(input).not.toHaveProperty("data_usage_threshold_bytes");
	});

	// NON-VACUITY: the omissions above must come from the diff, not from the
	// dialog having stopped sending policy fields at all.
	it("still writes both bounds when the operator answered both", async () => {
		mount(modem({ supported: true }));

		await fireEvent.change(screen.getByTestId("modem-usage-cycle-day-select"), {
			target: { value: "3" },
		});
		await fireEvent.input(screen.getByTestId("modem-usage-threshold-input"), {
			target: { value: "2" },
		});
		await save();

		const input = await dispatched();
		expect(input.data_usage_cycle_day).toBe(3);
		expect(input.data_usage_threshold_bytes).toBe(2 * GB);
	});

	it("a device whose build cannot apply a policy is sent no policy field", async () => {
		mount(modem({ supported: false, cycle_day: 17 }));
		await save();

		const input = await dispatched();
		expect(input).not.toHaveProperty("data_usage_cycle_day");
		expect(input).not.toHaveProperty("data_usage_threshold_bytes");
	});
});

/**
 * One open form can send several saves, and their answers can come late or out of
 * order. What the device stores and what the operator typed are separate facts
 * then: a bound nobody touched must never be sent, whatever a receipt says, and a
 * bound somebody did type must be, unless the device is known to hold it already.
 *
 * The meter inputs are locked while a save is pending, so they are only edited
 * here after a save was answered or outlived its limit.
 */
describe("the usage policy across several saves from one open form", () => {
	type Bounds = readonly [limitGb: number | undefined, day: number | undefined];
	const REFUSED: ModemConfigOutput = { success: false, error: "write_failed" };
	const SIM_A = "8900000000000000001";
	const SIM_B = "8900000000000000002";

	function reporting(
		apn: string,
		[limitGb, day]: Bounds,
		iccid = SIM_A,
	): Modem {
		return {
			...modem({
				supported: true,
				...(limitGb === undefined ? {} : { threshold_bytes: limitGb * GB }),
				...(day === undefined ? {} : { cycle_day: day }),
			}),
			iccid,
			sim_presence: "present",
			config: {
				apn,
				username: "",
				password: "",
				roaming: false,
				network: "",
				autoconfig: false,
			},
		} as Modem;
	}

	const input = (index: number) =>
		configure.mock.calls[index]?.[0] as ModemConfigInput;

	/** The device's receipt: a full snapshot of what it stores after that save. */
	function receipt(index: number, [limitGb, day]: Bounds): ModemConfigOutput {
		const { device, network_type, apn, username, password } = input(index);
		return {
			success: true,
			applied: {
				device,
				network_type,
				apn,
				username,
				password,
				roaming: false,
				network: "",
				autoconfig: false,
				...(limitGb === undefined
					? {}
					: { data_usage_threshold_bytes: limitGb * GB }),
				...(day === undefined ? {} : { data_usage_cycle_day: day }),
			},
		};
	}

	function hold() {
		const reply = Promise.withResolvers<ModemConfigOutput>();
		configure.mockReturnValueOnce(reply.promise);
		return async (answer: ModemConfigOutput) => {
			reply.resolve(answer);
			await settle();
		};
	}

	async function settle() {
		await new Promise<void>((done) => setImmediate(done));
		await tick();
	}

	async function outlive() {
		sweepOperations(Date.now() + ASYNC_OP_TTL_MS + 1);
		await settle();
	}

	function open(bounds: Bounds) {
		const view = mount(reporting("internet", bounds));
		return {
			...view,
			broadcast: async (value: Modem) => {
				publishModems({ [DEVICE_ID]: value });
				await view.rerender({ modem: value });
				await settle();
			},
		};
	}

	const limitInput = () =>
		screen.getByTestId("modem-usage-threshold-input") as HTMLInputElement;
	const daySelect = () =>
		screen.getByTestId("modem-usage-cycle-day-select") as HTMLSelectElement;
	const shown = () => [limitInput().value, daySelect().value];
	const apnInput = () =>
		document.getElementById("modem-apn") as HTMLInputElement;

	async function typeApn(value: string) {
		await fireEvent.input(apnInput(), { target: { value } });
	}
	async function typeLimit(...values: string[]) {
		for (const value of values) {
			expect(limitInput().disabled).toBe(false);
			await fireEvent.input(limitInput(), { target: { value } });
		}
	}
	async function pickDay(value: string) {
		expect(daySelect().disabled).toBe(false);
		await fireEvent.change(daySelect(), { target: { value } });
	}
	async function setBounds([limitGb, day]: Bounds) {
		await typeLimit(String(limitGb ?? ""));
		await pickDay(String(day ?? ""));
	}
	async function saveApn(value: string) {
		await typeApn(value);
		await save();
		await tick();
	}

	/** What actually left the browser, one row per request. */
	function payloads() {
		return configure.mock.calls.map(([sent]) => {
			const bound = (key: string, unit: number) => {
				if (!(key in sent)) return "omitted";
				return sent[key] === null ? "clear" : sent[key] / unit;
			};
			return [
				sent.apn,
				bound("data_usage_threshold_bytes", GB),
				bound("data_usage_cycle_day", 1),
			];
		});
	}

	beforeEach(() => {
		destroyAsyncOperations();
		initAsyncOperations();
		configure.mockReset();
	});

	/** The echo and the receipt of one save, in either order. */
	const ORDERS = [
		["the echo comes first", true],
		["the receipt comes first", false],
	] as const;

	describe.each(ORDERS)("when %s", (_order, echoFirst) => {
		async function finishFirst(
			view: ReturnType<typeof open>,
			answer: ReturnType<typeof hold>,
			stored: Bounds,
		) {
			if (echoFirst) await view.broadcast(reporting("first", stored));
			await answer(receipt(0, stored));
			if (!echoFirst) await view.broadcast(reporting("first", stored));
		}

		it.each([
			["a policy that had not loaded", [undefined, undefined], [10, 17]],
			["both bounds changed elsewhere", [10, 17], [20, 21]],
			["only the day changed elsewhere", [10, 17], [10, 21]],
			["both bounds removed elsewhere", [10, 17], [undefined, undefined]],
		] as Array<[string, Bounds, Bounds]>)(
			"an APN-only retry sends neither bound: %s",
			async (_name, seeded, stored) => {
				const answer = hold();
				const view = open(seeded);
				await saveApn("first");
				await typeApn("second");
				await finishFirst(view, answer, stored);

				hold();
				await save();
				expect(payloads()).toEqual([
					["first", "omitted", "omitted"],
					["second", "omitted", "omitted"],
				]);
				expect(shown()).toEqual(stored.map((value) => String(value ?? "")));
			},
		);

		it.each([
			["the limit", () => typeLimit("12"), [12, "omitted"]],
			["the day", () => pickDay("3"), ["omitted", 3]],
			["a cleared limit", () => typeLimit(""), ["clear", "omitted"]],
			["a cleared day", () => pickDay(""), ["omitted", "clear"]],
			["a zero limit", () => typeLimit("0"), [0, "omitted"]],
			[
				"a limit typed and put back",
				() => typeLimit("11", "10"),
				["omitted", "omitted"],
			],
		] as Array<[string, () => Promise<void>, unknown[]]>)(
			"a retry that changes only %s sends only that",
			async (_name, edit, expected) => {
				const answer = hold();
				const view = open([undefined, undefined]);
				await saveApn("first");
				await typeApn("second");
				await finishFirst(view, answer, [10, 17]);
				await outlive();

				await edit();
				hold();
				await save();
				expect(payloads()[1]).toEqual(["second", ...expected]);
			},
		);
	});

	describe.each([
		["after the newer save was refused", true],
		["while the newer save is pending", false],
	] as const)("an older save's receipt arriving %s", (_order, refusedFirst) => {
		async function overtaken(limits: readonly [string, string]) {
			const first = hold();
			const second = hold();
			const view = open([10, 17]);
			await typeLimit(limits[0]);
			await saveApn("first");
			await outlive();
			await typeLimit(limits[1]);
			await saveApn("second");
			const receive = async () => {
				await view.broadcast(reporting("first", [20, 17]));
				await first(receipt(0, [20, 17]));
			};
			if (refusedFirst) await second(REFUSED);
			await receive();
			if (!refusedFirst) await second(REFUSED);
			hold();
			return view;
		}

		it.each([
			["left as it is", []],
			["typed again", ["11", "10"]],
		])(
			"keeps and sends a return to the old limit, %s",
			async (_name, retyped) => {
				await overtaken(["20", "10"]);
				expect(shown()).toEqual(["10", "17"]);
				await typeLimit(...retyped);
				await saveApn("third");
				expect(payloads()[2]).toEqual(["third", 10, "omitted"]);
			},
		);

		it("does not repeat a limit it confirmed", async () => {
			await overtaken(["20", "20"]);
			expect(shown()).toEqual(["20", "17"]);
			await saveApn("third");
			expect(payloads()[2]).toEqual(["third", "omitted", "omitted"]);
		});

		it("still sends a clear", async () => {
			await overtaken(["20", ""]);
			expect(shown()).toEqual(["", "17"]);
			await saveApn("third");
			expect(payloads()[2]).toEqual(["third", "clear", "omitted"]);
		});
	});

	const REFUSAL_ORDERS = [
		["the older one is refused first", [0, 1]],
		["the newer one is refused first", [1, 0]],
	] as const;

	describe.each(REFUSAL_ORDERS)("two refused saves, %s", (_order, order) => {
		/** The second save leaves before the first is answered, then both are refused. */
		async function refuseBoth(
			edit: () => Promise<void>,
			beforeSecond: () => Promise<void> = async () => {},
			beforeAnswers: () => Promise<void> = async () => {},
		) {
			const answers = [hold(), hold()];
			await edit();
			await saveApn("first");
			await outlive();
			await beforeSecond();
			await saveApn("second");
			await beforeAnswers();
			for (const index of order) await answers[index]?.(REFUSED);
			hold();
		}

		describe.each([
			["bounds the form showed", [10, 17], [10, 17]],
			["bounds that had not loaded", [undefined, undefined], [10, 17]],
			["bounds changed elsewhere since", [10, 17], [15, 9]],
		] as Array<[string, Bounds, Bounds]>)("%s", (_name, seeded, live) => {
			it("sends neither once the edits are undone", async () => {
				const view = open(seeded);
				await view.broadcast(reporting("internet", live));
				await refuseBoth(() => setBounds([20, 21]));
				await setBounds(seeded);
				await saveApn("third");

				expect(payloads()).toEqual([
					["first", 20, 21],
					["second", 20, 21],
					["third", "omitted", "omitted"],
				]);
			});

			it("sends neither when the second save had already undone them", async () => {
				const view = open(seeded);
				await view.broadcast(reporting("internet", live));
				await refuseBoth(
					() => setBounds([20, 21]),
					() => setBounds(seeded),
				);
				await saveApn("third");

				expect(payloads()).toEqual([
					["first", 20, 21],
					["second", ...seeded.map((value) => value ?? "clear")],
					["third", "omitted", "omitted"],
				]);
			});
		});

		it.each([
			["the limit", () => typeLimit("10"), ["omitted", 21]],
			["the day", () => pickDay("17"), [20, "omitted"]],
			["neither", async () => {}, [20, 21]],
			[
				"both, with the limit cleared",
				() => setBounds([undefined, 17]),
				["clear", "omitted"],
			],
		] as Array<[string, () => Promise<void>, unknown[]]>)(
			"sends only what is still edited after undoing %s",
			async (_name, undo, expected) => {
				open([10, 17]);
				await refuseBoth(() => setBounds([20, 21]));
				await undo();
				await saveApn("third");
				expect(payloads()[2]).toEqual(["third", ...expected]);
			},
		);

		it("tracks a bound that only the second save changed", async () => {
			open([10, 17]);
			await refuseBoth(
				() => typeLimit("20"),
				() => pickDay("21"),
			);
			await setBounds([10, 17]);
			await saveApn("third");

			expect(payloads()).toEqual([
				["first", 20, "omitted"],
				["second", 20, 21],
				["third", "omitted", "omitted"],
			]);
		});

		it("settles both after the dialog was closed and reopened", async () => {
			const view = open([10, 17]);
			await refuseBoth(
				() => setBounds([20, 21]),
				undefined,
				async () => {
					await view.rerender({ open: false });
					await view.rerender({ open: true });
				},
			);
			expect(shown()).toEqual(["20", "21"]);
			await setBounds([10, 17]);
			await saveApn("third");
			expect(payloads()[2]).toEqual(["third", "omitted", "omitted"]);
		});
	});

	it("an older refusal changes nothing on screen and ends no newer save", async () => {
		const first = hold();
		const second = hold();
		open([10, 17]);
		await typeLimit("20");
		await saveApn("first");
		await outlive();
		await typeLimit("30");
		await saveApn("second");
		await typeApn("newest");
		await first({ success: false, error: "device_busy" });

		expect(limitInput().disabled).toBe(true);
		expect(screen.queryByTestId("modem-save-refused")).toBeNull();
		await second(REFUSED);
		expect(screen.getByTestId("modem-save-refused").dataset.refusal).toBe(
			"write_failed",
		);
		expect([apnInput().value, ...shown()]).toEqual(["newest", "30", "17"]);
	});

	it.each([
		["the older save", 0, [10, 17]],
		["the newer save", 1, [10, "omitted"]],
	] as Array<[string, number, unknown[]]>)(
		"still corrects what the other save may have stored when only %s was refused",
		async (_name, refused, expected) => {
			const answers = [hold(), hold(), hold()];
			open([10, 17]);
			await typeLimit("20");
			await saveApn("first");
			await outlive();
			await pickDay("21");
			await saveApn("second");
			await answers[refused]?.(REFUSED);
			await outlive();
			await setBounds([10, 17]);
			await saveApn("third");
			expect(payloads()[2]).toEqual(["third", ...expected]);
		},
	);

	describe.each([0, 1, 2])(
		"three overlapping saves, only save %i accepted",
		(accepted) => {
			// Every order is covered on the helper; these prove the dialog feeds it.
			it.each([
				[0, 1, 2],
				[2, 1, 0],
			])(
				"knows the stored limit after answers %i, %i, %i",
				async (...order) => {
					const limits = [20, 30, 40];
					const answers = [hold(), hold(), hold()];
					hold();
					open([10, 17]);
					for (const [index, limit] of limits.entries()) {
						await typeLimit(String(limit));
						await saveApn(`save-${index}`);
						await outlive();
					}
					for (const index of order)
						await answers[index]?.(
							index === accepted
								? receipt(index, [limits[index], 17])
								: REFUSED,
						);
					expect(shown()).toEqual(["40", "17"]);

					await typeLimit(String(limits[accepted]));
					await saveApn("last");
					expect(payloads()[3]).toEqual(["last", "omitted", "omitted"]);
				},
			);
		},
	);

	it.each([
		["the receipt comes first", true],
		["the refusal comes first", false],
	])(
		"an undone edit follows an older receipt after its own save was refused, %s",
		async (_order, receiptFirst) => {
			const first = hold();
			const second = hold();
			hold();
			open([10, 17]);
			await saveApn("first");
			await outlive();
			await typeLimit("12");
			await saveApn("second");
			await outlive();
			await typeLimit("10");
			if (receiptFirst) await first(receipt(0, [20, 21]));
			await second(REFUSED);
			if (!receiptFirst) await first(receipt(0, [20, 21]));

			expect(shown()).toEqual(["20", "21"]);
			await saveApn("third");
			expect(payloads()[2]).toEqual(["third", "omitted", "omitted"]);
		},
	);

	it("a refusal for the previous SIM does not settle a save for the new one", async () => {
		const first = hold();
		hold();
		hold();
		const view = open([10, 17]);
		await typeLimit("20");
		await saveApn("first");
		await outlive();
		await view.broadcast(reporting("sim.b", [5, 3], SIM_B));
		await view.rerender({ open: false });
		await view.rerender({ open: true });
		await typeLimit("7");
		await saveApn("second");
		await outlive();
		await first(REFUSED);
		await typeLimit("5");
		await saveApn("third");

		expect(payloads()).toEqual([
			["first", 20, "omitted"],
			["second", 7, "omitted"],
			["third", 5, "omitted"],
		]);
	});

	it.each([
		["never answered", async () => outlive()],
		["lost its connection", async (lose: () => void) => lose()],
	] as Array<[string, (lose: () => void) => Promise<void> | void]>)(
		"sends a return to the old limit when the first save %s",
		async (_name, end) => {
			const first = Promise.withResolvers<ModemConfigOutput>();
			configure.mockReturnValueOnce(first.promise);
			hold();
			open([10, 17]);
			await typeLimit("20");
			await saveApn("first");
			await end(() => first.reject(new Error("connection reset")));
			await settle();
			await typeLimit("10");
			await saveApn("second");

			expect(payloads()).toEqual([
				["first", 20, "omitted"],
				["second", 10, "omitted"],
			]);
		},
	);

	it("does not send a limit put back after the device refused the change", async () => {
		const first = hold();
		hold();
		open([10, 17]);
		await typeLimit("20");
		await saveApn("first");
		await first(REFUSED);
		await typeLimit("10");
		await saveApn("second");

		expect(payloads()[1]).toEqual(["second", "omitted", "omitted"]);
	});

	it("sends a refused change again", async () => {
		const first = hold();
		hold();
		open([10, 17]);
		await typeLimit("20");
		await saveApn("first");
		await first(REFUSED);
		await saveApn("second");

		expect(payloads()[1]).toEqual(["second", 20, "omitted"]);
	});

	it("is not taken back by an older receipt that arrives after a newer one", async () => {
		const first = hold();
		const second = hold();
		hold();
		open([10, 17]);
		await typeLimit("20");
		await saveApn("first");
		await outlive();
		await typeLimit("30");
		await saveApn("second");
		await typeApn("third");
		await second(receipt(1, [30, 17]));
		await first(receipt(0, [20, 17]));
		expect(shown()).toEqual(["30", "17"]);

		await outlive();
		await save();
		expect(payloads()[2]).toEqual(["third", "omitted", "omitted"]);
	});

	it("sends the old limit when a late receipt shows the device has another", async () => {
		const first = hold();
		hold();
		open([10, 17]);
		await saveApn("first");
		await outlive();
		await typeLimit("12");
		await first(receipt(0, [20, 21]));
		expect(shown()).toEqual(["12", "21"]);

		await typeLimit("10");
		await saveApn("second");
		expect(payloads()[1]).toEqual(["second", 10, "omitted"]);
	});

	it("does not clear a limit the form never showed when typing is undone", async () => {
		const first = hold();
		hold();
		open([undefined, undefined]);
		await saveApn("first");
		await outlive();
		await typeLimit("5");
		await first(receipt(0, [10, 17]));
		expect(shown()).toEqual(["5", "17"]);

		await typeLimit("");
		await saveApn("second");
		expect(payloads()[1]).toEqual(["second", "omitted", "omitted"]);
	});

	it("learns nothing from a receipt that belongs to another SIM", async () => {
		const first = hold();
		hold();
		const view = open([10, 17]);
		await typeLimit("20");
		await saveApn("first");
		await outlive();
		await view.broadcast(reporting("sim.b", [5, 3], SIM_B));
		await first(receipt(0, [20, 21]));
		expect(shown()).toEqual(["20", "17"]);

		await view.rerender({ open: false });
		await view.rerender({ open: true });
		expect(shown()).toEqual(["5", "3"]);
		await saveApn("second");
		expect(payloads()[1]).toEqual(["second", "omitted", "omitted"]);
	});

	it("ignores a receipt from before the form was read again", async () => {
		const first = hold();
		hold();
		const view = open([10, 17]);
		await typeLimit("20");
		await saveApn("first");
		await outlive();
		await view.rerender({ open: false });
		await view.rerender({ open: true });
		await first(receipt(0, [20, 21]));
		expect(shown()).toEqual(["10", "17"]);

		await saveApn("second");
		expect(payloads()[1]).toEqual(["second", "omitted", "omitted"]);
	});

	it("shows a pending save's own limit when the dialog is reopened, and retries it", async () => {
		const first = hold();
		hold();
		const view = open([10, 17]);
		await typeLimit("20");
		await saveApn("first");
		await view.rerender({ open: false });
		await view.rerender({ open: true });
		expect(shown()).toEqual(["20", "17"]);

		await first(REFUSED);
		await save();
		expect(payloads()[1]).toEqual(["first", 20, "omitted"]);
	});

	it("still closes on the echo after an older receipt updated an untouched bound", async () => {
		const first = hold();
		const second = hold();
		const view = open([10, 17]);
		await saveApn("first");
		await outlive();
		await typeLimit("12");
		await save();
		await first(receipt(0, [20, 21]));
		expect(shown()).toEqual(["12", "21"]);

		await second(receipt(1, [12, 21]));
		await view.broadcast(reporting("first", [12, 21]));
		expect(payloads()[1]).toEqual(["first", 12, "omitted"]);
		expect(screen.queryByRole("dialog")?.getAttribute("data-state")).not.toBe(
			"open",
		);
	});

	/**
	 * The connection settings already match here, so they prove nothing about the
	 * usage limit.
	 */
	describe.each([
		["the limit", () => typeLimit("20"), [20, 17]],
		["the day", () => pickDay("3"), [10, 3]],
		["a cleared limit", () => typeLimit(""), [undefined, 17]],
		["a cleared day", () => pickDay(""), [10, undefined]],
	] as Array<[string, () => Promise<void>, Bounds]>)(
		"a save that changes only %s",
		(_name, edit, stored) => {
			const dialogOpen = () =>
				screen.queryByRole("dialog")?.getAttribute("data-state") === "open";
			const refusal = () =>
				screen.queryByTestId("modem-save-refused")?.dataset.refusal;

			it("stays open to show the refusal", async () => {
				const answer = hold();
				const view = open([10, 17]);
				await edit();
				await save();
				await settle();
				expect(dialogOpen()).toBe(true);
				await view.broadcast(reporting("internet", [10, 17]));

				await answer(REFUSED);
				expect(dialogOpen()).toBe(true);
				expect(refusal()).toBe("write_failed");
			});

			it("closes on the answer, not on the report before it", async () => {
				const answer = hold();
				const view = open([10, 17]);
				await edit();
				await save();
				await view.broadcast(reporting("internet", stored));
				expect(dialogOpen()).toBe(true);
				await answer(receipt(0, stored));
				expect(dialogOpen()).toBe(false);
				expect(refusal()).toBeUndefined();
			});

			it("is not called saved by a check while the old value stands", async () => {
				hold();
				const view = open([10, 17]);
				await edit();
				await save();
				await outlive();
				const check = () =>
					fireEvent.click(screen.getByTestId("modem-save-reconcile"));

				await check();
				expect(
					screen.queryByTestId("modem-save-reconcile-unresolved"),
				).not.toBeNull();

				await view.broadcast(reporting("internet", stored));
				await check();
				expect(screen.queryByTestId("modem-save-unconfirmed")).toBeNull();
			});
		},
	);

	it("shows a refusal that follows a report of the new settings", async () => {
		const answer = hold();
		const view = open([10, 17]);
		await saveApn("first");
		await view.broadcast(reporting("first", [10, 17]));
		await answer(REFUSED);

		expect(screen.getByTestId("modem-save-refused").dataset.refusal).toBe(
			"write_failed",
		);
	});

	it("waits for the limit when the new APN is reported first", async () => {
		const answer = hold();
		const view = open([10, 17]);
		await typeLimit("20");
		await saveApn("first");
		await view.broadcast(reporting("first", [10, 17]));
		await answer(REFUSED);

		expect(screen.getByTestId("modem-save-refused").dataset.refusal).toBe(
			"write_failed",
		);
		expect([apnInput().value, ...shown()]).toEqual(["first", "20", "17"]);
	});

	// The device stores the connection settings first, so this answer means they are.
	it("says that only the limit was refused, not that nothing was saved", async () => {
		const answer = hold();
		const view = open([10, 17]);
		await typeLimit("20");
		await saveApn("first");
		await view.broadcast(reporting("first", [10, 17]));
		await answer({ success: false, error: "usage_policy_write_failed" });

		const band = within(screen.getByTestId("modem-save-refused"));
		band.getByText(resolveMessageKey("network.modem.saveRefusedUsageTitle"));
		band.getByText(resolveMessageKey("network.modem.refusal.usageWriteFailed"));
		band.getByTestId("view-logs-action");
	});

	it("closes on the limit the device stored, not the one that was typed", async () => {
		const answer = hold();
		const view = open([10, 17]);
		await typeLimit("20");
		await save();
		await answer(receipt(0, [15, 17]));
		await view.broadcast(reporting("internet", [15, 17]));

		expect(screen.queryByRole("dialog")?.getAttribute("data-state")).not.toBe(
			"open",
		);
	});

	/**
	 * After a save without an answer, the device can still report the settings from
	 * before it. Putting those back matches at once, and proves nothing.
	 */
	describe.each([
		["the limit", () => typeLimit("20"), () => typeLimit("10")],
		["the APN", () => typeApn("other"), () => typeApn("internet")],
	] as Array<[string, () => Promise<void>, () => Promise<void>]>)(
		"putting %s back after a save that got no answer",
		(_name, change, putBack) => {
			const BUSY: ModemConfigOutput = { success: false, error: "device_busy" };
			const dialogOpen = () =>
				screen.queryByRole("dialog")?.getAttribute("data-state") === "open";
			const check = () =>
				fireEvent.click(screen.getByTestId("modem-save-reconcile"));

			async function undoUnanswered() {
				const first = hold();
				const second = hold();
				const view = open([10, 17]);
				await change();
				await save();
				await outlive();
				await putBack();
				await save();
				await settle();
				return { ...view, first, second };
			}

			it("shows the refusal of the second save", async () => {
				const { second } = await undoUnanswered();
				expect(dialogOpen()).toBe(true);

				await second(BUSY);
				expect(screen.getByTestId("modem-save-refused").dataset.refusal).toBe(
					"device_busy",
				);
			});

			it("closes once the second save is answered", async () => {
				const { second } = await undoUnanswered();
				await second(receipt(1, [10, 17]));
				expect(dialogOpen()).toBe(false);
			});

			it("is not called saved by a check until it is answered", async () => {
				const { second } = await undoUnanswered();
				await outlive();
				await check();
				expect(
					screen.queryByTestId("modem-save-reconcile-unresolved"),
				).not.toBeNull();

				await second(receipt(1, [10, 17]));
				await check();
				expect(screen.queryByTestId("modem-save-unconfirmed")).toBeNull();
			});

			it("is not settled by the answer to the first save", async () => {
				const { first } = await undoUnanswered();
				await first(receipt(0, [10, 17]));
				expect(dialogOpen()).toBe(true);
			});
		},
	);

	it("does not take the first save's report as proof of a retry", async () => {
		hold();
		const second = hold();
		const view = open([10, 17]);
		await typeLimit("20");
		await save();
		await outlive();
		await save();
		await view.broadcast(reporting("internet", [20, 17]));
		await second({ success: false, error: "device_busy" });

		expect(screen.getByTestId("modem-save-refused").dataset.refusal).toBe(
			"device_busy",
		);
	});

	it.each([
		["got no answer", async () => outlive()],
		["lost its connection", async (lose: () => void) => lose()],
	] as Array<[string, (lose: () => void) => Promise<void> | void]>)(
		"does not say the modem accepted a save that %s",
		async (_name, end) => {
			const reply = Promise.withResolvers<ModemConfigOutput>();
			configure.mockReturnValueOnce(reply.promise);
			open([10, 17]);
			await typeLimit("20");
			await save();
			await end(() => reply.reject(new Error("connection reset")));
			await settle();

			const band = screen.getByTestId("modem-save-unconfirmed");
			expect(band.textContent).not.toMatch(/accepted/i);
		},
	);

	// The connection profile and the network type are two writes. One can fail alone.
	it("does not promise that a failed write changed nothing", async () => {
		const answer = hold();
		open([10, 17]);
		await saveApn("first");
		await answer(REFUSED);

		const band = screen.getByTestId("modem-save-refused");
		expect(band.textContent).not.toMatch(/nothing was applied/i);
		expect(band.textContent).not.toContain(
			resolveMessageKey("network.modem.saveRefusedTitle"),
		);
		within(band).getByTestId("view-logs-action");
	});
});
