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

const liveNull = { is_streaming: true, active_encode: null } as const;

it("waits through a null encode but cannot use a target seen before the reply", () => {
	const proof = attached();
	proof.send(request);
	proof.receive({ seq: 3, status: liveNull });
	expect(proof.gap()).toBeUndefined();
	expect(proof.active()).toBe(false);
	proof.receive(status(4, target, primary, target));
	proof.receive(reply);
	expect(proof.gap()).toBe(67);
	expect(proof.active()).toBe(false);
	expect(() => proof.beginDetach()).toThrow("Target never became active");
	proof.receive(status(5, target, primary, target));
	expect(proof.active()).toBe(true);
});

it("keeps switch timing but waits for the target through repeated null encodes", () => {
	const proof = attached();
	proof.send(request);
	proof.receive(reply);
	for (const seq of [3, 4]) {
		proof.receive({
			seq,
			status: { ...liveNull, stream_lifecycle: "streaming" },
		});
		expect(proof.gap()).toBe(67);
		expect(proof.active()).toBe(false);
	}
	expect(() => proof.beginDetach()).toThrow("Target never became active");
	proof.receive(status(5, target, primary, target));
	expect(proof.active()).toBe(true);
});

it("revokes an active target on null, not omission, until fresh target evidence", () => {
	const proof = attached();
	proof.send(request);
	proof.receive(reply);
	proof.receive(status(3, target, primary, target));
	expect(proof.active()).toBe(true);
	proof.receive({ seq: 4, status: { is_streaming: true } });
	expect(proof.active()).toBe(true);
	proof.receive({ seq: 5, status: liveNull });
	expect(proof.gap()).toBe(67);
	expect(proof.active()).toBe(false);
	proof.receive({ seq: 6, status: { is_streaming: true } });
	expect(proof.active()).toBe(false);
	expect(() => proof.beginDetach()).toThrow("Target never became active");
	proof.receive(status(7, target, primary, target));
	expect(proof.active()).toBe(true);
	proof.beginDetach();
});

it("rejects target evidence reusing the null encode sequence", () => {
	const proof = attached();
	proof.send(request);
	proof.receive(reply);
	proof.receive({ seq: 3, status: liveNull });
	proof.receive(status(3, target, primary, target));
	proof.receive(status(4, target, primary, target));
	expect(() => proof.active()).toThrow(/sequence/);
});

it.each([
	{ when: "before attachment", setup: initialCapture, seq: 2 },
	{ when: "during attachment", setup: baseline, seq: 2 },
	{ when: "between click and send", setup: attached, seq: 3 },
	{ when: "after detach begins", setup: active, seq: 4 },
])("rejects a null encode $when", ({ setup, seq }) => {
	const proof = setup();
	proof.receive({ seq, status: liveNull });
	proof.receive(status(seq + 1, primary, primary));
	expect(() => proof.gap()).toThrow(/Missing live encode/);
});

it.each([
	{ active_encode: null },
	{ ...liveNull, is_streaming: false },
	{ ...liveNull, stream_lifecycle: "stopping" },
])("cannot recover from null without uninterrupted streaming: %j", (frame) => {
	const proof = attached();
	proof.send(request);
	proof.receive(reply);
	proof.receive({ seq: 3, status: frame });
	proof.receive(status(4, target, primary, target));
	expect(() => proof.active()).toThrow();
});

function listedCamera(id: string, kind: "mjpeg" | "uvc_h264", fps = 30) {
	const media_type = kind === "mjpeg" ? "image/jpeg" : "video/x-h264";
	const pipelineId = kind === "mjpeg" ? "v4l_mjpeg" : "libuvch264";
	const size = { width: 1920, height: 1080, media_type };
	const caps = [{ ...size, framerate: `${fps}/1` }];
	const rung = { ...size, framerates: fps === 15 ? [] : [fps] };
	const family = {
		inputMode: kind,
		mediaType: media_type,
		pipelineId,
		modes: [fps === 15 ? { ...rung, other_framerates: [15] } : rung],
	};
	const device = {
		input_id: id,
		device_path: id,
		display_name: id,
		media_class: "video",
		kind,
		signal: "present",
		caps,
		modes: [{ media_type, pipeline_kind: kind, caps }],
	};
	const source = {
		id,
		devicePath: id,
		displayName: id,
		origin: "capture",
		kind,
		signal: "present",
		available: true,
		audioKind: "none",
		supportsAudio: false,
		supportsResolutionOverride: true,
		supportsFramerateOverride: true,
		defaultResolution: "1080p",
		defaultFramerate: 30,
		pipelineId,
		modes: family.modes,
		selectedInputMode: kind,
		inputModes: [family],
	};
	return { device, source, family, rung };
}

