import {
	afterEach,
	beforeEach,
	expect,
	jest,
	mock,
	spyOn,
	test,
} from "bun:test";
import { call } from "@orpc/server";
import * as mocks from "../mocks/mock-service.ts";
import { getMockHotspotConfig } from "../mocks/providers/wifi.ts";
import { getMockWifiIncarnation } from "../mocks/providers/wifi-incarnation.ts";
import * as wifi from "../modules/wifi/wifi.ts";
import * as mode from "../modules/wifi/wifi-adapter-mode-transition.ts";
import * as activation from "../modules/wifi/wifi-hotspot-activation.ts";
import * as config from "../modules/wifi/wifi-hotspot-config.ts";
import {
	hotspotConfigureProcedure,
	hotspotPrepareProcedure,
	hotspotStartProcedure,
	hotspotStopProcedure,
	setWifiAdapterModeProcedure,
} from "../rpc/procedures/wifi.procedure.ts";
import { wifiFrameFixture } from "./helpers/wifi-frame-fixture.ts";
import { wifiProtocolContext } from "./helpers/wifi-protocol-context.ts";

const context = wifiProtocolContext();
const options = { context };
const chosen = { name: "Protocol AP", password: "protocol-password" };
const originalMockMode = process.env.MOCK_MODE;

beforeEach(() => {
	jest.useFakeTimers();
	jest.setSystemTime(0);
});

afterEach(() => {
	mock.restore();
	mocks.resetMockState();
	mocks.stopMockService();
	if (originalMockMode === undefined) delete process.env.MOCK_MODE;
	else process.env.MOCK_MODE = originalMockMode;
	jest.useRealTimers();
});

for (const incarnation of [undefined, "stale-unrelated-token"]) {
	const expected = incarnation === undefined ? {} : { incarnation };
	const refusal = {
		success: false,
		error: incarnation === undefined ? "binding-required" : "radio-changed",
	} as const;
	test(`real guarded requests refuse expected binding ${incarnation}`, async () => {
		const fixture = await wifiFrameFixture();
		spyOn(mocks, "shouldUseMocks").mockReturnValue(false);
		const prepare = spyOn(activation, "wifiHotspotPrepare").mockResolvedValue({
			success: true,
			...chosen,
		});
		const start = spyOn(activation, "wifiHotspotStart").mockResolvedValue({
			success: true,
		});
		const stop = spyOn(config, "wifiHotspotStop").mockResolvedValue({
			success: true,
		});
		const dispatch = spyOn(wifi, "handleWifi").mockImplementation(
			() => undefined,
		);
		const setMode = spyOn(mode, "setWifiAdapterMode").mockResolvedValue({
			success: true,
			applied: "station",
		});
		try {
			expect(
				await call(
					hotspotPrepareProcedure,
					{ device: "0", ...expected },
					options,
				),
			).toEqual(refusal);
			expect(prepare).not.toHaveBeenCalled();
			expect(
				await call(
					hotspotPrepareProcedure,
					{ device: "0", ...chosen, ...expected },
					options,
				),
			).toEqual(refusal);
			expect(prepare).not.toHaveBeenCalled();
			expect(
				await call(
					hotspotStartProcedure,
					{ device: "0", ...expected },
					options,
				),
			).toEqual(refusal);
			expect(start).not.toHaveBeenCalled();
			expect(
				await call(hotspotStopProcedure, { device: "0", ...expected }, options),
			).toEqual({ success: true });
			expect(stop).toHaveBeenCalledWith({ device: 0 });
			expect(
				await call(
					hotspotConfigureProcedure,
					{
						device: "0",
						...chosen,
						channel: "auto",
						...expected,
					},
					options,
				),
			).toEqual(refusal);
			expect(dispatch).not.toHaveBeenCalled();
			await call(
				hotspotConfigureProcedure,
				{
					device: "0",
					...chosen,
					channel: "auto",
					incarnation: fixture.before,
				},
				options,
			);
			expect(dispatch).toHaveBeenCalledWith(context.ws, {
				hotspot: { config: { device: 0, ...chosen, channel: "auto" } },
			});
			expect(
				await call(
					setWifiAdapterModeProcedure,
					{
						device: "0",
						mode: "station",
						preferenceOnly: true,
						awaitTerminal: true,
						...expected,
					},
					options,
				),
			).toEqual(refusal);
			expect(setMode).not.toHaveBeenCalled();
			for (const target of ["station", "hotspot", "hybrid"] as const) {
				if (target !== "station") {
					setMode.mockClear();
					expect(
						await call(
							setWifiAdapterModeProcedure,
							{ device: "0", mode: target, ...expected },
							options,
						),
					).toEqual(refusal);
					expect(setMode).not.toHaveBeenCalled();
					continue;
				}
				expect(
					await call(
						setWifiAdapterModeProcedure,
						{
							device: "0",
							mode: target,
							...expected,
						},
						options,
					),
				).toEqual({ success: true, applied: "station" });
				expect(setMode).toHaveBeenLastCalledWith("0", target);
			}
		} finally {
			await fixture.restore();
		}
	});

	test(`mock guarded requests refuse expected binding ${incarnation}`, async () => {
		process.env.MOCK_MODE = "true";
		mocks.initMockService("multi-modem-wifi");
		const device = "0";
		const before = getMockHotspotConfig("wlan0");
		expect(
			await call(hotspotPrepareProcedure, { device, ...expected }, options),
		).toEqual(refusal);
		expect(
			await call(
				hotspotPrepareProcedure,
				{ device, ...chosen, ...expected },
				options,
			),
		).toEqual(refusal);
		expect(
			await call(hotspotStartProcedure, { device, ...expected }, options),
		).toEqual(refusal);
		expect(mocks.getMockState().wifiModes.wlan0).toBe("station");
		expect(
			await call(
				hotspotConfigureProcedure,
				{
					device,
					...chosen,
					channel: "auto",
					...expected,
				},
				options,
			),
		).toEqual(refusal);
		expect(getMockHotspotConfig("wlan0")).toEqual(before);
		expect(
			await call(hotspotStopProcedure, { device, ...expected }, options),
		).toEqual({ success: true });
		expect(mocks.getMockState().wifiModes.wlan0).toBe("station");
		expect(
			await call(
				setWifiAdapterModeProcedure,
				{
					device,
					mode: "station",
					preferenceOnly: true,
					awaitTerminal: true,
					...expected,
				},
				options,
			),
		).toEqual(refusal);
		for (const target of ["hotspot", "station"] as const) {
			if (target === "hotspot") {
				expect(
					await call(
						setWifiAdapterModeProcedure,
						{ device, mode: target, ...expected },
						options,
					),
				).toEqual(refusal);
				expect(mocks.getMockState().wifiModes.wlan0).toBe("station");
				continue;
			}
			expect(
				await call(
					setWifiAdapterModeProcedure,
					{
						device,
						mode: target,
						...expected,
					},
					options,
				),
			).toEqual({ success: true, applied: target });
			expect(mocks.getMockState().wifiModes.wlan0).toBe(target);
		}
		expect(
			await call(
				setWifiAdapterModeProcedure,
				{
					device,
					mode: "hybrid",
					...expected,
					incarnation: getMockWifiIncarnation("wlan0"),
				},
				options,
			),
		).toEqual({ success: false, error: "capability-unproven" });
	});
}
