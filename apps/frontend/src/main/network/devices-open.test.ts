import { beforeEach, describe, expect, it, vi } from "vitest";

const navigateToDestination = vi.hoisted(() => vi.fn());
vi.mock("$lib/stores/navigation-lazy", () => ({ navigateToDestination }));

import {
	consumeDevicesOpen,
	openDevicesFrom,
	requestDevicesOpen,
} from "./devices-open.svelte";

beforeEach(() => {
	navigateToDestination.mockReset();
	consumeDevicesOpen();
});

describe("opening Devices from another destination", () => {
	it("hands the origin to Settings once", () => {
		expect(consumeDevicesOpen()).toBeNull();
		requestDevicesOpen("network");
		expect(consumeDevicesOpen()).toBe("network");
		expect(consumeDevicesOpen()).toBeNull();
	});

	it("asks Settings before it navigates there", async () => {
		navigateToDestination.mockImplementation(() => {
			expect(consumeDevicesOpen()).toBe("network");
		});
		await openDevicesFrom("network");
		expect(navigateToDestination).toHaveBeenCalledExactlyOnceWith("settings");
	});
});
