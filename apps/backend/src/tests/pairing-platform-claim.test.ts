import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { call } from "@orpc/server";
import { getConfig } from "../modules/config.ts";
import { canDialControlChannel } from "../modules/identity/index.ts";
import * as dns from "../modules/network/dns.ts";
import {
	completePlatformPairing,
	getPlatformUrl,
	type PlatformFetch,
	platformClaimErrorForStatus,
} from "../modules/pairing/platform-claim.ts";
import { getRemoteWebSocket } from "../modules/remote/remote.ts";
import { createContext } from "../rpc/context.ts";
import { completePairingProcedure } from "../rpc/procedures/pairing.procedure.ts";
import type { RPCContext, SocketData } from "../rpc/types.ts";
import { disconnectRemote } from "./helpers/remote-privacy-socket.ts";
import { StubRemoteSocket } from "./helpers/status-client.ts";

const SERIAL = "CERATESTSERIAL22";
const PLATFORM_URL = "https://platform.test.example";

const CLAIM_RESPONSE = {
	deviceToken: "ct_abc123opaque",
	tokenType: "opaque",
	deviceId: "7a03d468-3c9e-4b7a-8483-1f2a3b4c5d6e",
	tenantId: "tenant-id-abc",
	serial: SERIAL,
	claimedAt: "2026-06-08T10:00:00.000Z",
};

let savedPlatformUrl: string | undefined;
let savedNodeEnv: string | undefined;
let savedDeviceType: string | undefined;
let fetchSpy: ReturnType<typeof spyOn> | undefined;
let savedConfigFile: string | undefined;

// The claim reconnects the remote; no timeout it queues may outlive this file.
const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
const { setTimeout: startTimer, clearTimeout: cancelTimer } = globalThis;

