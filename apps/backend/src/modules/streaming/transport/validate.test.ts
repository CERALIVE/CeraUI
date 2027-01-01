import { afterEach, describe, expect, it, spyOn } from "bun:test";

import { probeReachability } from "./validate.ts";

const open: Array<{ close(): void }> = [];

afterEach(() => {
	while (open.length > 0) {
		try {
			open.pop()?.close();
		} catch {
			// already closed
		}
	}
});

describe("probeReachability", () => {
	it.each(["ENETUNREACH", "EHOSTUNREACH"])(
		"reports refused when socket setup throws %s synchronously",
		async (code) => {
			const socketSpy = spyOn(Bun, "udpSocket").mockImplementation(() => {
				throw Object.assign(new Error(code), { code });
			});
			try {
				await expect(probeReachability("192.0.2.1", 9999)).resolves.toEqual({
					reachable: false,
					reason: "refused",
				});
			} finally {
				socketSpy.mockRestore();
			}
		},
	);

	it("rejects with the original unexpected synchronous socket setup error", async () => {
		const error = new Error("unexpected socket setup failure");
		const socketSpy = spyOn(Bun, "udpSocket").mockImplementation(() => {
			throw error;
		});
		try {
			await expect(probeReachability("192.0.2.1", 9999)).rejects.toBe(error);
		} finally {
			socketSpy.mockRestore();
		}
	});

	it("sends one fresh REG2 per check and recognizes the receiver's rejection", async () => {
		const packets: Uint8Array[] = [];
		const server = await Bun.udpSocket({
			socket: {
				data(socket, buf, port, addr) {
					packets.push(new Uint8Array(buf));
					socket.send(new Uint8Array([0x92, 0x11]), port, addr);
				},
			},
		});
		open.push(server);

		for (let i = 0; i < 2; i++) {
			expect(await probeReachability("127.0.0.1", server.port, 1000)).toEqual({
				reachable: true,
			});
		}
		expect(packets).toHaveLength(2);
		for (const packet of packets) {
			expect(packet).toHaveLength(258);
			expect([...packet.subarray(0, 2)]).toEqual([0x92, 0x01]);
			expect(packet.subarray(2)).not.toEqual(new Uint8Array(256));
		}
		expect(packets[0]).not.toEqual(packets[1]);
	});

	for (const [name, bytes, reachable] of [
		["bare REG_ERR", [0x92, 0x10], true],
		["padded REG_ERR", [0x92, 0x10, 0, 0], true],
		["padded REG_NGP", [0x92, 0x11, ...new Uint8Array(256)], true],
		["nonzero padding", [0x92, 0x11, 0, 1], false],
		["short reply", [0x92], false],
		["REG3", [0x92, 0x02], false],
		["pong", [112, 111, 110, 103], false],
	] as const) {
		it(`classifies ${name}`, async () => {
			const server = await Bun.udpSocket({
				socket: {
					data(socket, _buf, port, addr) {
						socket.send(new Uint8Array(bytes), port, addr);
					},
				},
			});
			open.push(server);
			expect(await probeReachability("127.0.0.1", server.port, 1000)).toEqual(
				reachable
					? { reachable: true }
					: { reachable: false, reason: "unexpected_reply" },
			);
		});
	}

	it("reports refused when no listener is bound to the port", async () => {
		// Bind then immediately release a port so it is almost certainly closed;
		// a connected UDP probe to a dead loopback port draws ICMP unreachable.
		const placeholder = await Bun.udpSocket({});
		const deadPort = placeholder.port;
		placeholder.close();

		const result = await probeReachability("127.0.0.1", deadPort, 1000);
		expect(result).toEqual({ reachable: false, reason: "refused" });
	});

	it("reports timeout when an open port never answers", async () => {
		// A bound-but-silent listener keeps the port open (no ICMP refusal) and
		// never replies, so the probe can only resolve via its timeout bound.
		const silent = await Bun.udpSocket({ socket: { data() {} } });
		open.push(silent);

		const start = Date.now();
		const result = await probeReachability("127.0.0.1", silent.port, 150);
		expect(result).toEqual({ reachable: false, reason: "timeout" });
		expect(Date.now() - start).toBeGreaterThanOrEqual(140);
	});

	it("settles within the timeout bound even for a black-hole address", async () => {
		// TEST-NET-1 (RFC 5737) is non-routable; packets are dropped → timeout,
		// and the promise must still settle inside the bound (no event-loop wedge).
		const start = Date.now();
		const result = await probeReachability("192.0.2.1", 9999, 200);
		expect(result.reachable).toBe(false);
		expect(Date.now() - start).toBeLessThan(2000);
	});
});
