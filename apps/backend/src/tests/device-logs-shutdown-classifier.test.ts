import { expect, test } from "bun:test";
import type { DeviceEvent } from "@ceraui/rpc/schemas";
import { classifyBoot } from "../modules/device-logs/shutdown-classifier.ts";
import { record } from "./helpers/device-query.ts";

const stopped = "d93fb3c9c24d451a97cea615ce59c00b";
const started = "f77379a8490b408bbe5f6940505a777b";
const ordinary = (count: number) =>
	Array.from({ length: count }, (_, n) => record(n));
const request: DeviceEvent = {
	id: "request",
	seq: 1,
	bootId: "a".repeat(32),
	at: 1,
	code: "shutdown_requested",
	family: "device",
	severity: "info",
	params: {},
};
const input = () => ({
	isCurrent: false,
	tail: ordinary(20),
	nextBootHead: [],
	storeEvents: [],
});

test("current takes precedence over all shutdown evidence", () => {
	expect(
		classifyBoot({
			...input(),
			isCurrent: true,
			tail: [record(1, { MESSAGE_ID: stopped })],
		}),
	).toEqual({ shutdown: "current", evidence: [] });
});

test.each([
	"shutdown.target",
	"reboot.target",
	"poweroff.target",
	"final.target",
])("PID 1 reaching %s proves clean even before later evidence", (target) => {
	expect(
		classifyBoot({
			...input(),
			tail: [record(1, { _PID: "1", UNIT: target })],
			nextBootHead: [
				record(2, {
					_SYSTEMD_UNIT: "systemd-journald.service",
					MESSAGE: "corrupted",
				}),
			],
			storeEvents: [request],
		}),
	).toEqual({ shutdown: "clean", evidence: ["shutdown_target"] });
});

test.each([
	{ _PID: "2", UNIT: "shutdown.target" },
	{ UNIT: "shutdown.target" },
	{ _PID: "1", UNIT: "shutdown.target.extra" },
	{ _PID: "1", UNIT: "other.target" },
	{ _PID: "1" },
])("only PID 1 and an exact shutdown target prove clean: %j", (fields) => {
	expect(classifyBoot({ ...input(), tail: [record(1, fields)] })).toEqual({
		shutdown: "unknown",
		evidence: ["too_few_entries"],
	});
});

test("the last lifecycle stop proves clean regardless of later ordinary records", () => {
	// Tail is newest first, exactly as the reverse reader delivers it.
	expect(
		classifyBoot({
			...input(),
			tail: [
				record(4),
				record(3, { MESSAGE_ID: stopped }),
				record(2, { MESSAGE_ID: started }),
				record(1, { MESSAGE_ID: stopped }),
			],
			nextBootHead: [
				record(5, {
					_SYSTEMD_UNIT: "systemd-journald.service",
					MESSAGE: "uncleanly shut down",
				}),
			],
		}),
	).toEqual({ shutdown: "clean", evidence: ["journal_stopped"] });
});

test("restart followed by a power cut is unclean despite an earlier stop", () => {
	expect(
		classifyBoot({
			...input(),
			tail: [
				...ordinary(18),
				record(2, { MESSAGE_ID: started }),
				record(1, { MESSAGE_ID: stopped }),
			],
		}),
	).toEqual({ shutdown: "unclean", evidence: ["no_shutdown_markers"] });
});

test("a PID 1 shutdown target anywhere in the tail outranks a later journal start", () => {
	expect(
		classifyBoot({
			...input(),
			tail: [
				record(3, { MESSAGE_ID: started }),
				record(2),
				record(1, { _PID: "1", UNIT: "shutdown.target" }),
			],
		}),
	).toEqual({ shutdown: "clean", evidence: ["shutdown_target"] });
});

test.each(["uncleanly shut down", "corrupted"])(
	"next boot journald %s evidence outranks missing or short tails",
	(message) => {
		expect(
			classifyBoot({
				...input(),
				tail: [],
				nextBootHead: [
					record(1, {
						_SYSTEMD_UNIT: "systemd-journald.service",
						MESSAGE: `File /journal was ${message}, replacing.`,
					}),
				],
			}),
		).toEqual({
			shutdown: "unclean",
			evidence: ["next_boot_unclean_journal"],
		});
	},
);

