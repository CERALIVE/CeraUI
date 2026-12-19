import { expect, spyOn, test } from "bun:test";
import { DUAL_STACK_FIXTURES as vectors } from "@ceralive/control-protocol/fixtures";
import { buildSrtlaSendArgs } from "@ceraui/srtla-send/sender";
import * as network from "../network/network-interfaces.ts";
import {
	initControlChannel,
	prepareManagedRelay,
	withdrawPair,
} from "./channel.ts";
import {
	DOWNSTREAM_COMMAND_TYPES,
	type Frame,
	HandshakeDeviceSchema,
} from "./protocol.ts";
import { RelayPrepare } from "./relay-prepare.ts";

const push = (slot: unknown) => ({
	...vectors.prepareRequest,
	type: "ingest.slots",
	payload: { slots: [slot] },
});
const noDns = async (): Promise<string[]> => {
	throw new Error("literal went through DNS");
};

function channel(advertised = true) {
	const sent: Frame[] = [];
	const relay = new RelayPrepare(async (frame) => {
		sent.push(frame);
		return true;
	}, advertised);
	relay.receive(vectors.hubHello);
	relay.receive(push(vectors.dualSlot));
	return { sent, relay };
}

test.each([true, false])(
	"verified channel: advertise and send prepare only with sender support (%s)",
	async (supported) => {
		const frames: Frame[] = [];
		let open: () => void = () => {};
		let close: () => void = () => {};
		let deliver: (data: string) => void = () => {};
		let reconnect: () => void = () => {};
		const links = spyOn(network, "setIpv6LinkUser");
		// The channel loads the module on demand; this import settles after its.
		const told = async () => {
			await import("../network/network-interfaces.ts");
			return links.mock.calls;
		};
		try {
			await initControlChannel({
				canDial: () => true,
				probePair: async () => supported,
				getControlToken: () => "fixture",
				verifyToken: () => ({}),
				getConfig: () => ({ selected_ingest_endpoint: "slot-example" }),
				setTimer: (fn) => {
					reconnect = fn;
					return setTimeout(() => {}, 0);
				},
				resolveEndpoint: () => ({
					url: "wss://example.test",
					host: "example.test",
					pinned: true,
				}),
				createSocket: () => ({
					onOpen(fn) {
						open = fn;
					},
					onClose(fn) {
						close = fn;
					},
					onMessage(fn) {
						deliver = fn;
					},
					onError() {},
					ping() {},
					close() {},
					send(data, done) {
						frames.push(JSON.parse(data));
						done();
					},
				}),
			});
			open();
			if (!supported) {
				const hello = frames[0];
				expect(hello?.type).toBe("device.hello");
				const { supportedTypes, deviceCaps } = HandshakeDeviceSchema.parse(
					hello?.payload,
				);
				expect(supportedTypes).toEqual([...DOWNSTREAM_COMMAND_TYPES]);
				expect(deviceCaps).not.toHaveProperty("srtla_endpoint_pair_version");
				expect(supportedTypes).not.toContain("relaySessionPrepare");
				deliver(JSON.stringify(vectors.hubHello));
				deliver(JSON.stringify(push(vectors.dualSlot)));
				// The saved destination stands, whatever the hub's list says.
				expect(await prepareManagedRelay("slot-example")).toBeUndefined();
				deliver(
					JSON.stringify({ ...push(vectors.dualSlot), payload: { slots: [] } }),
				);
				expect(await prepareManagedRelay("slot-example")).toBeUndefined();
				expect(
					frames.some((frame) => frame.type === "relaySessionPrepare"),
				).toBe(false);
				expect(await told()).toEqual([]);
				return;
			}
			expect(frames[0]?.payload).toMatchObject({
				deviceCaps: { srtla_endpoint_pair_version: 1 },
				supportedTypes: expect.arrayContaining(["relaySessionPrepare"]),
			});
			deliver(JSON.stringify(vectors.hubHello));
			expect(await prepareManagedRelay("slot-example")).toBeUndefined();
			deliver(
				JSON.stringify({ ...push(vectors.dualSlot), payload: { slots: [] } }),
			);
			await expect(prepareManagedRelay("slot-example")).rejects.toThrow(
				"managed_slot_unavailable",
			);
			deliver(
				JSON.stringify(push({ ...vectors.dualSlot, edgeCandidates: null })),
			);
			await expect(prepareManagedRelay("slot-example")).rejects.toThrow(
				"managed_slot_unavailable",
			);
			deliver(JSON.stringify(push(vectors.dualSlot)));
			expect(await told()).toEqual([["relay", true]]);
			const launching = prepareManagedRelay("slot-example");
			const request = frames.at(-1);
			expect(request?.type).toBe("relaySessionPrepare");
			close();
			deliver(JSON.stringify({ ...vectors.prepareSuccess, cid: request?.cid }));
			await expect(launching).rejects.toThrow("relay_prepare_failed");
			expect(await told()).toEqual([
				["relay", true],
				["relay", false],
			]);

			// The sender was replaced by one without pairs.
			reconnect();
			open();
			deliver(JSON.stringify(vectors.hubHello));
			deliver(JSON.stringify(push(vectors.dualSlot)));
			expect((await told()).at(-1)).toEqual(["relay", true]);
			withdrawPair();
			expect((await told()).at(-1)).toEqual(["relay", false]);
			expect(await prepareManagedRelay("slot-example")).toBeUndefined();
		} finally {
			links.mockRestore();
			await initControlChannel({ canDial: () => false });
		}
	},
);

