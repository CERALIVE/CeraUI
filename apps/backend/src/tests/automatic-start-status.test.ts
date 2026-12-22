import { expect, spyOn, test } from "bun:test";
import { call } from "@orpc/server";
import * as inventory from "../modules/modems/modem-status.ts";
import * as intent from "../modules/streaming/operator-stop-intent.ts";
import * as lifecycle from "../modules/streaming/stream-lifecycle-status.ts";
import * as ssh from "../modules/system/ssh.ts";
import { sendStatus } from "../modules/ui/status.ts";
import { createWebSocketHandler } from "../rpc/adapter.ts";
import { wrapSocket } from "../rpc/compat.ts";
import { addClient, createContext, removeClient } from "../rpc/context.ts";
import {
	buildInitialStatus,
	getStatusProcedure,
} from "../rpc/procedures/status.procedure.ts";
import { statusClient } from "./helpers/status-client.ts";

for (const pending of [true, false]) {
	test(`full push, legacy and reconnect snapshots report automatic wait ${pending}`, async () => {
		const release = pending ? intent.beginAutomaticStartWait() : undefined;
		const refresh = spyOn(ssh, "getSshStatus").mockImplementation(async () =>
			ssh.getCachedSshStatus(),
		);
		try {
			const frames: string[] = [];
			const client = statusClient((frame) => frames.push(frame));
			sendStatus(wrapSocket(client));
			const pulled = await call(getStatusProcedure, undefined, {
				context: createContext(client),
			});
			expect([
				buildInitialStatus().status.automatic_start_pending,
				JSON.parse(frames[0] ?? "").status.automatic_start_pending,
				pulled.automatic_start_pending,
			]).toEqual([pending, pending, pending]);
		} finally {
			refresh.mockRestore();
			release?.();
		}
	});

	test(`first stream frame survives failed inventory with wait ${pending}`, () => {
		const release = pending ? intent.beginAutomaticStartWait() : undefined;
		const frames: string[] = [];
		const client = statusClient((frame) => frames.push(frame));
		const failure = spyOn(
			inventory,
			"buildModemsWireMessage",
		).mockImplementation(() => {
			throw new Error("unreadable inventory");
		});
		const refresh = spyOn(ssh, "getSshStatus").mockImplementation(async () =>
			ssh.getCachedSshStatus(),
		);
		try {
			expect(() => createWebSocketHandler().open?.(client)).toThrow(
				"unreadable inventory",
			);
			const facts = frames
				.map((frame) => JSON.parse(frame).status)
				.filter((status) => status?.stream_lifecycle !== undefined);
			expect(facts).toHaveLength(1);
			if (pending)
				expect(facts[0]).toHaveProperty("automatic_start_pending", true);
			else expect(facts[0]).not.toHaveProperty("automatic_start_pending");
		} finally {
			removeClient(client);
			refresh.mockRestore();
			failure.mockRestore();
			release?.();
		}
	});
}

test("only current automatic wait edges reach authenticated subscribers", () => {
	let pending = false;
	const current = spyOn(intent, "automaticStartPending").mockImplementation(
		() => pending,
	);
	const listeners = new Set<(value: boolean) => void>();
	const subscribe = spyOn(
		intent,
		"onAutomaticStartPendingChange",
	).mockImplementation((listener) => {
		listeners.add(listener);
		return () => listeners.delete(listener);
	});
	const frames: string[] = [];
	const guestFrames: string[] = [];
	const client = statusClient((frame) => frames.push(frame));
	const guest = statusClient((frame) => guestFrames.push(frame));
	guest.data.isAuthenticated = false;
	addClient(client);
	addClient(guest);
	const dispose = lifecycle.subscribeAutomaticStartStatus();
	try {
		const stale = [...listeners];
		for (const notify of listeners) notify(true);
		expect(frames).toEqual([]);
		for (const next of [true, true, false, false]) {
			pending = next;
			for (const notify of listeners) notify(next);
		}
		dispose();
		pending = true;
		for (const notify of stale) notify(true);
		expect(frames.map((frame) => JSON.parse(frame).status)).toEqual([
			{ automatic_start_pending: true },
			{ automatic_start_pending: false },
		]);
		expect(guestFrames).toEqual([]);
		expect(listeners.size).toBe(0);
	} finally {
		dispose();
		removeClient(client);
		removeClient(guest);
		subscribe.mockRestore();
		current.mockRestore();
	}
});

test("handoff and Stop retract only the last wait, never a successor", () => {
	const frames: string[] = [];
	const client = statusClient((frame) => frames.push(frame));
	addClient(client);
	const first = intent.beginAutomaticStartWait();
	const dispose = lifecycle.subscribeAutomaticStartStatus();
	try {
		const second = intent.beginAutomaticStartWait();
		first();
		first();
		expect(frames).toEqual([]);
		second();
		expect(frames).toHaveLength(1);
		const cancelled = intent.beginAutomaticStartWait();
		intent.noteOperatorStopIntent();
		expect(frames).toHaveLength(3);
		const successor = intent.beginAutomaticStartWait();
		cancelled();
		expect(frames).toHaveLength(4);
		successor();
		expect(frames.map((frame) => JSON.parse(frame).status)).toEqual([
			{ automatic_start_pending: false },
			{ automatic_start_pending: true },
			{ automatic_start_pending: false },
			{ automatic_start_pending: true },
			{ automatic_start_pending: false },
		]);
	} finally {
		dispose();
		removeClient(client);
		intent.noteOperatorStopIntent();
	}
});
