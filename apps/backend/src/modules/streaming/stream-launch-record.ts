import {
	closeSync,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import { prepareHandleSchema, startAttemptIdSchema } from "@ceraui/cerastream";
import { z } from "zod";
import { readPersistentRecordSync } from "../../helpers/persistent-record.ts";
import { openStoredStateDirectory } from "../system/update-orchestrator/stored-state-file.ts";

export const launchUuid = z.uuidv4().regex(/^[0-9a-f-]+$/);
const uuid = launchUuid;
const decimal = z.string().regex(/^[1-9]\d{0,19}$/);
const preparation = z.strictObject({
	mode: z.enum(["scoped", "fenced"]),
	instance: uuid.nullable(),
	handle: prepareHandleSchema.nullable(),
	attempt: startAttemptIdSchema.nullable(),
	stage: z.enum(["prepare", "prepared", "start", "answered", "refused"]),
});
const engine = z.union([
	z.strictObject({
		mode: z.literal("legacy"),
		instance: uuid.nullable(),
		stage: z.enum(["start", "answered", "refused"]),
	}),
	preparation.refine(
		(value) =>
			(value.mode === "fenced"
				? value.handle !== null && value.instance !== null
				: value.handle === null) &&
			(value.stage === "prepare") === (value.attempt === null),
	),
]);
export type EngineWrite = z.infer<typeof engine>;

export function followsWrite(previous: EngineWrite | null, next: EngineWrite) {
	if (!previous)
		return next.mode === "legacy"
			? next.stage === "start"
			: next.stage === "prepare";
	if (previous.mode === "legacy" || next.mode === "legacy") return false;
	if (
		previous.instance !== next.instance ||
		previous.mode !== next.mode ||
		previous.handle !== next.handle
	)
		return false;
	if (previous.stage === "prepare") return next.stage === "prepared";
	return (
		previous.stage === "prepared" &&
		next.stage === "start" &&
		previous.attempt === next.attempt
	);
}

const record = z
	.strictObject({
		version: z.literal(1),
		boot: uuid,
		namespace: z.string().regex(/^pid:\[\d+\]\/time:\[\d+\]$/),
		publicId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
		physicalId: uuid,
		sender: z.union([
			z.enum(["possible", "not-created"]),
			z.strictObject({ pid: z.int().min(2).max(2147483647), birth: decimal }),
		]),
		engine: engine.nullable(),
		reservationReleased: z.boolean(),
		state: z.enum(["pending", "committed", "abandoned"]),
		stream: z.strictObject({ instance: uuid, id: uuid }).nullable(),
		restrictSuccessor: z.boolean(),
	})
	.refine(
		(value) =>
			(typeof value.sender !== "string" ||
				(value.engine === null && value.state !== "committed")) &&
			(value.state === "committed" || value.stream === null) &&
			value.restrictSuccessor === (value.stream === null) &&
			(value.engine?.stage !== "answered" ||
				value.engine.mode === "legacy" ||
				value.reservationReleased) &&
			(!value.reservationReleased ||
				value.engine?.mode === "scoped" ||
				value.engine?.mode === "fenced"),
	);

export type LaunchRecord = z.infer<typeof record>;

/** Keep all transitions synchronous under the backend singleton. First publish
 * is no-replace; later writes compare the entire prior revision, not just PID. */
export class LaunchStore {
	readonly path: string;
	constructor(readonly marker: string) {
		this.path = `${marker}.launch.json`;
	}

	prepare(): void {
		const dir = dirname(this.path);
		const parent = openStoredStateDirectory(dirname(dir), true);
		try {
			try {
				mkdirSync(`/proc/self/fd/${parent}/${basename(dir)}`, { mode: 0o700 });
				fsyncSync(parent);
			} catch (error) {
				if (
					!(
						error instanceof Error &&
						"code" in error &&
						error.code === "EEXIST"
					)
				)
					throw error;
			}
		} finally {
			closeSync(parent);
		}
		closeSync(this.directory());
	}

	private directory(): number {
		const fd = openStoredStateDirectory(dirname(this.path), true);
		try {
			const info = fstatSync(fd);
			if (info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0)
				throw new Error("unsafe launch directory");
			return fd;
		} catch (error) {
			closeSync(fd);
			throw error;
		}
	}

	read(): LaunchRecord | undefined {
		closeSync(this.directory());
		const result = readPersistentRecordSync(this.path, 4096, (json) =>
			record.parse(json),
		);
		if (result.kind === "absent") return;
		if (result.kind !== "valid") throw new Error("unreadable launch record");
		const info = lstatSync(this.path);
		if (
			info.uid !== process.getuid?.() ||
			(info.mode & 0o077) !== 0 ||
			info.nlink !== 1
		)
			throw new Error("unsafe launch record");
		return result.value;
	}

	check(expected: LaunchRecord | undefined): void {
		if (JSON.stringify(this.read()) !== JSON.stringify(expected))
			throw new Error("launch owner changed");
	}

	write(previous: LaunchRecord | undefined, next: LaunchRecord): LaunchRecord {
		const value = record.parse(next);
		const parent = this.directory();
		const target = `/proc/self/fd/${parent}/${basename(this.path)}`;
		const temp = `${target}.${crypto.randomUUID()}.tmp`;
		try {
			const fd = openSync(temp, "wx", 0o600);
			let renamed = false;
			try {
				try {
					writeFileSync(fd, JSON.stringify(value));
					fsyncSync(fd);
				} finally {
					closeSync(fd);
				}
				this.check(previous);
				if (previous === undefined) linkSync(temp, target);
				else {
					renameSync(temp, target);
					renamed = true;
				}
			} finally {
				if (!renamed) unlinkSync(temp);
			}
			fsyncSync(parent);
			return value;
		} finally {
			closeSync(parent);
		}
	}

	remove(previous: LaunchRecord): void {
		this.check(previous);
		const parent = this.directory();
		try {
			unlinkSync(`/proc/self/fd/${parent}/${basename(this.path)}`);
			fsyncSync(parent);
		} finally {
			closeSync(parent);
		}
	}
}