beforeAll(() => {
	globalThis.setTimeout = ((
		run: (...args: unknown[]) => void,
		ms?: number,
		...args: unknown[]
	) => {
		const timer = startTimer(() => {
			pendingTimers.delete(timer);
			run(...args);
		}, ms);
		pendingTimers.add(timer);
		return timer;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((timer?: ReturnType<typeof setTimeout>) => {
		if (timer !== undefined) pendingTimers.delete(timer);
		cancelTimer(timer);
	}) as typeof clearTimeout;
});

afterAll(() => {
	globalThis.setTimeout = startTimer;
	globalThis.clearTimeout = cancelTimer;
	const left = [...pendingTimers];
	for (const timer of left) cancelTimer(timer);
	expect(left).toEqual([]);
	expect(getRemoteWebSocket()).toBeUndefined();
});

beforeEach(() => {
	savedPlatformUrl = process.env.PLATFORM_URL;
	savedNodeEnv = process.env.NODE_ENV;
	savedDeviceType = process.env.CERALIVE_DEVICE_TYPE;
	process.env.PLATFORM_URL = PLATFORM_URL;
	// config.json is gitignored (absent on a fresh CI checkout, and a prior suite
	// may remove it); an unconditional read throws ENOENT and fails every test.
	savedConfigFile = existsSync("config.json")
		? readFileSync("config.json", "utf8")
		: undefined;
	getConfig().remote_key = undefined;
	getConfig().device_id = undefined;
});

afterEach(() => {
	fetchSpy?.mockRestore();
	if (savedPlatformUrl === undefined) delete process.env.PLATFORM_URL;
	else process.env.PLATFORM_URL = savedPlatformUrl;
	if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = savedNodeEnv;
	if (savedDeviceType === undefined) delete process.env.CERALIVE_DEVICE_TYPE;
	else process.env.CERALIVE_DEVICE_TYPE = savedDeviceType;
	if (savedConfigFile === undefined) rmSync("config.json", { force: true });
	else writeFileSync("config.json", savedConfigFile);
});

function headerRecord(
	headers: HeadersInit | undefined,
): Record<string, string> {
	const out: Record<string, string> = {};
	new Headers(headers).forEach((value, key) => {
		out[key] = value;
	});
	return out;
}

/** Build a fetch stub that records the request and returns a canned Response. */
function stubFetch(response: Response): {
	fetchImpl: PlatformFetch;
	calls: {
		url: string;
		body: unknown;
		redirect: RequestRedirect | undefined;
		headers: Record<string, string>;
	}[];
} {
	const calls: {
		url: string;
		body: unknown;
		redirect: RequestRedirect | undefined;
		headers: Record<string, string>;
	}[] = [];
	const fetchImpl: PlatformFetch = async (input, init) => {
		const url = input instanceof URL ? input.toString() : String(input);
		const body = init?.body ? JSON.parse(String(init.body)) : undefined;
		calls.push({
			url,
			body,
			redirect: init?.redirect,
			headers: headerRecord(init?.headers),
		});
		return response;
	};
	return { fetchImpl, calls };
}

function openRpcContext(): Promise<{
	readonly context: RPCContext;
	readonly close: () => void;
}> {
	return new Promise((resolve, reject) => {
		const server = Bun.serve<SocketData>({
			port: 0,
			fetch(request, server) {
				const upgraded = server.upgrade(request, {
					data: { isAuthenticated: true, lastActive: Date.now() },
				});
				if (upgraded) return;
				return new Response("expected WebSocket upgrade", { status: 400 });
			},
			websocket: {
				open(ws) {
					resolve({
						context: createContext(ws),
						close: () => {
							client.close();
							ws.close();
							server.stop(true);
						},
					});
				},
				message() {},
			},
		});
		const client = new WebSocket(`ws://127.0.0.1:${server.port}`);
		client.addEventListener("error", () => {
			server.stop(true);
			reject(new Error("failed to open test RPC WebSocket"));
		});
	});
}

describe("platform claim — error-status mapping", () => {
	test("maps documented platform statuses to stable machine codes", () => {
		expect(platformClaimErrorForStatus(400)).toBe("invalid-claim-code");
		expect(platformClaimErrorForStatus(402)).toBe("subscription-required");
		expect(platformClaimErrorForStatus(409)).toBe("claim-code-consumed");
		expect(platformClaimErrorForStatus(410)).toBe("claim-code-expired");
		expect(platformClaimErrorForStatus(500)).toBe("platform-error-500");
	});
});

describe("getPlatformUrl — env sourcing", () => {
	test("reads PLATFORM_URL and treats blank/whitespace as unset", () => {
		expect(getPlatformUrl()).toBe(PLATFORM_URL);
		process.env.PLATFORM_URL = "   ";
		expect(getPlatformUrl()).toBeUndefined();
		delete process.env.PLATFORM_URL;
		expect(getPlatformUrl()).toBeUndefined();
	});
});

describe("completePlatformPairing — real POST /api/claim", () => {
	test("posts claimCode+serial to <PLATFORM_URL>/api/claim and applies the token", async () => {
		process.env.NODE_ENV = "production";
		process.env.CERALIVE_DEVICE_TYPE = "real";
		const { fetchImpl, calls } = stubFetch(
			new Response(JSON.stringify(CLAIM_RESPONSE), { status: 200 }),
		);
		let applied: string | undefined;

		const result = await completePlatformPairing("ABCDEFGH", {
			applyToken: (token) => {
				applied = token;
			},
			serial: SERIAL,
			fetchImpl,
			registerSecret: async () => ({ registered: true }),
		});

		expect(result.paired).toBe(true);
		expect(result.device_id).toBe(CLAIM_RESPONSE.deviceId);
		expect(applied).toBe(CLAIM_RESPONSE.deviceToken);

		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe(`${PLATFORM_URL}/api/claim`);
		expect(calls[0]?.body).toEqual({ claimCode: "ABCDEFGH", serial: SERIAL });
		expect(calls[0]?.redirect).toBe("error");
	});

	test("rejects plaintext HTTP on a real device before registration, claim, or token apply", async () => {
		process.env.PLATFORM_URL = "http://platform.test.example";
		process.env.CERALIVE_DEVICE_TYPE = "real";
		const { fetchImpl, calls } = stubFetch(
			new Response(JSON.stringify(CLAIM_RESPONSE), { status: 200 }),
		);
		let registered = false;
		let applied: string | undefined;

		const result = await completePlatformPairing("ABCDEFGH", {
			applyToken: (token) => {
				applied = token;
			},
			serial: SERIAL,
			fetchImpl,
			registerSecret: async () => {
				registered = true;
				return { registered: true };
			},
		});

		expect(result).toEqual({
			paired: false,
			error: "insecure-platform-url",
		});
		expect(registered).toBe(false);
		expect(calls).toHaveLength(0);
		expect(applied).toBeUndefined();
	});

	test("rejects localhost HTTP in production even on an emulated host", async () => {
		process.env.PLATFORM_URL = "http://127.0.0.1:3000";
		process.env.NODE_ENV = "production";
		process.env.CERALIVE_DEVICE_TYPE = "emulated";
		const { fetchImpl, calls } = stubFetch(
			new Response(JSON.stringify(CLAIM_RESPONSE), { status: 200 }),
		);
		let registered = false;

		const result = await completePlatformPairing("ABCDEFGH", {
			applyToken: () => {},
			serial: SERIAL,
			fetchImpl,
			registerSecret: async () => {
				registered = true;
				return { registered: true };
			},
		});

		expect(result).toEqual({
			paired: false,
			error: "insecure-platform-url",
		});
		expect(registered).toBe(false);
		expect(calls).toHaveLength(0);
	});

	test("allows localhost HTTP only for emulated development", async () => {
		process.env.PLATFORM_URL = "http://localhost:3000";
		process.env.NODE_ENV = "development";
		process.env.CERALIVE_DEVICE_TYPE = "emulated";
		const { fetchImpl, calls } = stubFetch(
			new Response(JSON.stringify(CLAIM_RESPONSE), { status: 200 }),
		);
		let registered = false;

		const result = await completePlatformPairing("ABCDEFGH", {
			applyToken: () => {},
			serial: SERIAL,
			fetchImpl,
			registerSecret: async () => {
				registered = true;
				return { registered: true };
			},
		});

		expect(result.paired).toBe(true);
		expect(registered).toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe("http://localhost:3000/api/claim");
	});

	test("rejects non-loopback HTTP in emulated development", async () => {
		process.env.PLATFORM_URL = "http://platform.test.example";
		process.env.NODE_ENV = "development";
		process.env.CERALIVE_DEVICE_TYPE = "emulated";
		const { fetchImpl, calls } = stubFetch(
			new Response(JSON.stringify(CLAIM_RESPONSE), { status: 200 }),
		);

		const result = await completePlatformPairing("ABCDEFGH", {
			applyToken: () => {},
			serial: SERIAL,
			fetchImpl,
			registerSecret: async () => ({ registered: true }),
		});

		expect(result).toEqual({
			paired: false,
			error: "insecure-platform-url",
		});
		expect(calls).toHaveLength(0);
	});

	test("rejects malformed PLATFORM_URL before registration or claim", async () => {
		process.env.PLATFORM_URL = "://not-a-url";
		const { fetchImpl, calls } = stubFetch(
			new Response(JSON.stringify(CLAIM_RESPONSE), { status: 200 }),
		);
		let registered = false;

		const result = await completePlatformPairing("ABCDEFGH", {
			applyToken: () => {},
			serial: SERIAL,
			fetchImpl,
			registerSecret: async () => {
				registered = true;
				return { registered: true };
			},
		});

		expect(result).toEqual({
			paired: false,
			error: "platform-not-configured",
		});
		expect(registered).toBe(false);
		expect(calls).toHaveLength(0);
	});

	test("completePairingProcedure persists token, refreshes identity, and opens the control gate without a manual initIdentity", async () => {
		// Pin the real (non-mock) claim path with the secret registration skipped
		// (emulated → isRealDevice false), so exactly the single claim fetch fires
		// regardless of ambient device-type/env leaked by neighbouring suites.
		process.env.NODE_ENV = "production";
		process.env.CERALIVE_DEVICE_TYPE = "emulated";
		const claimResponse = new Response(JSON.stringify(CLAIM_RESPONSE), {
			status: 200,
		});
		fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (..._args: Parameters<typeof fetch>) => claimResponse,
				{
					preconnect: globalThis.fetch.preconnect,
				},
			),
		);

		// The claim reconnects the remote: answer its lookup so it opens the stub.
		const lookup = spyOn(dns, "dnsCacheResolve").mockResolvedValue({
			addrs: ["127.0.0.1"],
			fromCache: false,
		});

		const rpc = await openRpcContext();
		try {
			const result = await call(
				completePairingProcedure,
				{ code: "ABCDEFGH" },
				{ context: rpc.context },
			);
			// No manual initIdentity(): the procedure refreshes identity and
			// re-dials the control channel itself (todo 38), so a freshly claimed
			// device opens the control gate without a reboot.

			expect(result.paired).toBe(true);
			expect(result.device_id).toBe(CLAIM_RESPONSE.deviceId);
			expect(fetchSpy).toHaveBeenCalledTimes(1);
			expect(getConfig().remote_key).toBe(CLAIM_RESPONSE.deviceToken);
			expect(getConfig().device_id).toBe(CLAIM_RESPONSE.deviceId);
			expect(canDialControlChannel()).toBe(true);
			expect(getRemoteWebSocket()).toBeInstanceOf(StubRemoteSocket);
		} finally {
			// Also forgets the token's keys as told; beforeEach clears them.
			disconnectRemote();
			lookup.mockRestore();
			rpc.close();
		}
	});

	test("forwards x-ceralive-pairing-authorization on both the registration and claim calls", async () => {
		process.env.NODE_ENV = "production";
		process.env.CERALIVE_DEVICE_TYPE = "real";
		const { fetchImpl, calls } = stubFetch(
			new Response(JSON.stringify(CLAIM_RESPONSE), { status: 200 }),
		);

		const result = await completePlatformPairing("ABCDEFGH", {
			applyToken: () => {},
			serial: SERIAL,
			fetchImpl,
			authorization: "PAIR-AUTH-XYZ",
		});

		expect(result.paired).toBe(true);
		expect(calls).toHaveLength(2);
		expect(calls[0]?.url).toBe(`${PLATFORM_URL}/api/device/pairing-secret`);
		expect(calls[0]?.headers["x-ceralive-pairing-authorization"]).toBe(
			"PAIR-AUTH-XYZ",
		);
		expect(calls[1]?.url).toBe(`${PLATFORM_URL}/api/claim`);
		expect(calls[1]?.headers["x-ceralive-pairing-authorization"]).toBe(
			"PAIR-AUTH-XYZ",
		);
	});

	test("omits the pairing authorization header when none is provided", async () => {
		process.env.NODE_ENV = "production";
		process.env.CERALIVE_DEVICE_TYPE = "real";
		const { fetchImpl, calls } = stubFetch(
			new Response(JSON.stringify(CLAIM_RESPONSE), { status: 200 }),
		);

		const result = await completePlatformPairing("ABCDEFGH", {
			applyToken: () => {},
			serial: SERIAL,
			fetchImpl,
		});

		expect(result.paired).toBe(true);
		expect(calls).toHaveLength(2);
		expect(
			calls[0]?.headers["x-ceralive-pairing-authorization"],
		).toBeUndefined();
		expect(
			calls[1]?.headers["x-ceralive-pairing-authorization"],
		).toBeUndefined();
	});

	test("surfaces 402 subscription-required and applies no token", async () => {
		const { fetchImpl } = stubFetch(
			new Response(JSON.stringify({ error: "subscription_required" }), {
				status: 402,
			}),
		);
		let applied: string | undefined;

		const result = await completePlatformPairing("ABCDEFGH", {
			applyToken: (token) => {
				applied = token;
			},
			serial: SERIAL,
			fetchImpl,
		});

		expect(result.paired).toBe(false);
		expect(result.error).toBe("subscription-required");
		expect(applied).toBeUndefined();
	});

	test("surfaces 409 consumed / 410 expired / 400 invalid without a token", async () => {
		for (const [status, error] of [
			[409, "claim-code-consumed"],
			[410, "claim-code-expired"],
			[400, "invalid-claim-code"],
		] as const) {
			const { fetchImpl } = stubFetch(new Response("{}", { status }));
			let applied: string | undefined;
			const result = await completePlatformPairing("ABCDEFGH", {
				applyToken: (token) => {
					applied = token;
				},
				serial: SERIAL,
				fetchImpl,
			});
			expect(result.paired).toBe(false);
			expect(result.error).toBe(error);
			expect(applied).toBeUndefined();
		}
	});

	test("maps a network/timeout failure to network-error", async () => {
		const fetchImpl: PlatformFetch = async () => {
			throw new Error("connection refused");
		};
		let applied: string | undefined;

		const result = await completePlatformPairing("ABCDEFGH", {
			applyToken: (token) => {
				applied = token;
			},
			serial: SERIAL,
			fetchImpl,
		});

		expect(result.paired).toBe(false);
		expect(result.error).toBe("network-error");
		expect(applied).toBeUndefined();
	});

	test("rejects a malformed success body as invalid-platform-response", async () => {
		const { fetchImpl } = stubFetch(
			new Response(JSON.stringify({ deviceToken: 123 }), { status: 200 }),
		);
		let applied: string | undefined;

		const result = await completePlatformPairing("ABCDEFGH", {
			applyToken: (token) => {
				applied = token;
			},
			serial: SERIAL,
			fetchImpl,
		});

		expect(result.paired).toBe(false);
		expect(result.error).toBe("invalid-platform-response");
		expect(applied).toBeUndefined();
	});

	test("errors when PLATFORM_URL is not configured", async () => {
		delete process.env.PLATFORM_URL;
		let applied: string | undefined;

		const result = await completePlatformPairing("ABCDEFGH", {
			applyToken: (token) => {
				applied = token;
			},
			serial: SERIAL,
			fetchImpl: async () => new Response("{}"),
		});

		expect(result.paired).toBe(false);
		expect(result.error).toBe("platform-not-configured");
		expect(applied).toBeUndefined();
	});
});
