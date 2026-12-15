import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { routeCommand } from "../modules/remote-control/command-router.ts";
import type {
	Command,
	DeliveryAck,
	Result,
} from "../modules/remote-control/protocol.ts";
import {
	type NonRevertibleOp,
	type RevertibleOp,
	resetSelfFencingState,
	type SelfFencingOps,
} from "../modules/remote-control/self-fencing.ts";
import {
	resetStatusRelay,
	setControlChannel,
} from "../modules/remote-control/status-relay.ts";
import {
	getStreamLifecycleState,
	seedStreamLifecycleState,
	setStreamStopRestartRequired,
	streamStopRestartStatus,
} from "../modules/streaming/stream-lifecycle-status.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";

function capture(): { sink: (frame: Result) => boolean; frames: Result[] } {
	const frames: Result[] = [];
	return {
		frames,
		sink: (frame: Result) => {
			frames.push(frame);
			return true;
		},
	};
}

function makeCommand(overrides: Partial<Command>): Command {
	return {
		v: 1,
		kind: "command",
		type: "streaming.getConfig",
		cid: "c1",
		role: "owner",
		...overrides,
	};
}

afterEach(() => {
	resetSelfFencingState();
});

describe("control command routing", () => {
	test("getConfig command dispatches to the procedure and returns ok result echoing cid", async () => {
		const { sink, frames } = capture();

		await routeCommand(
			makeCommand({ type: "streaming.getConfig", cid: "c1" }),
			{
				sendResult: sink,
			},
		);

		expect(frames).toHaveLength(1);
		const result = frames[0];
		expect(result?.v).toBe(1);
		expect(result?.kind).toBe("result");
		expect(result?.type).toBe("streaming.getConfig");
		expect(result?.cid).toBe("c1");
		expect(result?.role).toBe("owner");
		expect(result?.payload.ok).toBe(true);
		expect(result?.payload).toHaveProperty("applied");
	});

	test("never-remote auth.setPassword is rejected with not_remote_invokable and never executed", async () => {
		const { sink, frames } = capture();
		let dispatched = false;

		await routeCommand(makeCommand({ type: "auth.setPassword", cid: "c2" }), {
			sendResult: sink,
			dispatch: {
				"auth.setPassword": async () => {
					dispatched = true;
					return { success: true };
				},
			},
		});

		expect(dispatched).toBe(false);
		expect(frames[0]?.cid).toBe("c2");
		expect(frames[0]?.payload).toEqual({
			ok: false,
			applied: null,
			error: "not_remote_invokable",
		});
	});

	test("unknown command type is rejected with unknown_command", async () => {
		const { sink, frames } = capture();

		await routeCommand(makeCommand({ type: "streaming.teleport", cid: "c3" }), {
			sendResult: sink,
		});

		expect(frames[0]?.cid).toBe("c3");
		expect(frames[0]?.payload).toEqual({
			ok: false,
			applied: null,
			error: "unknown_command",
		});
	});

	test.each([
		["owner", { role: "owner" }],
		["no role", {}],
	] as const)(
		"rejects downstream relaySessionPrepare before delivery ACK or dispatch (%s)",
		async (_label, authority) => {
			const { sink, frames } = capture();
			const acks: DeliveryAck[] = [];
			let dispatched = false;
			await routeCommand(
				{
					v: 1,
					kind: "command",
					type: "relaySessionPrepare",
					cid: "11111111-1111-4111-8111-111111111111",
					...authority,
				},
				{
					sendResult: sink,
					sendDeliveryAck: (frame) => {
						acks.push(frame);
						return true;
					},
					dispatch: {
						relaySessionPrepare: async () => {
							dispatched = true;
							return {};
						},
					},
				},
			);

			expect(acks).toEqual([]);
			expect(dispatched).toBe(false);
			expect(frames).toEqual([
				{
					v: 1,
					kind: "result",
					type: "relaySessionPrepare",
					cid: "11111111-1111-4111-8111-111111111111",
					...authority,
					payload: { ok: false, applied: null, error: "unknown_command" },
				},
			]);
		},
	);

	test("a Stop whose release is still running answers stop_pending, never ok", async () => {
		const { sink, frames } = capture();
		// Production dispatch and procedure; only the device's own Stop answer is scripted.
		const stop = spyOn(orchestrator, "stopStreamSessionForCaller")
			.mockResolvedValueOnce({ result: "stopping" })
			.mockResolvedValueOnce({ result: "stopped" });
		try {
			for (const cid of ["stop-pending", "stop-settled"])
				await routeCommand(makeCommand({ type: "streaming.stop", cid }), {
					sendResult: sink,
				});
			expect(stop).toHaveBeenCalledTimes(2);
			expect(frames.map((frame) => frame.payload)).toEqual([
				{ ok: false, applied: null, error: "stop_pending" },
				{ ok: true, applied: null },
			]);
		} finally {
			stop.mockRestore();
		}
	});

	test("quarantine follows a pending dashboard reply on the status channel", async () => {
		const { sink, frames } = capture();
		const statuses: unknown[] = [];
		const stop = spyOn(orchestrator, "stopStreamSessionForCaller")
			.mockResolvedValueOnce({ result: "stopping" })
			.mockResolvedValueOnce({
				result: "stop_failed",
				reason: "quarantined",
				confirmation: "restart_required",
			});
		setControlChannel({
			isConnected: () => true,
			sendFrame: (frame) => statuses.push(frame),
		});
		try {
			await routeCommand(
				makeCommand({ type: "streaming.stop", cid: "quarantine-pending" }),
				{ sendResult: sink },
			);
			setStreamStopRestartRequired(true);
			expect(frames.map((frame) => frame.payload)).toEqual([
				{ ok: false, applied: null, error: "stop_pending" },
			]);
			expect(statuses).toEqual([
				expect.objectContaining({
					kind: "status",
					type: "status",
					payload: expect.objectContaining({ stop_restart_required: true }),
				}),
			]);
			await routeCommand(
				makeCommand({ type: "streaming.stop", cid: "quarantine-terminal" }),
				{ sendResult: sink },
			);
			expect(frames[1]?.payload).toEqual({
				ok: false,
				applied: null,
				error: "stop_restart_required",
			});
			setStreamStopRestartRequired(false);
			const reopened = {
				stop_restart_required: false,
				stop_restart_recovered: true,
			};
			expect(streamStopRestartStatus()).toEqual(reopened);
			expect(statuses.at(-1)).toMatchObject({
				type: "status",
				payload: reopened,
			});
			expect(frames).toHaveLength(2);
		} finally {
			resetStatusRelay();
			seedStreamLifecycleState(getStreamLifecycleState());
			stop.mockRestore();
		}
	});

	test("non-owner role is rejected with unauthorized", async () => {
		const { sink, frames } = capture();
		let dispatched = false;

		await routeCommand(
			makeCommand({ type: "streaming.getConfig", cid: "c4", role: "viewer" }),
			{
				sendResult: sink,
				dispatch: {
					"streaming.getConfig": async () => {
						dispatched = true;
						return {};
					},
				},
			},
		);

		expect(dispatched).toBe(false);
		expect(frames[0]?.cid).toBe("c4");
		expect(frames[0]?.payload).toEqual({
			ok: false,
			applied: null,
			error: "unauthorized",
		});
	});

	test("self_fencing op routes to the commit-confirm watchdog (applied, awaiting confirm)", async () => {
		const { sink, frames } = capture();
		const reverts: unknown[] = [];
		const revertible: RevertibleOp = {
			revertible: true,
			snapshot: async () => ({ dhcp: true }),
			apply: async () => ({ dhcp: false }),
			revert: async (snapshot) => {
				reverts.push(snapshot);
			},
		};
		const unexpected: NonRevertibleOp = {
			revertible: false,
			execute: async () => {
				throw new Error("unexpected op invocation");
			},
		};
		const ops: SelfFencingOps = {
			"network.reconfig": revertible,
			"modem.reconfig": unexpected,
			"device.remoteKeyChange": unexpected,
			"system.reboot": unexpected,
			"device.factoryReset": unexpected,
		};

		await routeCommand(makeCommand({ type: "network.reconfig", cid: "c5" }), {
			sendResult: sink,
			selfFencing: {
				ops,
				setTimer: () => 0 as unknown as ReturnType<typeof setTimeout>,
				clearTimer: () => {},
			},
		});

		expect(frames).toHaveLength(1);
		expect(frames[0]?.cid).toBe("c5");
		expect(frames[0]?.self_fencing).toBe(true);
		expect(frames[0]?.payload).toEqual({ ok: true, applied: { dhcp: false } });
		expect(reverts).toEqual([]);
	});
});
