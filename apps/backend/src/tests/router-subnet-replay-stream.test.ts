import { afterEach, expect, jest, spyOn, test } from "bun:test";
import * as runner from "../helpers/run.ts";
import {
	commitMutationEntry,
	readMutationEntry,
} from "../modules/modems/mutation-journal.ts";
import { overrideMutationRollbackForTest } from "../modules/modems/mutation-rollback.ts";
import { hilinkDhcpSettingsBody } from "../modules/network/hilink-documents.ts";
import { HILINK_SESSION_PATH } from "../modules/network/hilink-session.ts";
import * as netdev from "../modules/network/netdev-lifetime.ts";
import { defaultSubnetRewriteDeps as router } from "../modules/network/router-subnet-hygiene.ts";
import * as boot from "../modules/streaming/armed-stream-marker.ts";
import {
	awaitRecoveryBarrier,
	isRecoveryPending,
} from "../modules/streaming/recovery-barrier.ts";
import { bindStreamLiveness } from "../modules/streaming/stream-liveness.ts";
import { JournalRetryClock } from "./helpers/journal-reconciliation-harness.ts";
import { useReplayHarness } from "./helpers/journal-replay-harness.ts";
import {
	initMutationRecovery,
	routerSubnetRollback,
} from "./helpers/stream-replay-fixtures.ts";

useReplayHarness();
afterEach(() => jest.restoreAllMocks());

function settings(subnet: string) {
	return {
		address: `${subnet}.1`,
		netmask: "255.255.255.0",
		dhcpStatus: "1",
		startAddress: `${subnet}.100`,
		endAddress: `${subnet}.200`,
		leaseTime: "86400",
		dnsStatus: "1",
		primaryDns: `${subnet}.1`,
		secondaryDns: "8.8.8.8",
	};
}

const edges = ["entry", "session", "locate", "post", "disconnect"] as const;
for (const sameBoot of [true, false]) {
	for (const edge of edges) {
		test(`${sameBoot ? "same" : "different"} boot: hold at ${edge} defers subnet replay without losing the restore`, async () => {
			const bootId = crypto.randomUUID();
			let held = edge === "entry";
			// Inspection is unavailable until boot clears. Do not consume the
			// outstanding rollback as a failed identity check during that hold.
			spyOn(boot, "readSystemBootId").mockImplementation(() =>
				held ? undefined : bootId,
			);
			const issued = { ifindex: 7, node: "1:2", present: true };
			spyOn(netdev, "netdevLifetimeFence").mockReturnValue(
				Object.assign(() => true, { issued }),
			);
			const current = settings("192.168.8");
			const target = settings("192.168.9");
			using _router = overrideMutationRollbackForTest(
				"router-subnet",
				routerSubnetRollback,
			);
			await commitMutationEntry({
				version: 1,
				kind: "router-subnet",
				stableKey: "usb:a",
				state: "executing",
				attemptId: "subnet",
				startedAt: 1,
				updatedAt: 1,
				history: [{ state: "executing", at: 1 }],
				preState: {
					current,
					target,
					ifname: "wwan0",
					adminUrl: `http://${current.address}`,
					netdev: {
						...issued,
						bootId: sameBoot ? bootId : crypto.randomUUID(),
					},
				},
			});

			let resumed = false;
			let reachable = edge !== "locate";
			let record = target;
			let sessions = 0;
			const writes: string[] = [];
			const forbidden: string[] = [];
			const submit = (action: string) => {
				writes.push(action);
				if (held) forbidden.push(action);
				if (!resumed && edge === action) held = true;
			};
			spyOn(router, "fetchViaInterface").mockImplementation(async (_, urls) =>
				urls.map((url) => {
					if (!reachable || new URL(url).hostname !== record.address) return "";
					if (url.endsWith(HILINK_SESSION_PATH)) {
						if (++sessions === 2 && edge === "session") held = true;
						return "<response><SesInfo>fixture</SesInfo><TokInfo>fixture</TokInfo></response>";
					}
					return hilinkDhcpSettingsBody(record)
						.replace("<request>", "<response>")
						.replace("</request>", "</response>");
				}),
			);
			spyOn(router, "wait").mockImplementation(async () => {
				if (!resumed && edge === "locate") held = true;
			});
			spyOn(router, "postViaInterface").mockImplementation(
				async (_, _url, body) => {
					submit("post");
					if (body === hilinkDhcpSettingsBody(current)) record = current;
					reachable = false;
					return "";
				},
			);
			spyOn(runner, "run").mockImplementation(async (_, argv) => {
				submit(argv[1] ?? "unexpected");
				reachable = argv[1] === "connect";
				return "";
			});
			const restore = bindStreamLiveness(() => (held ? "unknown" : "idle"));
			try {
				const clock = new JournalRetryClock();
				const first = await initMutationRecovery({ sleep: clock.sleep });
				expect(held).toBe(true);
				expect(forbidden).toEqual([]);
				expect(first).toMatchObject({
					unreadable: 1,
					blocked: 0,
					rolledBack: 0,
				});
				expect((await readMutationEntry("usb:a"))?.state).toBe("executing");
				expect(isRecoveryPending()).toBe(true);
				const done = awaitRecoveryBarrier();
				resumed = true;
				held = false;
				clock.advance();
				await Promise.race([done, clock.at(2)]);
				expect(writes.filter((action) => action === "post")).toEqual(["post"]);
				expect(record).toEqual(current);
				expect(reachable).toBe(true);
				expect(await readMutationEntry("usb:a")).toBeUndefined();
				expect(isRecoveryPending()).toBe(false);
			} finally {
				restore();
			}
		});
	}
}
