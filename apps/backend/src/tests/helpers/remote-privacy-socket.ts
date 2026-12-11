import { afterEach, beforeEach, mock, spyOn } from "bun:test";
import * as mockService from "../../mocks/mock-service.ts";
import * as dns from "../../modules/network/dns.ts";
import * as gateways from "../../modules/network/gateways.ts";
import { getRemoteWebSocket, initRemote } from "../../modules/remote/remote.ts";
import * as ssh from "../../modules/system/ssh.ts";
import { broadcastConfig } from "../../rpc/config-broadcast.ts";
import { StubRemoteSocket } from "./status-client.ts";

mock.module("ws", () => ({ default: StubRemoteSocket }));

const keepalives: ReturnType<typeof setInterval>[] = [];

export function useRemotePrivacySocket(): void {
	let intervals: ReturnType<typeof spyOn<typeof globalThis, "setInterval">>;
	beforeEach(() => {
		spyOn(mockService, "shouldUseMocks").mockReturnValue(false);
		spyOn(dns, "dnsCacheResolve").mockResolvedValue({
			addrs: ["127.0.0.1"],
			fromCache: false,
		});
		spyOn(ssh, "getSshStatus").mockResolvedValue(undefined);
		intervals = spyOn(globalThis, "setInterval");
	});
	afterEach(() => {
		disconnectRemote();
		for (const result of intervals.mock.results)
			if (result.type === "return") clearInterval(result.value);
		mock.restore();
	});
}

/**
 * Drop the stub connection the way a closed socket does, so a later file does
 * not inherit it, and cancel the reconnect and gateway election that queues.
 * Its keepalive stops, and the config its login snapshot recorded as told is
 * forgotten, or a later save re-broadcasts the keys a test's restore removed.
 */
export function disconnectRemote(): void {
	const retry = spyOn(globalThis, "setTimeout");
	const election = spyOn(gateways, "queueUpdateGw").mockReturnValue(undefined);
	getRemoteWebSocket()?.emit("close");
	for (const result of retry.mock.results)
		if (result.type === "return") clearTimeout(result.value);
	retry.mockRestore();
	election.mockRestore();
	for (const keepalive of keepalives.splice(0)) clearInterval(keepalive);
	broadcastConfig({});
}

/** Connect the stub; {@link disconnectRemote} stops the keepalive this starts. */
export async function connectRemote(): Promise<StubRemoteSocket> {
	// Not spyOn: it hands back a caller's own setInterval spy, then restores it.
	const schedule = globalThis.setInterval;
	globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
		const keepalive = schedule(...args);
		keepalives.push(keepalive);
		return keepalive;
	}) as typeof setInterval;
	try {
		await initRemote();
	} finally {
		globalThis.setInterval = schedule;
	}
	const socket = getRemoteWebSocket();
	if (!(socket instanceof StubRemoteSocket)) throw new Error("missing remote");
	return socket;
}

export async function authenticateRemote(): Promise<StubRemoteSocket> {
	const socket = await connectRemote();
	socket.emit("message", Buffer.from('{"remote":{"auth/encoder":true}}'));
	return socket;
}
