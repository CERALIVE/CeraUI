import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { z } from "zod";

export type SenderView = {
	readonly boot: () => string;
	readonly namespace: () => string;
	readonly process: (
		pid: number,
	) =>
		| { readonly pid: number; readonly parent: number; readonly birth: string }
		| undefined;
};

function namespace(): string {
	const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n");
	const proc = mounts.filter((line) => line.split(" ")[4] === "/proc");
	if (
		proc.length !== 1 ||
		!proc[0]?.includes(" - proc ") ||
		proc[0].split(" ")[3] !== "/" ||
		/\bhidepid=/.test(proc[0]) ||
		mounts.some((line) =>
			/^\/proc\/(?:\d+|self)(?:\/|$)/.test(line.split(" ")[4] ?? ""),
		) ||
		readlinkSync("/proc/self") !== String(process.pid)
	)
		throw new Error("incomplete sender process view");
	return `${readlinkSync("/proc/self/ns/pid")}/${readlinkSync("/proc/self/ns/time")}`;
}

function inspect(pid: number) {
	if (!Number.isSafeInteger(pid) || pid < 2)
		throw new Error("invalid sender pid");
	const path = `/proc/${pid}`;
	// Missing stat inside a visible directory is ambiguous. Only absence of the
	// PID directory itself in the original unrestricted view proves departure.
	try {
		if (!lstatSync(path).isDirectory())
			throw new Error("invalid process entry");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return;
		throw error;
	}
	const stat = readFileSync(`${path}/stat`, "utf8");
	const end = stat.lastIndexOf(") ");
	const fields = stat
		.slice(end + 2)
		.trimEnd()
		.split(" ");
	const birth = fields[19];
	if (
		!stat.startsWith(`${pid} (`) ||
		end < 0 ||
		fields.length < 50 ||
		!/^[A-Za-z]$/.test(fields[0] ?? "") ||
		!/^\d+$/.test(fields[1] ?? "") ||
		!birth ||
		!/^[1-9]\d{0,19}$/.test(birth)
	)
		throw new Error("ambiguous sender identity");
	return { pid, parent: Number(fields[1]), birth };
}

export const senderView: SenderView = {
	boot: () =>
		z
			.uuidv4()
			.parse(readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()),
	namespace,
	process: inspect,
};

const group = "/system.slice/ceralive.service";
const directory = `/sys/fs/cgroup${group}`;

export type ServiceView = Pick<SenderView, "namespace" | "process"> & {
	readonly self: number;
	readonly membership: () => string;
	readonly mounts: () => string;
	readonly stats: () => string;
	readonly members: () => string;
};

const service: ServiceView = {
	...senderView,
	self: process.pid,
	membership: () => readFileSync("/proc/self/cgroup", "utf8"),
	mounts: () => readFileSync("/proc/self/mountinfo", "utf8"),
	stats: () => readFileSync(`${directory}/cgroup.stat`, "utf8"),
	members: () => readFileSync(`${directory}/cgroup.procs`, "utf8"),
};

/** A no-record upgrade can account only for this backend and descendants
 * created after it started (e.g. the singleton lock helper). Never signal. */
export function priorServiceEmpty(view: ServiceView = service): boolean {
	const space = view.namespace();
	if (!/^pid:\[\d+\]\/time:\[\d+\]$/.test(space)) return false;
	const mounts = view.mounts().split("\n");
	const root = mounts.filter((line) => line.split(" ")[4] === "/sys/fs/cgroup");
	if (
		root.length !== 1 ||
		root[0]?.split(" ")[3] !== "/" ||
		!root[0].includes(" - cgroup2 ") ||
		mounts.some((line) => /^\/sys\/fs\/cgroup\//.test(line.split(" ")[4] ?? ""))
	)
		return false;
	const intact = () =>
		view.membership().trimEnd() === `0::${group}` &&
		view
			.stats()
			.split("\n")
			.filter((line) => line.startsWith("nr_descendants "))
			.join() === "nr_descendants 0";
	if (!intact()) return false;
	const census = view.members();
	const members = census.trimEnd().split("\n");
	if (
		!members.includes(String(view.self)) ||
		members.length > 128 ||
		new Set(members).size !== members.length
	)
		return false;
	const pending = new Map<number, number>();
	const births = new Map<number, string>();
	for (const entry of members) {
		if (!/^[1-9]\d*$/.test(entry)) return false;
		const pid = Number(entry);
		if (!Number.isSafeInteger(pid) || pid > 2147483647) return false;
		if (pid === view.self) continue;
		const member = view.process(pid);
		if (!member || member.pid !== pid || !/^[1-9]\d{0,19}$/.test(member.birth))
			return false;
		births.set(pid, member.birth);
		pending.set(pid, member.parent);
	}
	const known = new Set([view.self]);
	while (pending.size > 0) {
		const count = pending.size;
		for (const [pid, parent] of pending) {
			if (!known.has(parent)) continue;
			known.add(pid);
			pending.delete(pid);
		}
		if (pending.size === count) return false;
	}
	for (const [pid, birth] of births) {
		const member = view.process(pid);
		if (
			member?.pid !== pid ||
			member.birth !== birth ||
			!known.has(member.parent)
		)
			return false;
	}
	return view.members() === census && intact() && space === view.namespace();
}