test("six-second deadline pins IPv4 and a late result cannot change the next launch", async () => {
	const { relay, sent } = channel();
	const launch = await relay.prepare("slot-example", noDns);
	expect(launch.endpoint).toEqual(vectors.endpointIpv4Legacy);
	const next = relay.prepare("slot-example", noDns);
	relay.receive({ ...vectors.prepareSuccess, cid: sent[0]?.cid });
	relay.receive({ ...vectors.prepareFailure, cid: sent[1]?.cid });
	await expect(next).rejects.toThrow("relay_prepare_failed");
}, 8000);

test("only a correlated prepare overrides the entire slot and supplies both literals to the sender", async () => {
	const { sent, relay } = channel();
	const launch = relay.prepare("slot-example", noDns);
	const cid = sent[0]?.cid;
	expect(cid).toBeDefined();
	if (!cid) throw new Error("Missing relay prepare correlation ID");
	expect(sent).toEqual([{ ...vectors.prepareRequest, cid }]);
	relay.receive(vectors.prepareFailure);
	const applied = {
		...vectors.prepareSuccess.payload.applied,
		host: "192.0.2.40",
		hostIpv6: "2001:db8::40",
		srtlaPort: 6000,
		endpointSetId: "b".repeat(64),
	};
	relay.receive({
		...vectors.prepareSuccess,
		cid,
		payload: { ok: true, applied },
	});
	const { endpoint, current } = await launch;
	expect(endpoint).toEqual(applied);
	expect(
		buildSrtlaSendArgs({
			srtlaHost: endpoint.host,
			srtlaHostIpv6: endpoint.hostIpv6,
			srtlaPort: endpoint.srtlaPort,
			ipsFile: "ips",
		}),
	).toEqual([
		"5000",
		"192.0.2.40",
		"6000",
		"ips",
		"--conn-timeout-ms",
		"15000",
		"--receiver-ipv6",
		"2001:db8::40",
	]);
	relay.receive(push(vectors.legacyLiteralSlot));
	expect(current()).toBe(false);
	expect(endpoint.hostIpv6).toBe("2001:db8::40");
});

test("unsupported sender and unknown command keep only the automatic IPv4", async () => {
	const { relay, sent } = channel(false);
	expect((await relay.prepare("slot-example", noDns)).endpoint).toEqual(
		vectors.endpointIpv4Legacy,
	);
	expect(sent).toEqual([]);
	const peer = channel();
	const request = peer.relay.prepare("slot-example", noDns);
	peer.relay.receive({
		...vectors.prepareFailure,
		cid: peer.sent[0]?.cid,
		payload: { ok: false, applied: null, error: "unknown_command" },
	});
	expect((await request).endpoint).toEqual(vectors.endpointIpv4Legacy);
});

test("denial, invalid pair, changed slot and closed socket never authorize a fallback", async () => {
	for (const outcome of [
		"denial",
		"mapped",
		"missing-id",
		"changed",
		"closed",
	]) {
		const { relay, sent } = channel();
		const request = relay.prepare("slot-example", noDns);
		const cid = sent[0]?.cid;
		if (outcome === "closed") relay.close();
		if (outcome === "changed") relay.receive(push(vectors.legacyLiteralSlot));
		if (outcome === "denial") relay.receive({ ...vectors.prepareFailure, cid });
		relay.receive({
			...vectors.prepareSuccess,
			cid,
			payload: {
				ok: true,
				applied: {
					...vectors.prepareSuccess.payload.applied,
					...(outcome === "mapped" && { hostIpv6: "0:0:0:0:0:ffff:c000:201" }),
					...(outcome === "missing-id" && { endpointSetId: undefined }),
				},
			},
		});
		await expect(request).rejects.toThrow();
	}
});

test("a missing probe never redirects prepare to another candidate", async () => {
	const { relay, sent } = channel();
	relay.receive(push({ ...vectors.dualSlot, edgeCandidates: [] }));
	const request = relay.prepare("slot-example", noDns);
	expect(sent[0]?.payload).toEqual(vectors.prepareRequest.payload);
	relay.receive({ ...vectors.prepareSuccess, cid: sent[0]?.cid });
	expect((await request).endpoint.hostIpv6).toBe(vectors.endpointPair.hostIpv6);
});

test("legacy managed names require exactly one A and never escape as names", async () => {
	const { relay } = channel();
	relay.receive(push(vectors.legacyHostnameSlot));
	expect(
		(await relay.prepare("slot-example", async () => ["192.0.2.1"])).endpoint
			.host,
	).toBe("192.0.2.1");
	for (const answers of [[], ["192.0.2.1", "192.0.2.2"], ["2001:db8::1"]])
		await expect(
			relay.prepare("slot-example", async () => answers),
		).rejects.toThrow();
	relay.receive(push({ ...vectors.dualSlot, port: 5555 }));
	await expect(relay.prepare("slot-example", noDns)).rejects.toThrow(
		"invalid_automatic_endpoint",
	);
	relay.receive(
		push({
			...vectors.dualSlot,
			edgeCandidates: [{ ...vectors.candidate, hostIpv6: "::ffff:192.0.2.10" }],
		}),
	);
	await expect(relay.prepare("slot-example", noDns)).rejects.toThrow(
		"invalid_automatic_endpoint",
	);
});
