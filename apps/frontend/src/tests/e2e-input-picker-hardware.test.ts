import fs from "node:fs";
import path from "node:path";
import { hardwareTypeSchema } from "@ceraui/rpc/schemas";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	detachUi,
	finalizeHardwareReceipt,
	InputSwitchProof,
} from "../../tests/e2e/helpers/input-picker-hardware";

const primary = "/dev/video0";
const target = "/dev/video1";
const config = {
	deviceUrl: "https://rock.test/",
	primaryInputId: primary,
	targetInputId: target,
};
const socket = "wss://rock.test/ws?ui_build=bench";
const request = {
	id: "req_2_10",
	path: ["streaming", "switchInput"],
	input: { input_id: target },
};
const result = { success: true, active_input: target, gap_ms: 67 };
const reply = { id: request.id, result };

function devices(seq: number, ...ids: string[]) {
	return {
		seq,
		devices: {
			engine: "cerastream",
			devices: ids.map((id) => ({
				input_id: id,
				device_path: id,
				display_name: id,
				media_class: "video",
				kind: "mjpeg",
			})),
		},
	};
}

function sources(seq: number, ...ids: string[]) {
	return {
		seq,
		sources: {
			hardware: "rk3588",
			sources: ids.map((id) => ({
				id,
				origin: "capture",
				displayName: id,
				devicePath: id,
				kind: "mjpeg",
				pipelineId: "usb_mjpeg",
				modes: [],
				audioKind: "none",
				supportsAudio: false,
				supportsResolutionOverride: true,
				supportsFramerateOverride: true,
				available: true,
			})),
		},
	};
}

function status(seq: number, active: string, ...ids: string[]) {
	return {
		seq,
		status: {
			is_streaming: true,
			active_encode: {
				codec: "h264",
				resolution: "1920x1080",
				framerate: 30,
				active_input: active,
				switch_targets: ids.map((input_id) => ({ input_id, kind: "capture" })),
			},
		},
	};
}

function inventory(hardware: string, seq: number, ...ids: string[]) {
	const frame = sources(seq, ...ids);
	frame.sources.hardware = hardware;
	return frame;
}

function baseline(hardware = "rk3588") {
	const proof = new InputSwitchProof(config);
	proof.open(socket);
	proof.receive(devices(1, primary));
	proof.receive(inventory(hardware, 1, primary));
	proof.receive(status(1, primary, primary));
	proof.beginAttach();
	return proof;
}

function attached(hardware = "rk3588") {
	const proof = baseline(hardware);
	proof.receive(devices(2, primary, target));
	proof.receive(inventory(hardware, 2, primary, target));
	proof.receive(status(2, primary, primary, target));
	proof.beginSwitch();
	return proof;
}

function active(hardware = "rk3588") {
	const proof = attached(hardware);
	proof.send(request);
	proof.receive(reply);
	proof.receive(status(3, target, primary, target));
	proof.beginDetach();
	return proof;
}

it.each(hardwareTypeSchema.options)(
	"records the reported %s class after a complete physical switch",
	(hardware) => {
		const proof = active(hardware);
		proof.receive(devices(3, primary));
		proof.receive(inventory(hardware, 3, primary));
		proof.receive(status(4, primary, primary));
		expect(proof.detach()?.continuedInput).toBe(primary);
		expect(proof.gap()).toBe(67);
		expect(proof.deviceClass).toBe(hardware);
	},
);

it.each([undefined, "mock", "n100"])(
	"rejects a missing, invalid or changed class %s even after recovery",
	(hardware) => {
		const proof = active();
		proof.receive(devices(3, primary));
		proof.receive(sources(3, primary));
		proof.receive(status(4, primary, primary));
		expect(proof.detach()?.continuedInput).toBe(primary);
		const next = sources(4, primary);
		if (hardware === undefined)
			Reflect.deleteProperty(next.sources, "hardware");
		else next.sources.hardware = hardware;
		proof.receive(next);
		proof.receive(sources(5, primary));
		expect(() => proof.detach()).toThrow(/inventory/);
	},
);