function primaryTrial(
	camera: ReturnType<typeof listedCamera>,
	row: Record<string, unknown> = {},
) {
	const proof = new InputSwitchProof(config);
	proof.open(socket);
	proof.receive({
		seq: 1,
		devices: { engine: "cerastream", devices: [camera.device] },
	});
	const sources = [{ ...camera.source, ...row }];
	const frame = { seq: 1, sources: { hardware: "n100", sources } };
	proof.receive(JSON.parse(JSON.stringify(frame)));
	proof.receive(status(1, primary, primary));
	return proof;
}

const jpeg = listedCamera(primary, "mjpeg");

it("accepts an available V4L JPEG primary with its selected capture mode", () => {
	const proof = primaryTrial(jpeg);
	expect(proof.ready()).toBe(true);
	proof.beginAttach();
});

it.each([30, 15])("attaches a %i fps V4L JPEG target beside H.264", (fps) => {
	const a = listedCamera(primary, "uvc_h264");
	const b = listedCamera(target, "mjpeg", fps);
	const proof = primaryTrial(a);
	proof.beginAttach();
	proof.receive({
		seq: 2,
		devices: { engine: "cerastream", devices: [a.device, b.device] },
	});
	proof.receive({
		seq: 2,
		sources: { hardware: "n100", sources: [a.source, b.source] },
	});
	expect(proof.attached()).toBe(false);
	proof.receive(status(2, primary, primary, target));
	expect(proof.attached()).toBe(true);
	proof.beginSwitch();
});

const { family, rung } = jpeg;
const usbFamily = { ...family, pipelineId: "usb_mjpeg" };

it.each([
	["bare pipeline", { selectedInputMode: undefined, inputModes: undefined }],
	["missing selection", { selectedInputMode: undefined }],
	["wrong selection", { selectedInputMode: "uvc_h264" }],
	["missing families", { inputModes: undefined }],
	["missing pipeline", { pipelineId: undefined }],
	["wrong pipeline", { pipelineId: "libuvch264" }],
	["duplicate JPEG", { inputModes: [family, family] }],
	["competing JPEG", { inputModes: [family, usbFamily] }],
] as const)("rejects V4L JPEG evidence with %s", (_, row) => {
	const proof = primaryTrial(jpeg, row);
	expect(() => proof.ready()).toThrow("Invalid source inventory");
});

it.each([
	["missing mode", { inputMode: undefined }],
	["wrong mode", { inputMode: "uvc_h264" }],
	["wrong media", { mediaType: "video/x-h264" }],
	["missing pipeline", { pipelineId: undefined }],
	["conflicting pipeline", usbFamily],
	["empty ladder", { modes: [] }],
	["invalid width", { modes: [{ ...rung, width: 0 }] }],
	["wrong rung media", { modes: [{ ...rung, media_type: "video/x-h264" }] }],
	["missing rates", { modes: [{ ...rung, framerates: [] }] }],
	["zero rate", { modes: [{ ...rung, framerates: [0] }] }],
] as const)("rejects a V4L JPEG family with %s", (_, change) => {
	const proof = primaryTrial(jpeg, { inputModes: [{ ...family, ...change }] });
	expect(() => proof.ready()).toThrow("Invalid source inventory");
});

