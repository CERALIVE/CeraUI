import { afterEach, expect, test } from "bun:test";
import { getConfig, getConfigFilePath } from "../modules/config.ts";
import {
	PROTOCOL_VERSION,
	type Result,
} from "../modules/remote-control/protocol.ts";
import {
	handleSelfFencingConfirm,
	handleSelfFencingOp,
	resetSelfFencingState,
} from "../modules/remote-control/self-fencing.ts";
import { AUTH_KEY } from "./helpers/remote-privacy-cases.ts";
import { usePrivacyConfig } from "./helpers/remote-privacy-config.ts";

usePrivacyConfig();
afterEach(resetSelfFencingState);

async function rotate(cid: string, remoteKey: string) {
	const result = Promise.withResolvers<Result["payload"]>();
	let expire = () => {};
	await handleSelfFencingOp(
		{
			v: PROTOCOL_VERSION,
			kind: "command",
			type: "device.remoteKeyChange",
			cid,
			role: "owner",
			self_fencing: true,
			payload: { remote_key: remoteKey },
		},
		{
			admitDisruptiveAction: async () => ({ ok: true }),
			setTimer: (watchdog) => {
				expire = watchdog;
				const handle = setTimeout(() => {}, 0);
				clearTimeout(handle);
				return handle;
			},
			sendResult: (frame) => {
				if (!frame.self_fencing) result.resolve(frame.payload);
				return true;
			},
		},
	);
	expect(getConfig().remote_key).toBe(remoteKey);
	return { expire, result: result.promise };
}

test("overlapping expirations restore the original setting in either order", async () => {
	for (const olderFirst of [true, false]) {
		const older = await rotate("older", "first-key");
		const newer = await rotate("newer", "second-key");
		const [first, second] = olderFirst ? [older, newer] : [newer, older];
		first.expire();
		expect(await first.result).toMatchObject({
			ok: true,
			reverted: true,
			applied: { remote_key: olderFirst ? "second-key" : "first-key" },
		});
		second.expire();
		expect(await second.result).toMatchObject({
			ok: true,
			reverted: true,
			applied: { remote_key: AUTH_KEY },
		});
		expect(getConfig().remote_key).toBe(AUTH_KEY);
		expect((await Bun.file(getConfigFilePath()).json()).remote_key).toBe(
			AUTH_KEY,
		);
	}
});

test("expiring an older write cannot undo a newer write of the same value", async () => {
	const older = await rotate("older", "first-key");
	const middle = await rotate("middle", "second-key");
	const newer = await rotate("newer", "first-key");
	for (const pending of [older, middle]) {
		pending.expire();
		expect(await pending.result).toMatchObject({
			ok: true,
			reverted: true,
			applied: { remote_key: "first-key" },
		});
	}
	newer.expire();
	expect(await newer.result).toMatchObject({
		ok: true,
		reverted: true,
		applied: { remote_key: AUTH_KEY },
	});
});

test("confirming a rotation to an already provisional value keeps it", async () => {
	const older = await rotate("older", "confirmed-key");
	const newer = await rotate("newer", "confirmed-key");
	await handleSelfFencingConfirm("newer");
	expect(await newer.result).toMatchObject({
		ok: true,
		reverted: false,
		applied: { remote_key: "confirmed-key" },
	});
	older.expire();
	expect(await older.result).toMatchObject({
		ok: true,
		reverted: true,
		applied: { remote_key: "confirmed-key" },
	});
	expect(getConfig().remote_key).toBe("confirmed-key");
});