it.each([
	["dev", "emit"],
	["streaming", "setMockDeviceAttached"],
	["streaming", "setMockHardware"],
])("rejects simulated evidence from %s.%s", (group, method) => {
	const proof = baseline("generic");
	proof.send({ id: "mock", path: [group, method] });
	expect(() => proof.attached()).toThrow(/mock/i);
});

it.each(["test", "network", "audio"])(
	"refuses device kind %s disguised as a video capture",
	(kind) => {
		const proof = baseline();
		const next = devices(2, primary, target);
		for (const row of next.devices.devices) {
			if (row.input_id === target) row.kind = kind;
		}
		proof.receive(next);
		expect(() => proof.attached()).toThrow(/inventory/);
	},
);

it.each(["stableId", "physicalGroupId"])(
	"rejects a target sharing the primary device's %s across inventories",
	(field) => {
		const proof = baseline();
		const next = devices(2, primary, target);
		for (const row of next.devices.devices) {
			if (row.input_id === primary)
				Object.assign(row, { stable_id: "same", physical_group_id: "same" });
		}
		proof.receive(next);
		const snapshot = sources(2, primary, target);
		for (const row of snapshot.sources.sources) {
			if (row.id === target) Object.assign(row, { [field]: "same" });
		}
		proof.receive(snapshot);
		expect(() => proof.attached()).toThrow(/inventory/);
	},
);

it("rejects an absent signal on the active primary", () => {
	const proof = baseline();
	const next = sources(2, primary);
	for (const row of next.sources.sources)
		Object.assign(row, { signal: "absent" });
	proof.receive(next);
	expect(() => proof.attached()).toThrow(/inventory/);
});

it("rejects a detached camera still present under its physical group", () => {
	const proof = attached();
	const next = devices(3, primary, target);
	for (const row of next.devices.devices) {
		if (row.input_id === target)
			Object.assign(row, { physical_group_id: "usb:1-2" });
	}
	proof.receive(next);
	proof.send(request);
	proof.receive(reply);
	proof.receive(status(3, target, primary, target));
	proof.beginDetach();
	const after = devices(4, primary, "/dev/video7");
	for (const row of after.devices.devices) {
		if (row.input_id !== primary)
			Object.assign(row, { physical_group_id: "usb:1-2" });
	}
	proof.receive(after);
	proof.receive(sources(3, primary));
	proof.receive(status(4, primary, primary));
	expect(() => proof.detach()).toThrow(/inventory/);
});

const identities = [
	{ device: "physical_group_id", source: "physicalGroupId", value: "usb:1-2" },
	{ device: "stable_id", source: "stableId", value: "serial-1" },
];
const alias = "/dev/video7";

for (const { device, source, value } of identities) {
	for (const side of ["devices", "sources"]) {
		it.each(["alias", "identity"])(
			`rejects ${device} alias in ${side} with %s first`,
			(first) => {
				const proof = active();
				const inDevices = side === "devices";
				const video = devices(3, primary, inDevices ? alias : target);
				const capture = sources(3, primary, inDevices ? target : alias);
				for (const row of video.devices.devices) {
					if (row.input_id !== primary) Object.assign(row, { [device]: value });
				}
				for (const row of capture.sources.sources) {
					if (row.id !== primary) Object.assign(row, { [source]: value });
				}
				const videoFirst = inDevices === (first === "alias");
				proof.receive(videoFirst ? video : capture);
				proof.receive(videoFirst ? capture : video);
				proof.receive(inDevices ? sources(4, primary) : devices(4, primary));
				proof.receive(status(4, primary, primary));
				expect(() => proof.detach()).toThrow(/inventory/);
			},
		);
	}

	it(`revokes provisional removal when a lost row reveals ${device}`, () => {
		const proof = active();
		const video = devices(3, primary, alias);
		for (const row of video.devices.devices) {
			if (row.input_id === alias) Object.assign(row, { [device]: value });
		}
		proof.receive(video);
		proof.receive(sources(3, primary));
		proof.receive(status(4, primary, primary));
		expect(proof.detach()?.realDetachRemoved).toBe(true);
		const lost = sources(4, primary, target);
		for (const row of lost.sources.sources) {
			if (row.id === target)
				Object.assign(row, { lost: true, available: false, [source]: value });
		}
		proof.receive(lost);
		proof.receive(status(5, primary, primary));
		expect(() => proof.detach()).toThrow(/inventory/);
	});
}