function dualCamera(id: string, kind: "uvc_h264" | "uvc_h265", fps = 30) {
	const j = listedCamera(id, "mjpeg", fps);
	const media_type = kind === "uvc_h264" ? "video/x-h264" : "video/x-h265";
	const size = { width: 1920, height: 1080, media_type };
	const caps = [{ ...size, framerate: "30/1" }];
	const h = {
		inputMode: kind,
		mediaType: media_type,
		pipelineId: "libuvch264",
		modes: [{ ...size, framerates: [30] }],
	};
	const device = {
		...j.device,
		kind,
		caps: [...caps, ...j.device.caps],
		modes: [{ pipeline_kind: kind, media_type, caps }, ...j.device.modes],
	};
	return { device, source: { ...j.source, kind }, h };
}

function camLink(id: string) {
	const media_type = "video/x-raw";
	const kind = "camlink";
	const caps = [{ width: 1920, height: 1080, framerate: "30/1", media_type }];
	const modes = [{ ...rung, media_type }];
	const raw = {
		inputMode: kind,
		mediaType: media_type,
		pipelineId: kind,
		modes,
	};
	const camera = listedCamera(id, "mjpeg");
	return {
		device: {
			...camera.device,
			kind,
			caps,
			modes: [{ pipeline_kind: kind, media_type, caps }],
		},
		source: {
			...camera.source,
			kind,
			pipelineId: kind,
			selectedInputMode: kind,
			inputModes: [raw],
			modes,
			supportsResolutionOverride: false,
			supportsFramerateOverride: false,
		},
	};
}

function videoFrame(seq: number, ...rows: object[]) {
	return { seq, devices: { engine: "cerastream", devices: rows } };
}

function captureFrame(seq: number, ...rows: object[]) {
	return { seq, sources: { hardware: "n100", sources: rows } };
}

function openTrial() {
	const proof = new InputSwitchProof(config);
	expect(proof.open(socket)).toBe(true);
	return proof;
}

for (const kind of ["uvc_h264", "uvc_h265"] as const) {
	it.each([primary, target])(
		`admits ${kind} at %s on its sole V4L JPEG route with a fresh roster`,
		(id) => {
			const proof = openTrial();
			const dual = dualCamera(id, kind);
			const peer = camLink(id === primary ? target : primary);
			const [a, b] = id === primary ? [dual, peer] : [peer, dual];
			proof.receive(videoFrame(1, a.device));
			expect(proof.ready()).toBe(false);
			proof.receive(captureFrame(1, a.source));
			expect(proof.ready()).toBe(false);
			proof.receive(status(1, primary, primary));
			expect(proof.ready()).toBe(true);
			proof.beginAttach();
			proof.receive(status(2, primary, primary, target));
			proof.receive(captureFrame(2, peer.source, dual.source));
			expect(proof.attached()).toBe(false);
			proof.receive(videoFrame(2, a.device, b.device));
			expect(proof.attached()).toBe(false);
			for (const seq of [3, 4]) {
				proof.receive(status(seq, primary, primary, target));
				expect(proof.attached()).toBe(true);
			}
			proof.beginSwitch();
		},
	);

	it.each([kind, "mjpeg"])(
		`keeps ${kind} on libuvch264 eligible with %s selected`,
		(selectedInputMode) => {
			const proof = openTrial();
			const { device, source, h } = dualCamera(primary, kind);
			proof.receive(videoFrame(1, device));
			proof.receive(
				captureFrame(1, {
					...source,
					pipelineId: h.pipelineId,
					modes: [...h.modes, rung],
					selectedInputMode,
					inputModes: [h, family],
				}),
			);
			proof.receive(status(1, primary, primary));
			expect(proof.ready()).toBe(true);
			proof.beginAttach();
		},
	);
}

const dual = dualCamera(primary, "uvc_h264");
const rawFamily = camLink(target).source.inputModes[0];
const invalidSource = "Invalid source inventory or changed device class";

