/**
 * A client that just signed in learns whether a stream runs before anything
 * else, and without the status snapshot: one unreadable inventory row makes
 * that builder throw, and a page with no stream state cannot offer Stop.
 *
 * Driven over a real Bun WebSocket server and the real login procedure.
 */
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
import { lifecycleStateSchema, type UsbDevicesWire } from "@ceraui/rpc/schemas";
import type { Server } from "bun";
import * as mocks from "../mocks/mock-service.ts";
import {
	clearUsbDevicesWire,
	deliverUsbDevicesWire,
	getUsbDevicesWire,
	mockUsbDevicesWire,
} from "../modules/devices/usb-devices-wire.ts";
import {
	observeUsb,
	startUsbDeviceMonitoring,
} from "../modules/devices/usb-monitor.ts";
import * as usb from "../modules/devices/usb-tree.ts";
import * as modemStatus from "../modules/modems/modem-status.ts";
import { setup } from "../modules/setup.ts";
import { pinLaunchedAudio } from "../modules/streaming/armed-stream-marker.ts";
import { acceptStartAudio } from "../modules/streaming/start-audio.ts";
import {
	seedStreamLifecycleState,
	setStreamStopRestartRequired,
	updateStreamLifecycleState,
} from "../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { getDeviceStatsSnapshot } from "../modules/system/device-stats-snapshot.ts";
import { createWebSocketHandler } from "../rpc/adapter.ts";
import { initSocketData } from "../rpc/context.ts";
import { issueKioskSessionToken } from "../rpc/procedures/auth.procedure.ts";
import { buildInitialStatus } from "../rpc/procedures/status.procedure.ts";
import { getPasswordHash, setPasswordHash } from "../rpc/state/password.ts";
import type { SocketData } from "../rpc/types.ts";

type Frame = Record<string, unknown> & { id?: string };

const PASSWORD = "first-frame-fixture";
let server: Server<SocketData>;
let savedHash: string | undefined;
let savedSshUser: string | undefined;
const open = new Set<WebSocket>();

const present = { ...mockUsbDevicesWire(), board: "first-frame" };
const unavailable: UsbDevicesWire = {
	status: "unavailable",
	board: present.board,
	nodes: [],
};
let savedUsb: UsbDevicesWire | undefined;

function seedUsb(wire: UsbDevicesWire | undefined) {
	clearUsbDevicesWire();
	if (wire !== undefined) deliverUsbDevicesWire(wire, () => undefined);
}

const usbFrames = (frames: Frame[]) =>
	frames.filter(
		({ status }) =>
			typeof status === "object" && status !== null && "usb_devices" in status,
	);

/** A signed-out page on the real server, recording every frame in order. */
async function connect() {
	const client = new WebSocket(`ws://127.0.0.1:${server.port}`);
	open.add(client);
	const frames: Frame[] = [];
	const waiting: Array<{ id: string; resolve: () => void }> = [];
	client.addEventListener("message", ({ data }) => {
		const frame: Frame = JSON.parse(String(data));
		frames.push(frame);
		for (const entry of waiting) if (entry.id === frame.id) entry.resolve();
	});
	const opened = Promise.withResolvers<void>();
	client.addEventListener("open", () => opened.resolve(), { once: true });
	await opened.promise;
	function call(id: string, path: string[], input?: unknown): Promise<void> {
		const reply = Promise.withResolvers<void>();
		waiting.push({ id, resolve: reply.resolve });
		client.send(JSON.stringify({ id, path, input }));
		return reply.promise;
	}
	return {
		frames,
		call,
		close: () => client.close(),
		/** Ends when the server answers a later request: every push is in. */
		drain: () => call("drain", ["no", "such", "procedure"]),
	};
}

const streamFacts = (frames: Frame[]) =>
	frames.filter(
		({ status }) =>
			typeof status === "object" &&
			status !== null &&
			("is_streaming" in status || "stream_lifecycle" in status),
	);

const noStopWarning = {
	stop_restart_required: false,
	stop_restart_recovered: false,
};

beforeAll(() => {
	savedHash = getPasswordHash();
	// buildInitialStatus() fires getSshStatus(), which rejects on a malformed
	// setup.ssh_user a sibling test file may have left in the shared setup object.
	savedSshUser = setup.ssh_user;
	setup.ssh_user = undefined;
	server = Bun.serve<SocketData>({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request, self) =>
			self.upgrade(request, { data: initSocketData() })
				? undefined
				: new Response("no upgrade", { status: 400 }),
		websocket: createWebSocketHandler(),
	});
});

afterAll(async () => {
	await server.stop(true);
	setPasswordHash(savedHash);
	setup.ssh_user = savedSshUser;
});