it("uses only the latest inventory when a late identity confirms clean removal", () => {
	const proof = active();
	const video = devices(3, primary, alias);
	for (const row of video.devices.devices) {
		if (row.input_id === alias)
			Object.assign(row, { physical_group_id: "usb:1-2" });
	}
	proof.receive(video);
	proof.receive(devices(4, primary));
	const capture = sources(3, primary, target);
	for (const row of capture.sources.sources) {
		if (row.id === target) Object.assign(row, { physicalGroupId: "usb:1-2" });
	}
	proof.receive(capture);
	proof.receive(sources(4, primary));
	proof.receive(status(4, primary, primary));
	expect(proof.detach()?.realDetachRemoved).toBe(true);
});

it.each([
	["raw_video", ""],
	["unknown", "usb_mjpeg"],
	["usb", "usb_mjpeg"],
	["other", "usb_mjpeg"],
	["test", "test"],
	["mjpeg", "libuvch264"],
])("rejects impossible available source %s on %s", (kind, pipelineId) => {
	const proof = baseline();
	const next = sources(2, primary, target);
	for (const row of next.sources.sources) {
		if (row.id === target) Object.assign(row, { kind, pipelineId });
	}
	proof.receive(next);
	expect(() => proof.attached()).toThrow(/inventory/);
});

it.each(["raw_video", "unknown", "uvc_h264"])(
	"rejects device kind %s contradicting the available MJPEG camera",
	(kind) => {
		const proof = baseline();
		const next = devices(2, primary, target);
		for (const row of next.devices.devices) {
			if (row.input_id === target) row.kind = kind;
		}
		proof.receive(sources(2, primary, target));
		proof.receive(next);
		proof.receive(status(2, primary, primary, target));
		expect(() => proof.attached()).toThrow(/inventory/);
	},
);

it.each([
	["hdmi", "hdmi", "hdmi"],
	["camlink", "camlink", "camlink"],
	["uvc_h264", "uvc_h264", "libuvch264"],
	["uvc_h265", "uvc_h265", "libuvch264"],
	["usb", "mjpeg", "usb_mjpeg"],
	["other", "uvc_h264", "libuvch264"],
])("routes %s to %s capture", (deviceKind, kind, pipelineId) => {
	const proof = baseline();
	const video = devices(2, primary, target);
	for (const row of video.devices.devices) {
		if (row.input_id === target) row.kind = deviceKind;
	}
	const capture = sources(2, primary, target);
	for (const row of capture.sources.sources) {
		if (row.id === target) Object.assign(row, { kind, pipelineId });
	}
	proof.receive(video);
	proof.receive(capture);
	proof.receive(status(2, primary, primary, target));
	expect(proof.attached()).toBe(true);
});

it("does not admit an unavailable target on a supported class", () => {
	const proof = baseline("n100");
	proof.receive(devices(2, primary, target));
	const next = inventory("n100", 2, primary, target);
	for (const row of next.sources.sources) {
		if (row.id === target) row.available = false;
	}
	proof.receive(next);
	proof.receive(status(2, primary, primary, target));
	expect(proof.attached()).toBe(false);
});

it("requires both fresh inventories and a real capture leg", () => {
	const proof = baseline();
	proof.receive(sources(2, primary, target));
	expect(proof.attached()).toBe(false);
	proof.receive(devices(2, primary, target));
	expect(proof.attached()).toBe(false);
	const synthetic = status(2, primary, primary, target);
	for (const leg of synthetic.status.active_encode.switch_targets) {
		if (leg.input_id === target) leg.kind = "synthetic";
	}
	proof.receive(synthetic);
	expect(proof.attached()).toBe(false);
});