it.each([
	["unrelated kind", { kind: "camlink" }],
	["USB scalar", { pipelineId: "usb_mjpeg" }],
	["suffix", { pipelineId: "v4l_mjpeg_extra" }],
	["lost", { lost: true }],
	["refused", { unavailableReason: "blocked" }],
	["no selection", { selectedInputMode: undefined }],
	["wrong selection", { selectedInputMode: "uvc_h264" }],
	["no split", { inputModes: undefined }],
	["empty split", { inputModes: [] }],
	["duplicate", { inputModes: [family, family] }],
	["wrong family route", { inputModes: [usbFamily] }],
	["wrong mode", { inputModes: [{ ...family, inputMode: "camlink" }] }],
	["wrong media", { inputModes: [{ ...family, mediaType: "video/x-raw" }] }],
	["different flat size", { modes: [{ ...rung, width: 1280 }] }],
	["published H.264", { inputModes: [dual.h, family] }],
	[
		"split claims",
		{
			inputModes: [
				{ ...family, pipelineId: "camlink" },
				{ ...rawFamily, pipelineId: "v4l_mjpeg" },
			],
		},
	],
] as const)("rejects dual source before devices: %s", (_, change) => {
	const proof = openTrial();
	const frame = captureFrame(1, { ...dual.source, ...change });
	proof.receive(JSON.parse(JSON.stringify(frame)));
	expect(() => proof.ready()).toThrow(invalidSource);
	proof.receive(videoFrame(1, dual.device));
	proof.receive(captureFrame(2, dual.source));
	proof.receive(status(1, primary, primary));
	expect(() => proof.beginAttach()).toThrow(invalidSource);
});

it.each([
	{ inputMode: "mjpeg" },
	{ mediaType: "image/jpeg" },
	{ pipelineId: "v4l_mjpeg" },
	{ pipelineId: "usb_mjpeg" },
	{ inputMode: "uvc_h264" },
	{ inputMode: "uvc_h265" },
	{ mediaType: "video/x-h264" },
	{ mediaType: "video/x-h265" },
	{ pipelineId: "libuvch264" },
])("rejects a second dual route claim in either order: %j", (claim) => {
	const other = { ...rawFamily, ...claim };
	for (const inputModes of [
		[other, family],
		[family, other],
	]) {
		const proof = openTrial();
		proof.receive(captureFrame(1, { ...dual.source, inputModes }));
		expect(() => proof.ready()).toThrow(invalidSource);
	}
});

it.each([
	{ modes: [] },
	{ modes: [{ ...rung, width: 0 }] },
	{ modes: [{ ...rung, framerates: ["30"] }] },
	{ modes: [{ ...rung, framerates: [] }] },
	{ modes: [{ ...rung, framerates: [0], other_framerates: [-1] }] },
	{ modes: [rung, { ...rung, media_type: "video/x-h264" }] },
])("rejects equal but unusable dual ladders %j", ({ modes }) => {
	const proof = openTrial();
	const inputModes = [{ ...family, modes }];
	proof.receive(captureFrame(1, { ...dual.source, modes, inputModes }));
	expect(() => proof.ready()).toThrow(invalidSource);
});

const [avcMode, jpegMode] = dual.device.modes;
const jpegCap = { width: 1920, height: 1080, framerate: "30/1" };

it.each([
	["flat caps alone", { modes: undefined }],
	["only H.264", { modes: [avcMode] }],
	["only JPEG", { modes: [jpegMode] }],
	["different kind", { kind: "uvc_h265" }],
	["fallback scan", { kind: "usb" }],
	["duplicate JPEG", { modes: [avcMode, jpegMode, jpegMode] }],
	[
		"wrong JPEG media",
		{ modes: [avcMode, { ...jpegMode, media_type: "video/x-raw" }] },
	],
	["empty caps", { modes: [avcMode, { ...jpegMode, caps: [] }] }],
] as const)("refuses dual V4L with %s on the device", (_, change) => {
	const proof = openTrial();
	const frame = videoFrame(1, { ...dual.device, ...change });
	proof.receive(JSON.parse(JSON.stringify(frame)));
	proof.receive(captureFrame(1, dual.source));
	proof.receive(status(1, primary, primary));
	expect(() => proof.beginAttach()).toThrow(/inventory/);
});