beforeEach(() => {
	savedUsb = getUsbDevicesWire();
	seedUsb(structuredClone(present));
	setPasswordHash(
		Bun.password.hashSync(PASSWORD, { algorithm: "bcrypt", cost: 4 }),
	);
});

afterEach(() => {
	seedUsb(savedUsb);
	for (const client of open) client.close();
	open.clear();
	updateStatus(false);
	seedStreamLifecycleState("idle");
	pinLaunchedAudio(undefined);
});

describe("the first frame after a sign-in", () => {
	test.each([false, true])(
		"replays history before a tree is available (inventory failed: %s)",
		async (failed) => {
			seedUsb(undefined);
			const held = Promise.withResolvers<usb.UsbTree>();
			const mode = spyOn(mocks, "shouldUseMocks").mockReturnValue(false);
			const reader = spyOn(usb, "readUsbTree").mockReturnValue(held.promise);
			const stop = startUsbDeviceMonitoring();
			mode.mockRestore();
			const modems = spyOn(modemStatus, "buildModemsWireMessage");
			try {
				if (failed)
					modems.mockImplementation(() => {
						throw new Error("inventory unavailable");
					});
				observeUsb({
					busnum: 1,
					devnum: 2,
					product: "0bda:0066",
					side: "usb2",
					type: "0/0/0",
					interfaces: "",
					action: "remove",
					devpath: "/devices/platform/aaaa0000.usb/usb1/1-1",
				});
				const page = await connect();
				await page.call("login", ["auth", "login"], {
					password: PASSWORD,
					persistent_token: false,
				});
				await page.drain();
				expect(page.frames[1]?.status).toHaveProperty("is_streaming");
				expect(page.frames[1]?.status).not.toHaveProperty("usb_events");
				expect(
					page.frames.filter(
						(f) => f.status && Object.hasOwn(f.status, "usb_events"),
					),
				).toMatchObject([
					{
						status: {
							usb_events: {
								live: false,
								rows: [{ reason: "remove", kind: "other", count: 1 }],
							},
						},
					},
				]);
			} finally {
				stop();
				held.resolve({ board: null, status: "ok", roots: [] });
				reader.mockRestore();
				modems.mockRestore();
			}
		},
	);
	for (const [method, credentials] of [
		["password", () => ({ password: PASSWORD, persistent_token: false })],
		[
			"token",
			() => ({ token: issueKioskSessionToken(), persistent_token: true }),
		],
	] as const) {
		test.each([
			{ cache: "present", wire: present },
			{ cache: "unavailable", wire: unavailable },
			{ cache: "miss", wire: undefined },
		])(
			`${method} sign-in with failed inventory: one reply, stream first, USB fallback ($cache)`,
			async ({ wire }) => {
				seedUsb(structuredClone(wire));
				updateStatus(true);
				seedStreamLifecycleState("streaming");
				const guest = await connect();
				const peer = await connect();
				await peer.call("login", ["auth", "login"], credentials());
				await peer.drain();
				expect(peer.frames[0]).toMatchObject({ result: { success: true } });
				expect(peer.frames.filter(({ id }) => id === "login")).toHaveLength(1);
				expect(usbFrames(peer.frames)).toHaveLength(wire ? 1 : 0);
				if (wire) {
					expect(streamFacts(peer.frames).at(-1)?.status).toMatchObject({
						usb_devices: wire,
					});
				}
				const heard = peer.frames.length;
				const modems = spyOn(
					modemStatus,
					"buildModemsWireMessage",
				).mockImplementation(() => {
					throw new Error("unreadable modem row");
				});
				try {
					const page = await connect();
					await page.call("login", ["auth", "login"], credentials());
					await page.drain();
					await Promise.all([guest.drain(), peer.call("after", ["none"])]);

					expect(page.frames[0]).toMatchObject({
						id: "login",
						result: { success: true },
					});
					expect(page.frames[1]).toEqual({
						status: {
							is_streaming: true,
							stream_lifecycle: "streaming",
							...noStopWarning,
						},
					});
					expect(streamFacts(page.frames)).toHaveLength(1);
					expect(modems).toHaveBeenCalled();
					expect(guest.frames.map(({ id }) => id)).toEqual(["drain"]);
					expect(usbFrames(guest.frames)).toEqual([]);
					expect(usbFrames(peer.frames.slice(heard))).toEqual([]);
					expect(streamFacts(peer.frames.slice(heard))).toEqual([]);

					const fallback = wire ? [{ status: { usb_devices: wire } }] : [];
					expect({
						loginReplies: page.frames.filter(({ id }) => id === "login").length,
						usb: usbFrames(page.frames),
					}).toEqual({ loginReplies: 1, usb: fallback });
					expect(
						page.frames
							.slice(2)
							.filter((frame) => !("id" in frame) && !("seq" in frame)),
					).toEqual(fallback);
					if (wire) {
						const published: UsbDevicesWire[] = [];
						expect(
							deliverUsbDevicesWire(structuredClone(wire), (next) =>
								published.push(next),
							),
						).toBe(false);
						expect(published).toEqual([]);
					} else {
						expect(getUsbDevicesWire()).toBeUndefined();
					}
				} finally {
					modems.mockRestore();
				}
			},
		);
	}

	test("reports the old Stop as unconfirmed even if the recovered device's inventory cannot hydrate", async () => {
		seedStreamLifecycleState("stop_failed");
		setStreamStopRestartRequired(true);
		updateStreamLifecycleState("idle");
		setStreamStopRestartRequired(false);
		const inventory = spyOn(
			modemStatus,
			"buildModemsWireMessage",
		).mockImplementation(() => {
			throw new Error("unreadable modem row");
		});
		try {
			const page = await connect();
			await page.call("login", ["auth", "login"], {
				token: issueKioskSessionToken(),
				persistent_token: true,
			});
			await page.drain();
			expect(page.frames[0]).toMatchObject({
				id: "login",
				result: { success: true },
			});
			expect(page.frames[1]).toEqual({
				status: {
					is_streaming: false,
					stream_lifecycle: "idle",
					stop_restart_required: false,
					stop_restart_recovered: true,
				},
			});
			expect(streamFacts(page.frames)).toHaveLength(1);
		} finally {
			inventory.mockRestore();
		}
	});

	test.each([
		{
			name: "returning tab borrows no silence from the previous session",
			asrc: "Pipeline default",
			audioOff: false,
			returning: true,
		},
		{
			name: "fresh tab learns the current stream is silent",
			asrc: "No audio",
			audioOff: true,
			returning: false,
		},
		{
			name: "an adopted stream does not claim known audio",
			asrc: undefined,
			audioOff: undefined,
			returning: true,
		},
	])(
		"$name before a failed inventory-dependent status pull",
		async ({ asrc, audioOff, returning }) => {
			const credentials = {
				token: issueKioskSessionToken(),
				persistent_token: true,
			};
			if (returning) {
				updateStatus(true);
				seedStreamLifecycleState("streaming");
				pinLaunchedAudio(acceptStartAudio({ asrc: "No audio" }).config);
				const previous = await connect();
				await previous.call("login", ["auth", "login"], credentials);
				await previous.drain();
				expect(streamFacts(previous.frames).at(-1)?.status).toMatchObject({
					audio_off_active: true,
				});
				previous.close();
				updateStatus(false);
				seedStreamLifecycleState("idle");
			}
			pinLaunchedAudio(
				asrc === undefined ? undefined : acceptStartAudio({ asrc }).config,
			);
			updateStatus(true);
			seedStreamLifecycleState("streaming");
			const inventory = spyOn(
				modemStatus,
				"buildModemsWireMessage",
			).mockImplementation(() => {
				throw new Error("unreadable modem row");
			});
			try {
				const page = await connect();
				await page.call("login", ["auth", "login"], credentials);
				await page.call("pull", ["status", "getStatus"]);
				expect(page.frames[0]).toMatchObject({
					id: "login",
					result: { success: true },
				});
				expect(page.frames[1]).toEqual({
					status: {
						is_streaming: true,
						stream_lifecycle: "streaming",
						...noStopWarning,
						...(audioOff === undefined ? {} : { audio_off_active: audioOff }),
					},
				});
				expect(page.frames.find(({ id }) => id === "pull")).toMatchObject({
					error: { code: "INTERNAL_ERROR" },
				});
				expect(streamFacts(page.frames)).toHaveLength(1);
			} finally {
				inventory.mockRestore();
			}
		},
	);

	test.each(
		lifecycleStateSchema.options.flatMap((stream_lifecycle) =>
			[true, false].map((is_streaming) => ({ is_streaming, stream_lifecycle })),
		),
	)(
		"carries the pair as it is once the sign-in resolves: %j",
		async (current) => {
			updateStatus(!current.is_streaming);
			seedStreamLifecycleState(
				current.stream_lifecycle === "idle" ? "streaming" : "idle",
			);
			// The stream moves on while the server is verifying the password.
			const verify = spyOn(Bun.password, "verify").mockImplementation(
				async () => {
					updateStatus(current.is_streaming);
					seedStreamLifecycleState(current.stream_lifecycle);
					return true;
				},
			);
			try {
				const page = await connect();
				await page.call("login", ["auth", "login"], {
					password: PASSWORD,
					persistent_token: false,
				});
				await page.drain();

				expect(verify).toHaveBeenCalledTimes(1);
				expect(page.frames[1]).toEqual({
					status: { ...current, ...noStopWarning },
				});
				for (const { status } of streamFacts(page.frames))
					expect(status).toMatchObject(current);
			} finally {
				verify.mockRestore();
			}
		},
	);

	test("is followed by the same hydration as before, in the same order", async () => {
		updateStatus(true);
		seedStreamLifecycleState("streaming");
		const page = await connect();
		await page.call("login", ["auth", "login"], {
			password: PASSWORD,
			persistent_token: false,
		});
		await page.drain();

		// Broadcasts carry a seq; the add-on snapshot is sent when it resolves.
		const [first, ...hydration] = page.frames.filter(
			(frame) => !("id" in frame) && !("seq" in frame) && !("addons" in frame),
		);
		expect(first).toEqual({
			status: {
				is_streaming: true,
				stream_lifecycle: "streaming",
				...noStopWarning,
			},
		});
		const snapshot = JSON.parse(JSON.stringify(buildInitialStatus()));
		expect(first?.status).not.toHaveProperty("active_audio");
		expect(snapshot.status.active_audio).toBeNull();
		expect(hydration.map((frame) => Object.keys(frame)[0])).toEqual([
			"config",
			"pipelines",
			...(snapshot.relays ? ["relays"] : []),
			"status",
			"netif",
			"uplinks",
			"uplink-steering",
			"uplink-shaper",
			"sharing_diag",
			"sensors",
			...(getDeviceStatsSnapshot() ? ["device-stats"] : []),
			"cpu",
			"revisions",
			"acodecs",
			"devices",
			"sources",
			...(snapshot.capabilities ? ["capabilities"] : []),
			"health",
			"notification",
			"notification",
		]);
		expect(hydration.at(-1)).toMatchObject({
			notification: { remove: [{ id: "ui-out-of-date" }] },
		});
		// The authenticated push adds the cached USB tree, which is not part of
		// `getStatus`.
		expect(page.frames.filter(({ id }) => id === "login")).toHaveLength(1);
		expect(usbFrames(page.frames)).toHaveLength(1);
		expect(getUsbDevicesWire()).toEqual(present);
		expect(hydration.find((frame) => "status" in frame)).toEqual({
			status: {
				...snapshot.status,
				usb_devices: getUsbDevicesWire(),
			},
		});
	});

	test.each([
		["a wrong password", { password: "wrong", persistent_token: false }],
		["an unknown token", { token: "unknown", persistent_token: true }],
		["no credential", { persistent_token: false }],
	])("%s is told nothing about the stream", async (_, credentials) => {
		updateStatus(true);
		seedStreamLifecycleState("streaming");
		const page = await connect();
		await page.call("read", ["status", "getStatus"]);
		await page.call("login", ["auth", "login"], credentials);
		await page.call("stop", ["streaming", "stop"]);
		await page.drain();

		expect(page.frames.map(({ id }) => id)).toEqual([
			"read",
			"login",
			"stop",
			"drain",
		]);
		expect(page.frames[0]).toHaveProperty("error");
		expect(page.frames[1]).toMatchObject({ result: { success: false } });
		expect(JSON.stringify(page.frames)).not.toContain("is_streaming");
		expect(JSON.stringify(page.frames)).not.toContain("stream_lifecycle");
		expect(JSON.stringify(page.frames)).not.toContain("usb_devices");
	});

	test("an unconfigured device tells a signed-out page only to set a password", async () => {
		setPasswordHash(undefined);
		updateStatus(true);
		const page = await connect();
		await page.call("login", ["auth", "login"], {
			password: PASSWORD,
			persistent_token: false,
		});
		await page.drain();

		expect(page.frames[0]).toEqual({ status: { set_password: true } });
		expect(streamFacts(page.frames)).toEqual([]);
		expect(JSON.stringify(page.frames)).not.toContain("usb_devices");
	});

	test("goes to the page that signed in and to no other page", async () => {
		updateStatus(true);
		seedStreamLifecycleState("streaming");
		const credentials = { password: PASSWORD, persistent_token: false };
		const guest = await connect();
		const peer = await connect();
		await peer.call("login", ["auth", "login"], credentials);
		await peer.drain();
		const heard = peer.frames.length;

		const page = await connect();
		await page.call("login", ["auth", "login"], credentials);
		await page.drain();
		await Promise.all([guest.drain(), peer.call("after", ["none"])]);

		expect(streamFacts(page.frames)).toHaveLength(2);
		expect(streamFacts(peer.frames.slice(heard))).toEqual([]);
		expect(guest.frames.map(({ id }) => id)).toEqual(["drain"]);
		expect(usbFrames(page.frames)).toHaveLength(1);
		expect(usbFrames(peer.frames.slice(heard))).toEqual([]);
		expect(usbFrames(guest.frames)).toEqual([]);
	});
});