test.each([
	{ _SYSTEMD_UNIT: "ceralive.service", MESSAGE: "corrupted" },
	{ _SYSTEMD_UNIT: "systemd-journald-extra.service", MESSAGE: "corrupted" },
	{ _SYSTEMD_UNIT: "systemd-journald.service", MESSAGE: "cleanly shut down" },
])(
	"other next-boot messages do not prove an unclean shutdown: %j",
	(fields) => {
		expect(
			classifyBoot({ ...input(), tail: [], nextBootHead: [record(1, fields)] }),
		).toEqual({ shutdown: "unknown", evidence: ["no_entries"] });
	},
);

test.each([20, 21, 100])(
	"%i records without clean markers prove unclean",
	(count) => {
		expect(classifyBoot({ ...input(), tail: ordinary(count) })).toEqual({
			shutdown: "unclean",
			evidence: ["no_shutdown_markers"],
		});
	},
);

test.each([1, 5, 19])(
	"%i records without markers stay unknown even with a request event",
	(count) => {
		expect(
			classifyBoot({
				...input(),
				tail: ordinary(count),
				storeEvents: [request],
			}),
		).toEqual({ shutdown: "unknown", evidence: ["too_few_entries"] });
	},
);

test("no records stay unknown even when the store recorded shutdown intent", () => {
	expect(
		classifyBoot({ ...input(), tail: [], storeEvents: [request] }),
	).toEqual({ shutdown: "unknown", evidence: ["no_entries"] });
});

test("a shutdown request is intent, never a clean shutdown receipt", () => {
	expect(classifyBoot({ ...input(), storeEvents: [request] })).toEqual({
		shutdown: "unclean",
		evidence: ["no_shutdown_markers", "shutdown_requested_event"],
	});
});

const FLUSH = "systemd-journal-flush.service";
const STARTING = "7d4958e842da4a758f6c1cdc7b36dcc5";
const FINISHED = "39f53479d3a045ac8e11786248231fbf";
const STOPPING = "de5b426a63be47a7b6ac3eaac82e2f6f";
const STOPPED = "9d1aaa27d60140bd96365438aad20286";
const DEACTIVATED = "7ad2d189f7e94e70a38c781354912448";
const CONSUMED = "ae8f7b866b0347b9af31fe1c80b127c0";
type Pid1Row = readonly [unit: string, messageId: string, message: string];
const pid1Fields = ([unit, messageId, message]: Pid1Row) => ({
	_PID: "1",
	_SYSTEMD_UNIT: "init.scope",
	SYSLOG_IDENTIFIER: "systemd",
	UNIT: unit,
	MESSAGE_ID: messageId,
	MESSAGE: message,
});
const pid1 = (n: number, row: Pid1Row) => record(n, pid1Fields(row));
const flushStop: Pid1Row = [
	FLUSH,
	STOPPING,
	"Stopping systemd-journal-flush.service - Flush Journal to Persistent Storage...",
];
// The newest persisted records of a clean `systemctl reboot` on a Rock 5B+
// (2026-12-14), oldest first: /var/log is bound from /data, so journald moves
// to /run while the flush unit stops and nothing later reaches the disk.
const rockRebootEnd: readonly Pid1Row[] = [
	[
		"systemd-growfs@data.service",
		STOPPED,
		"Stopped systemd-growfs@data.service - Grow File System on /data.",
	],
	[
		"system-systemd\\x2dgrowfs.slice",
		STOPPED,
		"Removed slice system-systemd\\x2dgrowfs.slice - Slice /system/systemd-growfs.",
	],
	flushStop,
	[
		"systemd-resolved.service",
		DEACTIVATED,
		"systemd-resolved.service: Deactivated successfully.",
	],
	[
		"systemd-resolved.service",
		STOPPED,
		"Stopped systemd-resolved.service - Network Name Resolution.",
	],
	[
		"systemd-resolved.service",
		CONSUMED,
		"systemd-resolved.service: Consumed 7.976s CPU time, 9M memory peak.",
	],
	[
		"ceralive-ingest-firewall.service",
		DEACTIVATED,
		"ceralive-ingest-firewall.service: Deactivated successfully.",
	],
	[
		"ceralive-ingest-firewall.service",
		STOPPED,
		"Stopped ceralive-ingest-firewall.service - CeraLive LAN-ingest ingress firewall (drop :1935/:4001 on WAN/modem uplinks).",
	],
	["boot.mount", DEACTIVATED, "boot.mount: Deactivated successfully."],
	["boot.mount", STOPPED, "Unmounted boot.mount - /boot."],
	[
		"etc-NetworkManager-system\\x2dconnections.mount",
		DEACTIVATED,
		"etc-NetworkManager-system\\x2dconnections.mount: Deactivated successfully.",
	],
	[
		"etc-NetworkManager-system\\x2dconnections.mount",
		STOPPED,
		"Unmounted etc-NetworkManager-system\\x2dconnections.mount - CeraLive persistent state bind: /etc/NetworkManager/system-connections backed by /data/nm/system-connections.",
	],
];
/** The reverse reader's 100-record window: newest first, older records after. */
const rockTail = (end: readonly Pid1Row[] = rockRebootEnd) => [
	...end.map((row, n) => pid1(1000 + n, row)).reverse(),
	...ordinary(100 - end.length),
];

