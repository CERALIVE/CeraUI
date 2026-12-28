import { expect, it } from "vitest";
import {
	detachUi,
	RockSwitchProof,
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

function baseline() {
	const proof = new RockSwitchProof(config);
	proof.open(socket);
	proof.receive(devices(1, primary));
	proof.receive(sources(1, primary));
	proof.receive(status(1, primary, primary));
	proof.beginAttach();
	return proof;
}

function attached() {
	const proof = baseline();
	proof.receive(devices(2, primary, target));
	proof.receive(sources(2, primary, target));
	proof.receive(status(2, primary, primary, target));
	proof.beginSwitch();
	return proof;
}

function active() {
	const proof = attached();
	proof.send(request);
	proof.receive(reply);
	proof.receive(status(3, target, primary, target));
	proof.beginDetach();
	return proof;
}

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
	expect(proof.detach()).toEqual({
		realDetachLostBroadcast: false,
		realDetachRemoved: true,
		continuedInput: "standby",
	});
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
	const proof = new RockSwitchProof(config);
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
	const proof = new RockSwitchProof(config);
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

it("rejects a pre-existing target before the operator is asked to attach", () => {
	const proof = new RockSwitchProof(config);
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
		expect(proof.detach()).toBeUndefined();
	},
);