it("does not reuse a roster that predates physical attachment", () => {
	const proof = baseline();
	proof.receive(status(2, primary, primary, target));
	proof.receive(devices(2, primary, target));
	proof.receive(sources(2, primary, target));
	expect(proof.attached()).toBe(false);
	proof.receive(status(3, primary, primary, target));
	expect(proof.attached()).toBe(true);
});

it("rejects two IDs for the same physical capture", () => {
	const proof = baseline();
	const next = devices(2, primary, target);
	for (const camera of next.devices.devices) {
		Object.assign(camera, { physical_group_id: "usb:1-1" });
	}
	proof.receive(next);
	expect(() => proof.attached()).toThrow(/inventory/);
});

it.each([undefined, null, -1, 68, Infinity, NaN, "0", 0.5])(
	"rejects missing or invalid backend timing %s even with a success result",
	(gap_ms) => {
		const proof = attached();
		proof.send(request);
		proof.receive({ ...reply, result: { ...result, gap_ms } });
		expect(() => proof.gap()).toThrow(/reply/);
	},
);

it("accepts explicit zero only from the matching successful command", () => {
	const proof = attached();
	proof.send(request);
	proof.receive({ ...reply, id: "another" });
	expect(proof.gap()).toBeUndefined();
	proof.receive({ ...reply, result: { ...result, gap_ms: 0 } });
	expect(proof.gap()).toBe(0);
});

it.each([
	{ ...reply, error: "failed" },
	{ ...reply, result: { ...result, success: false } },
	{ ...reply, result: { ...result, active_input: primary } },
])("rejects unsuccessful or misdirected replies", (message) => {
	const proof = attached();
	proof.send(request);
	proof.receive(message);
	expect(() => proof.gap()).toThrow(/reply/);
});

it("does not reuse an early response or a status predating the switch", () => {
	const proof = attached();
	proof.receive(reply);
	expect(proof.gap()).toBeUndefined();
	expect(() => proof.beginDetach()).toThrow();
});

it("requires the selected target on air, not just a reply", () => {
	const proof = attached();
	proof.send(request);
	proof.receive(reply);
	expect(() => proof.beginDetach()).toThrow();
});

it("rejects activation with no target in the authoritative roster", () => {
	const proof = attached();
	proof.send(request);
	proof.receive(reply);
	proof.receive(status(3, target, primary));
	expect(proof.active()).toBe(false);
});

it("does not count a camera alias remaining in the session as removal", () => {
	const proof = active();
	proof.receive(devices(3, primary));
	proof.receive(sources(3, primary));
	proof.receive(status(4, primary, primary, "video1"));
	expect(proof.detach()).toBeUndefined();
});

it("does not reuse the first detach verdict after the source list changes", () => {
	const proof = active();
	proof.receive(devices(3, primary));
	proof.receive(sources(3, primary));
	proof.receive(status(4, primary, primary));
	expect(proof.detach()?.realDetachRemoved).toBe(true);
	const next = sources(4, primary, target);
	for (const row of next.sources.sources) {
		if (row.id === target) Object.assign(row, { lost: true, available: false });
	}
	proof.receive(next);
	expect(proof.detach()).toBeUndefined();
	proof.receive(status(5, primary, primary));
	expect(proof.detach()?.realDetachLostBroadcast).toBe(true);
});

it("does not mistake a primary-device replacement for continued capture", () => {
	const proof = baseline();
	const before = devices(2, primary, target);
	for (const row of before.devices.devices) {
		if (row.input_id === primary)
			Object.assign(row, { stable_id: "primary-a" });
	}
	proof.receive(before);
	proof.receive(sources(2, primary, target));
	proof.receive(status(2, primary, primary, target));
	proof.beginSwitch();
	proof.send(request);
	proof.receive(reply);
	proof.receive(status(3, target, primary, target));
	proof.beginDetach();
	const after = devices(3, primary);
	for (const row of after.devices.devices) {
		Object.assign(row, { stable_id: "primary-b" });
	}
	proof.receive(after);
	proof.receive(sources(3, primary));
	proof.receive(status(4, primary, primary));
	expect(() => proof.detach()).toThrow(/inventory/);
});