it.each([
	{ framerate: "30/0" },
	{ framerate: "60/1" },
	{ media_type: "video/x-h264" },
	{ width: 0 },
	{ height: 720 },
])("cannot borrow H.264 caps for a JPEG mismatch %j", (change) => {
	const proof = openTrial();
	const caps = [{ ...jpegCap, ...change }];
	const modes = [avcMode, { ...jpegMode, caps }];
	proof.receive(videoFrame(1, { ...dual.device, modes }));
	proof.receive(captureFrame(1, dual.source));
	proof.receive(status(1, primary, primary));
	expect(() => proof.beginAttach()).toThrow(/inventory/);
});

it.each(["devices", "sources"])("revokes dual JPEG on %s loss", (topic) => {
	const proof = openTrial();
	const camera = dualCamera(primary, "uvc_h265", 15);
	const source = {
		...camera.source,
		inputModes: [rawFamily, ...camera.source.inputModes],
	};
	for (const seq of [1, 2]) {
		proof.receive(captureFrame(seq, source));
		expect(proof.ready()).toBe(seq === 2);
		proof.receive(videoFrame(seq, camera.device));
		proof.receive(status(seq, primary, primary));
		expect(proof.ready()).toBe(true);
	}
	const modes = camera.device.modes.slice(0, 1);
	proof.receive(
		topic === "devices"
			? videoFrame(3, { ...camera.device, modes })
			: captureFrame(3, { ...source, inputModes: [rawFamily] }),
	);
	proof.receive(status(3, primary, primary));
	expect(() => proof.beginAttach()).toThrow(/inventory/);
	proof.receive(videoFrame(4, camera.device));
	proof.receive(captureFrame(4, source));
	proof.receive(status(4, primary, primary));
	expect(() => proof.ready()).toThrow(/inventory/);
});

it.each([
	listedCamera(target, "uvc_h264").source,
	{
		...listedCamera(target, "mjpeg").source,
		pipelineId: "usb_mjpeg",
		inputModes: [usbFamily],
	},
])("refuses dual fallback beside an available $pipelineId peer", (source) => {
	const proof = openTrial();
	proof.receive(captureFrame(1, dual.source, source));
	expect(() => proof.ready()).toThrow(/inventory/);
});

it.each(["devices", "sources"])("cannot borrow primary JPEG in %s", (topic) => {
	const proof = primaryTrial(jpeg);
	proof.beginAttach();
	const b = dualCamera(target, "uvc_h265");
	const modes = b.device.modes.slice(0, 1);
	const device = topic === "devices" ? { ...b.device, modes } : b.device;
	const source =
		topic === "sources" ? { ...b.source, inputModes: [] } : b.source;
	proof.receive(videoFrame(2, jpeg.device, device));
	proof.receive(captureFrame(2, jpeg.source, source));
	proof.receive(status(2, primary, primary, target));
	expect(() => proof.beginSwitch()).toThrow(/inventory/);
});

it("keeps dual A eligible but cannot switch to unavailable libuvch264 B on the roster", () => {
	const proof = openTrial();
	const modes = [{ width: 1920, height: 1080, framerates: [30] }];
	const source = { ...dual.source, modes, inputModes: [{ ...family, modes }] };
	proof.receive(videoFrame(1, dual.device));
	proof.receive(captureFrame(1, source));
	proof.receive(status(1, primary, primary));
	proof.beginAttach();
	const b = listedCamera(target, "uvc_h264");
	const unavailable = {
		...b.source,
		available: false,
		unavailableReason: "live.education.reason.pipelineNotOffered",
		modes: [],
		inputModes: undefined,
		selectedInputMode: undefined,
		supportsResolutionOverride: false,
		supportsFramerateOverride: false,
	};
	proof.receive(videoFrame(2, dual.device, b.device));
	proof.receive(captureFrame(2, source, unavailable));
	proof.receive(status(2, primary, primary, target));
	expect(proof.attached()).toBe(false);
	expect(() => proof.beginSwitch()).toThrow("Target not attached");
});
