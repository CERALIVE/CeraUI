// @vitest-environment jsdom
import type { CaptureDevice } from "@ceraui/rpc/schemas";
import { Unplug } from "@lucide/svelte";
import { fireEvent, render, within } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";

import InputPicker from "./InputPicker.svelte";

const DEVICES: CaptureDevice[] = [
	{
		input_id: "video0",
		device_path: "/dev/video0",
		display_name: "RØDE HDMI",
		media_class: "video",
		kind: "hdmi",
		caps: [{ width: 1920, height: 1080, framerate: "30/1" }],
	},
	{
		input_id: "video63",
		device_path: "/dev/video63",
		display_name: "QA-Cam",
		media_class: "video",
		kind: "usb",
	},
	{
		input_id: "audio:usbaudio",
		device_path: "alsa:usbaudio",
		display_name: "USB audio",
		media_class: "audio",
		kind: "audio",
	},
];

describe("InputPicker — hotplug picker (Task 34)", () => {
	it("renders the hotplug picker with all device groups", () => {
		const { container } = render(InputPicker, {
			props: { devices: DEVICES, activeInput: "video0" },
		});
		const picker = container.querySelector<HTMLElement>(
			'[data-testid="input-picker"]',
		);
		expect(picker).not.toBeNull();
		expect(picker?.textContent).toContain("QA-Cam");
		expect(picker?.textContent).toContain("USB audio");
		// Lucide 1.42.0's shared icon builder (#4409) reorders SVG classes/attributes.
		// Changelog: https://github.com/lucide-icons/lucide/releases/tag/1.42.0
		// Keep the exact 1.46.0 markup, including aria-hidden and every path.
		expect(picker?.outerHTML).toMatchSnapshot();
	});
});

describe("InputPicker — hotplug behaviour", () => {
	it("marks the active device and flags a lost device disabled", () => {
		const lost: CaptureDevice[] = DEVICES.map((d) =>
			d.input_id === "video63" ? { ...d, lost: true } : d,
		);
		const { container } = render(InputPicker, {
			props: {
				devices: lost,
				activeInput: "video0",
				isStreaming: true,
			},
		});
		const active = container.querySelector<HTMLElement>(
			'[data-input-id="video0"]',
		);
		expect(active?.getAttribute("data-active")).toBe("true");

		const lostRow = container.querySelector<HTMLElement>(
			'[data-input-id="video63"]',
		);
		if (!lostRow) throw new Error("lost row not rendered");
		expect(lostRow.getAttribute("data-lost")).toBe("true");
		expect(within(lostRow).getByText(/lost/i)).toBeTruthy();
	});

	it("leads the Lost pill with the unplug glyph the live input list uses", () => {
		const lost: CaptureDevice[] = DEVICES.map((d) =>
			d.input_id === "video63" ? { ...d, lost: true } : d,
		);
		const { container } = render(InputPicker, {
			props: { devices: lost, activeInput: "video0", isStreaming: true },
		});
		const icon = container.querySelector(
			'[data-testid="input-picker-lost-video63"] > svg',
		);
		if (!icon) throw new Error("Lost pill has no leading icon");
		expect(icon.getAttribute("aria-hidden")).toBe("true");
		const unplug = render(Unplug).container.querySelector("svg")?.innerHTML;
		expect(icon.innerHTML).toBe(unplug);
	});

	it("keeps a lost device's Lost pill out from under the row's dimming", () => {
		// An opacity on the pill or any ancestor caps its contrast below AA, and
		// no ink that still reads red wins it back.
		const lost: CaptureDevice[] = DEVICES.map((d) =>
			d.input_id === "video63" ? { ...d, lost: true } : d,
		);
		const { container } = render(InputPicker, {
			props: { devices: lost, activeInput: "video0", isStreaming: true },
		});
		const lostRow = container.querySelector<HTMLElement>(
			'[data-input-id="video63"]',
		);
		if (!lostRow) throw new Error("lost row not rendered");

		const faded: string[] = [];
		for (
			let el: Element | null = within(lostRow).getByText(/lost/i);
			el !== null && el !== lostRow.parentElement;
			el = el.parentElement
		) {
			faded.push(
				...[...el.classList].filter((name) => /^opacity-\d+$/.test(name)),
			);
		}
		expect(faded).toEqual([]);
	});

	it("fires onSwitch for a healthy non-active device while streaming", async () => {
		const onSwitch = vi.fn();
		const { container } = render(InputPicker, {
			props: {
				devices: DEVICES,
				activeInput: "video0",
				isStreaming: true,
				onSwitch,
			},
		});
		const switchBtn = container.querySelector<HTMLButtonElement>(
			'[data-switch-input="video63"]',
		);
		if (!switchBtn) throw new Error("switch button not rendered");
		await fireEvent.click(switchBtn);
		expect(onSwitch).toHaveBeenCalledWith("video63");
	});

	it("disables the audio Switch with a title reason when audioLiveSwitchEnabled is false", () => {
		const { container } = render(InputPicker, {
			props: {
				devices: DEVICES,
				activeInput: "video0",
				isStreaming: true,
				audioLiveSwitchEnabled: false,
			},
		});
		const switchBtn = container.querySelector<HTMLButtonElement>(
			'[data-switch-input="audio:usbaudio"]',
		);
		if (!switchBtn) throw new Error("audio switch button not rendered");
		expect(switchBtn.disabled).toBe(true);
		expect(switchBtn.getAttribute("title")).toMatch(/live audio switching/i);
		// A non-audio source stays switchable — the gate is audio-only.
		const videoBtn = container.querySelector<HTMLButtonElement>(
			'[data-switch-input="video63"]',
		);
		expect(videoBtn?.disabled).toBe(false);
		expect(videoBtn?.getAttribute("title")).toBeNull();
	});

	it("offers an enabled audio Switch once the capability flag is true", async () => {
		const onSwitch = vi.fn();
		const { container } = render(InputPicker, {
			props: {
				devices: DEVICES,
				activeInput: "video0",
				isStreaming: true,
				audioLiveSwitchEnabled: true,
				onSwitch,
			},
		});
		expect(
			container.querySelector('[data-audio-switch-deferred="audio:usbaudio"]'),
		).toBeNull();
		const switchBtn = container.querySelector<HTMLButtonElement>(
			'[data-switch-input="audio:usbaudio"]',
		);
		if (!switchBtn) throw new Error("audio switch button not rendered");
		expect(switchBtn.disabled).toBe(false);
		await fireEvent.click(switchBtn);
		expect(onSwitch).toHaveBeenCalledWith("audio:usbaudio");
	});

	it("renders an empty state when no sources are present", () => {
		const { container } = render(InputPicker, {
			props: { devices: [] },
		});
		const picker = container.querySelector<HTMLElement>(
			'[data-testid="input-picker"]',
		);
		expect(picker?.querySelector("[data-input-id]")).toBeNull();
		expect(picker?.textContent ?? "").toMatch(/no input sources/i);
	});
});