it("rejects a stop or disconnect even after provisional recovery", () => {
	for (const fault of ["stop", "disconnect", "reattach"]) {
		const proof = active();
		proof.receive(devices(3, primary));
		proof.receive(sources(3, primary));
		proof.receive(status(4, primary, primary));
		expect(proof.detach()?.continuedInput).toBe(primary);
		if (fault === "disconnect") proof.disconnect();
		if (fault === "stop")
			proof.receive({ seq: 5, status: { stream_lifecycle: "stopping" } });
		if (fault === "reattach") proof.receive(devices(4, primary, target));
		expect(() => proof.detach()).toThrow();
	}
});

it("refuses empty discovery and a missing device list", () => {
	const proof = active();
	proof.receive(sources(3));
	proof.receive(status(4, "standby"));
	expect(() => proof.detach()).toThrow(/inventory/);
});

function lostTarget(seq: number) {
	const lost = sources(seq, primary, target);
	for (const row of lost.sources.sources) {
		if (row.id === target) Object.assign(row, { available: false, lost: true });
	}
	return lost;
}

function receiptTrial(lost = false) {
	const root = path.resolve(import.meta.dirname, "../../test-results");
	fs.mkdirSync(root, { recursive: true });
	const dir = fs.mkdtempSync(path.join(root, "receipt-"));
	onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
	const artifactPath = path.join(dir, "input-picker-hardware.json");
	const proof = active();
	proof.receive(devices(3, primary));
	proof.receive(lost ? lostTarget(3) : sources(3, primary));
	proof.receive(status(4, primary, primary));

	const copies: string[] = [];
	const published: boolean[] = [];
	let cancelled = false;
	const reporter: Parameters<typeof finalizeHardwareReceipt>[0] = {
		get status(): "interrupted" | "passed" {
			return cancelled ? "interrupted" : "passed";
		},
		attach(name, options) {
			expect(name).toBe("input-picker-hardware");
			expect(options?.contentType).toBe("application/json");
			const bytes = options?.path
				? fs.readFileSync(options.path)
				: options?.body;
			if (!bytes) throw new Error("No attachment bytes");
			copies.push(bytes.toString());
			published.push(fs.existsSync(artifactPath));
			return Promise.resolve();
		},
	};
	const save = reporter.attach;
	function finish(
		during: () => void,
		ui: "removed" | "lost-disabled" = "removed",
	) {
		reporter.attach = async (name, options) => {
			await save(name, options);
			during();
		};
		return finalizeHardwareReceipt(reporter, {
			artifactPath,
			config,
			proof,
			switchGapMs: 67,
			ui,
		});
	}
	function checkDiagnostic() {
		expect(copies).toHaveLength(1);
		expect.soft(published).toEqual([false]);
		expect(JSON.parse(copies.join(""))).toEqual({
			status: "provisional",
			scope: "device-status-only",
			primaryInputId: primary,
			targetInputId: target,
		});
	}
	return {
		artifactPath,
		proof,
		finish,
		checkDiagnostic,
		cancel() {
			cancelled = true;
		},
	};
}

it.each([
	"standby",
	"stale",
	"malformed",
	"disconnect",
	"changed outcome",
	"attach rejection",
	"interrupted",
	"dirty failure",
])("leaves no passing receipt during or after %s", async (fault) => {
	const trial = receiptTrial();
	const { proof, artifactPath } = trial;
	let changedToLost: boolean | undefined;
	const result = trial.finish(() => {
		if (fault === "standby") proof.receive(status(5, "standby"));
		if (fault === "stale") proof.receive(status(4, primary, primary));
		if (fault === "malformed") {
			const next = status(5, primary, primary);
			Object.assign(next.status.active_encode, { capture: { live_inputs: 1 } });
			proof.receive(next);
		}
		if (fault === "disconnect") proof.disconnect();
		if (fault === "changed outcome") {
			proof.receive(lostTarget(4));
			proof.receive(status(5, primary, primary));
			changedToLost = proof.detach()?.realDetachLostBroadcast;
		}
		if (fault === "attach rejection") throw new Error("attachment rejected");
		if (fault === "interrupted") trial.cancel();
		if (fault === "dirty failure") {
			fs.writeFileSync(artifactPath, "partial");
			throw new Error("attachment aborted");
		}
	});
	await expect(result).rejects.toThrow();
	if (fault === "changed outcome") expect(changedToLost).toBe(true);
	expect(fs.existsSync(artifactPath)).toBe(false);
	trial.checkDiagnostic();
});

