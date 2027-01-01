import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(() => {
	vi.stubEnv("CERAUI_INPUT_HARDWARE", "1");
	vi.stubEnv("CERAUI_INPUT_HARDWARE_URL", "http://192.0.2.7/");
	vi.stubEnv("CERAUI_INPUT_HARDWARE_PASSWORD", "fixture-only");
});

afterEach(() => vi.unstubAllEnvs());

async function configFor(primary: string, target: string) {
	vi.stubEnv("CERAUI_INPUT_PRIMARY_ID", primary);
	vi.stubEnv("CERAUI_INPUT_TARGET_ID", target);
	// Hardware opt-in is captured when the preflight module loads.
	const { readHardwareInputConfig } = await import(
		"../../tests/e2e/helpers/input-picker-hardware-config"
	);
	return readHardwareInputConfig();
}

it.each([
	["video0", "video1"],
	["cam_1.hdmi:rx-0", "/dev/video9"],
	["/dev/video0", "video12"],
	["/dev/video1", "/dev/video10"],
])("keeps the exact switch IDs %s and %s", async (primary, target) => {
	expect(await configFor(primary, target)).toEqual({
		deviceUrl: "http://192.0.2.7/",
		password: "fixture-only",
		primaryInputId: primary,
		targetInputId: target,
	});
});

it.each([
	["video0", "video0"],
	["/dev/video1", "/dev/video1"],
	["video7", "/dev/video7"],
	["/dev/video12", "video12"],
])("rejects duplicate inputs %s and %s", async (primary, target) => {
	await expect(configFor(primary, target)).rejects.toThrow(
		"must name different physical inputs",
	);
});

it.each([
	".",
	"..",
	"/dev/video",
	"/dev/video01",
	"video01",
	"/dev/video-1",
	"/dev/video1/",
	"/dev//video1",
	"/dev/video1/../video2",
	"dev/video1",
	"/tmp/video1",
	"/dev/v4l/by-id/camera",
	"/dev/video1\n",
	" /dev/video1",
	"video1 ",
	"/dev/video1?port=2",
	'/dev/video1"]',
	"cam\\1",
	"cam 1",
])("rejects invalid input %j in either position", async (id) => {
	await expect(configFor(id, "video4")).rejects.toThrow(
		"CERAUI_INPUT_PRIMARY_ID",
	);
	await expect(configFor("video4", id)).rejects.toThrow(
		"CERAUI_INPUT_TARGET_ID",
	);
});