test("a Rock reboot whose journal ends while the flush unit stops is clean", () => {
	expect(classifyBoot({ ...input(), tail: rockTail() })).toEqual({
		shutdown: "clean",
		evidence: ["journal_relinquished"],
	});
});

test("the flush unit's stop proves the hand-off even in a short tail", () => {
	expect(
		classifyBoot({
			...input(),
			tail: rockTail().slice(0, rockRebootEnd.length),
		}),
	).toEqual({ shutdown: "clean", evidence: ["journal_relinquished"] });
});

test("the same Rock tail without the flush unit's stop, as after a power cut, stays unclean", () => {
	expect(
		classifyBoot({
			...input(),
			tail: rockTail(rockRebootEnd.filter((row) => row !== flushStop)),
		}),
	).toEqual({ shutdown: "unclean", evidence: ["no_shutdown_markers"] });
});

test("a flush restart moves the journal back to disk, so a later power cut stays unclean", () => {
	// Tail is newest first: the restart's start records follow its stop.
	expect(
		classifyBoot({
			...input(),
			tail: [
				...ordinary(17),
				pid1(103, [
					FLUSH,
					FINISHED,
					"Finished systemd-journal-flush.service - Flush Journal to Persistent Storage.",
				]),
				pid1(102, [
					FLUSH,
					STARTING,
					"Starting systemd-journal-flush.service - Flush Journal to Persistent Storage...",
				]),
				pid1(101, flushStop),
			],
		}),
	).toEqual({ shutdown: "unclean", evidence: ["no_shutdown_markers"] });
});

test.each([
	{ _PID: "2" },
	{ UNIT: `${FLUSH}.extra` },
	{ UNIT: "systemd-resolved.service" },
	// A persisted "Stopped" means journald never left the disk.
	{ MESSAGE_ID: STOPPED },
])(
	"only PID 1 starting to stop the flush unit proves the hand-off: %j",
	(fields) => {
		expect(
			classifyBoot({
				...input(),
				tail: [
					record(101, { ...pid1Fields(flushStop), ...fields }),
					...ordinary(19),
				],
			}),
		).toEqual({ shutdown: "unclean", evidence: ["no_shutdown_markers"] });
	},
);

test("next-boot journal damage outranks the flush hand-off", () => {
	expect(
		classifyBoot({
			...input(),
			tail: rockTail(),
			nextBootHead: [
				record(1, {
					_SYSTEMD_UNIT: "systemd-journald.service",
					MESSAGE:
						"File /var/log/journal/x/system.journal corrupted or uncleanly shut down, renaming and replacing.",
				}),
			],
		}),
	).toEqual({ shutdown: "unclean", evidence: ["next_boot_unclean_journal"] });
});

test("service stopping alone does not claim a shutdown request", () => {
	expect(
		classifyBoot({
			...input(),
			storeEvents: [{ ...request, code: "service_stopping" }],
		}),
	).toEqual({ shutdown: "unclean", evidence: ["no_shutdown_markers"] });
});