it("removes a partially written standalone receipt", async () => {
	const trial = receiptTrial();
	const write = fs.writeFileSync;
	const failure = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
		write(trial.artifactPath, "partial");
		throw new Error("write interrupted");
	});
	try {
		await expect(trial.finish(() => undefined)).rejects.toThrow(
			"write interrupted",
		);
		expect(fs.existsSync(trial.artifactPath)).toBe(false);
		trial.checkDiagnostic();
	} finally {
		failure.mockRestore();
	}
});

it.each([
	{ lost: false, ui: "removed" },
	{ lost: true, ui: "removed" },
	{ lost: true, ui: "lost-disabled" },
] as const)("publishes $ui (lost: $lost)", async ({ lost, ui }) => {
	const trial = receiptTrial(lost);
	const start = new Date().toISOString();
	await trial.finish(() => {
		trial.proof.receive({ seq: 5, status: { is_streaming: true } });
	}, ui);
	const end = new Date().toISOString();
	const receipt = JSON.parse(fs.readFileSync(trial.artifactPath, "utf8"));
	const generatedAt = new Date(receipt.generatedAt).toISOString();
	expect(start <= generatedAt && generatedAt <= end).toBe(true);
	expect(receipt).toEqual({
		schemaVersion: 1,
		status: "passed",
		scope: "device-status-only",
		deviceClass: "rk3588",
		uiOrigin: "https://rock.test",
		rpcWebSocketOrigin: "wss://rock.test",
		primaryInputId: primary,
		targetInputId: target,
		observed: {
			realAttach: true,
			switchSuccess: true,
			switchGapMs: 67,
			switchGapSource: "backend-command",
			targetBecameActive: true,
			realDetachLostBroadcast: lost,
			realDetachRemoved: !lost,
			continuedInput: primary,
			detachUi: ui,
			continuedStreaming: true,
		},
		generatedAt,
	});
	trial.checkDiagnostic();
});

it("withholds the detach receipt on standby until the primary returns", () => {
	const proof = active();
	proof.receive(devices(3, primary));
	proof.receive(sources(3, primary));
	proof.receive(status(4, "standby"));
	expect(proof.detach()).toBeUndefined();
	proof.receive(status(5, primary, primary));
	expect(proof.detach()?.continuedInput).toBe(primary);
	proof.receive(status(6, "standby"));
	expect(proof.detach()).toBeUndefined();
});

it("does not accept a standby status that still carries live target frames", () => {
	const proof = active();
	proof.receive(devices(3, primary));
	proof.receive(sources(3, primary));
	const next = status(4, "standby");
	Object.assign(next.status.active_encode, {
		capture: {
			state: "standby",
			live_inputs: [target],
			degraded_inputs: [],
			failover_rate_policy: "retime",
		},
	});
	proof.receive(next);
	expect(proof.detachObservation()).toBeUndefined();
	expect(proof.detach()).toBeUndefined();
});

it("accepts lost + disabled with measured 67 ms and primary recovery", () => {
	const proof = active();
	const lost = sources(3, primary, target);
	for (const row of lost.sources.sources) {
		if (row.id === target) Object.assign(row, { available: false, lost: true });
	}
	proof.receive(lost);
	proof.receive(devices(3, primary));
	proof.receive(status(4, primary, primary));
	expect(proof.gap()).toBe(67);
	expect(proof.detach()).toEqual({
		realDetachLostBroadcast: true,
		realDetachRemoved: false,
		continuedInput: primary,
	});
	expect(
		detachUi(true, { rows: 1, buttons: 1, disabled: true, active: false }),
	).toBe("lost-disabled");
});

it("requires post-unplug live evidence even when both inventories drop the target", () => {
	const proof = active();
	proof.receive(status(4, primary, primary));
	proof.receive(sources(3, primary));
	expect(proof.detach()).toBeUndefined();
	proof.receive(devices(3, primary));
	expect(proof.detach()).toBeUndefined();
	proof.receive(status(5, primary, primary, target));
	expect(proof.detach()).toBeUndefined();
	proof.receive(status(6, "standby"));
	expect(proof.detachObservation()).toEqual({
		realDetachLostBroadcast: false,
		realDetachRemoved: true,
		continuedInput: "standby",
	});
	expect(proof.detach()).toBeUndefined();
	expect(
		detachUi(false, { rows: 0, buttons: 0, disabled: false, active: false }),
	).toBe("removed");
});

it.each([
	{ rows: 1, buttons: 1, disabled: false, active: false },
	{ rows: 1, buttons: 0, disabled: false, active: true },
	{ rows: 0, buttons: 1, disabled: true, active: false },
])("does not accept a remaining action or active target", (ui) => {
	expect(detachUi(true, ui)).toBeUndefined();
	expect(detachUi(false, ui)).toBeUndefined();
});

it.each([
	"wss://other.test/ws",
	"ws://rock.test/ws",
	"wss://rock.test/preview",
])("does not use a socket at %s", (url) => {
	const proof = new InputSwitchProof(config);
	expect(proof.open(url)).toBe(false);
	expect(() => proof.beginAttach()).toThrow();
});

it.each(["close", "replace", "stale", "stop", "missing roster"])(
	"cannot recover a passing verdict after %s",
	(reason) => {
		const proof = active();
		if (reason === "close") proof.disconnect();
		if (reason === "replace") proof.open(socket);
		if (reason === "stale") proof.receive(sources(2, primary));
		if (reason === "stop")
			proof.receive({ seq: 4, status: { is_streaming: false } });
		if (reason === "missing roster") {
			const frame = status(4, primary);
			Reflect.deleteProperty(frame.status.active_encode, "switch_targets");
			proof.receive(frame);
		}
		proof.receive(devices(3, primary));
		proof.receive(sources(3, primary));
		proof.receive(status(5, primary, primary));
		expect(() => proof.detach()).toThrow();
	},
);

it("accepts login snapshots but requires sequenced changes on the same socket", () => {
	const proof = new InputSwitchProof(config);
	proof.open(socket);
	proof.receive({ status: { is_streaming: true } });
	proof.receive({ status: status(1, primary, primary).status });
	proof.receive({ sources: sources(1, primary).sources });
	expect(proof.ready()).toBe(false);
	proof.receive({ devices: devices(1, primary).devices });
	proof.beginAttach();
	proof.receive({ sources: sources(2, primary, target).sources });
	expect(() => proof.attached()).toThrow(/sequence/);
});

function initialCapture(live?: string[], state = "normal") {
	const proof = new InputSwitchProof(config);
	proof.open(socket);
	proof.receive(devices(1, primary));
	proof.receive(sources(1, primary));
	const initial = status(1, primary, primary);
	if (live) {
		Object.assign(initial.status.active_encode, {
			capture: {
				state,
				live_inputs: live,
				degraded_inputs: [],
				failover_rate_policy: "retime",
			},
		});
	}
	proof.receive(initial);
	return proof;
}

for (const partial of [false, true]) {
	it.each([target, "video1"])(
		`rejects live target %s before attach (partial status: ${partial})`,
		(id) => {
			const proof = initialCapture([primary, id]);
			if (partial) proof.receive({ seq: 2, status: { is_streaming: true } });
			expect(proof.ready()).toBe(true);
			expect(() => proof.beginAttach()).toThrow(
				"Missing primary-only baseline",
			);
		},
	);
}

for (const order of ["devices", "sources"]) {
	it.each(["legacy", "normal", "degraded"])(
		`requires fresh join after %s baseline with ${order} first`,
		(state) => {
			const proof =
				state === "legacy"
					? initialCapture()
					: initialCapture(
							state === "degraded" ? [primary, "backup"] : [primary],
							state,
						);
			proof.beginAttach();
			proof.receive(status(2, primary, primary, target));
			const video = devices(2, primary, target);
			const capture = sources(2, primary, target);
			proof.receive(order === "devices" ? video : capture);
			expect(proof.attached()).toBe(false);
			proof.receive(order === "devices" ? capture : video);
			expect(proof.attached()).toBe(false);
			proof.receive(status(3, primary, primary, target));
			expect(proof.attached()).toBe(true);
			proof.beginSwitch();
			proof.send(request);
			proof.receive(reply);
			proof.receive(status(4, target, primary, target));
			expect(proof.active()).toBe(true);
		},
	);
}

it("rejects a pre-existing target before the operator is asked to attach", () => {
	const proof = new InputSwitchProof(config);
	proof.open(socket);
	proof.receive(devices(1, primary, target));
	proof.receive(sources(1, primary, target));
	proof.receive(status(1, primary, primary));
	expect(() => proof.beginAttach()).toThrow();
});

it.each([
	{ ...request, input: { input_id: primary } },
	{ ...request, id: "" },
	{ ...request, path: ["streaming", "stop"] },
])("rejects a different or malformed switch command", (message) => {
	const proof = attached();
	proof.send(message);
	proof.receive(reply);
	expect(() => proof.gap()).toThrow();
});

it("requires activation after the reply, not during the request", () => {
	const proof = attached();
	proof.send(request);
	proof.receive(status(3, target, primary, target));
	proof.receive(reply);
	expect(proof.active()).toBe(false);
});

it("rejects a duplicate request ID from an unrelated outstanding RPC", () => {
	const proof = attached();
	proof.send({ id: request.id, path: ["status", "get"] });
	proof.send(request);
	proof.receive(reply);
	expect(() => proof.gap()).toThrow();
});

it("cannot combine a stopped session with a simultaneous sources update", () => {
	const proof = active();
	proof.receive(devices(3, primary));
	proof.receive({ ...sources(3, primary), status: { is_streaming: false } });
	proof.receive(status(4, primary, primary));
	expect(() => proof.detach()).toThrow();
});

it("does not credit another camera taking the selected node", () => {
	const proof = attached();
	proof.send(request);
	proof.receive(reply);
	const changed = devices(3, primary, target);
	for (const item of changed.devices.devices) {
		if (item.input_id === target) item.device_path = "/dev/video8";
	}
	proof.receive(changed);
	proof.receive(status(3, target, primary, target));
	expect(() => proof.beginDetach()).toThrow();
});

it("does not credit a target reappearing under another ID", () => {
	const proof = active();
	proof.receive(devices(3, primary));
	const next = sources(3, primary, "other");
	for (const row of next.sources.sources) {
		if (row.id === "other") Object.assign(row, { previousIds: [target] });
	}
	proof.receive(next);
	proof.receive(status(4, primary, primary));
	expect(() => proof.detach()).toThrow();
});

it.each(["standby", primary])(
	"rejects contradictory capture evidence on %s",
	(id) => {
		const proof = active();
		proof.receive(devices(3, primary));
		proof.receive(sources(3, primary));
		const next = status(4, id, primary);
		Object.assign(next.status.active_encode, {
			capture: {
				state: id === primary ? "normal" : "standby",
				live_inputs: id === primary ? [primary] : [],
				degraded_inputs: [],
				failover_rate_policy: "retime",
				active_source: {
					input_id: target,
					width: 1920,
					height: 1080,
					framerate: 30,
					retimed: false,
					rescaled: false,
				},
			},
		});
		proof.receive(next);
		expect(proof.detachObservation()).toBeUndefined();
		expect(proof.detach()).toBeUndefined();
	},
);
