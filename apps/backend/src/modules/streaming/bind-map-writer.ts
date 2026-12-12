/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

/*
  THE WRITER SIDE OF ADR-003 — effectful half.

  ADR-003 §5.1 fixes five rules and every one of them is load-bearing:

    1. each file is written to a UNIQUE temp sibling (`<target>.<pid>.<n>.tmp`),
       fsync-ed, then `rename(2)`-d into place — so a reader never sees a torn
       write, and two writers cannot clobber one temp;
    2. `BIND_IPS_FILE` is published FIRST, because the sidecar names the digest
       of the exact bytes that rename committed;
    3. THE SIDECAR RENAME IS THE COMMIT POINT — the mapping does not exist until
       it lands;
    4. `SIGHUP` comes last, after both renames (the caller's job);
    5. at startup BOTH files are republished BEFORE the sender is spawned.

  The window between renames — new IP bytes against an old sidecar — is real,
  named, and absorbed by the reader's bounded retry. The guarantee runs one way
  only: a reader seeing the NEW sidecar is guaranteed the content it names is on
  disk. We do not claim the converse, and we do not pretend the window is absent.

  PERMISSIONS ARE PART OF THE CONTRACT. §5.3 makes the reader REFUSE a sidecar
  that is a symlink, is not a regular file, or is group- or world-writable — the
  mapping decides where device traffic egresses. So the sidecar is created 0600
  and its temp sibling is too, or the very first read answers `unreadable`.
*/

import { createHash } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";

import { logger } from "../../helpers/logger.ts";
import {
	type InterfaceCheck,
	InterfaceReplacedError,
	interfaceEffect,
} from "../network/interface-effect.ts";

import {
	type BondEntry,
	buildBindMapDocument,
	isMappableEntry,
	renderIpsFile,
	sameMapping,
} from "./bind-map.ts";

/** Why a publication could not put a usable mapping on disk. */
export type BindMapPublishFailure =
	| "unmappable"
	| "ips_write_failed"
	| "sidecar_write_failed";

export type BindMapPublication =
	| {
			readonly ok: true;
			readonly generation: number;
			readonly changed: boolean;
			readonly sidecarPath: string;
	  }
	| {
			readonly ok: false;
			readonly reason: BindMapPublishFailure;
			readonly changed: boolean;
	  };

export interface BindMapWriterDeps {
	readonly ipsFile: string;
	readonly sidecarFile: string;
	readonly writeFile: (path: string, contents: string) => Promise<void>;
	readonly renameFile: (from: string, to: string) => Promise<void>;
	readonly removeFile: (path: string) => Promise<void>;
	readonly captureAdapterProof?: (
		generation: number,
		entries: readonly BondEntry[],
	) => Promise<void>;
}

const SIDECAR_MODE = 0o600;

/**
 * Write + fsync + close. `Bun.write` is deliberately NOT used here: it does not
 * fsync, and an unsynced rename can leave an empty file behind a power cut on
 * the very device this exists for.
 */
async function writeFileSynced(path: string, contents: string): Promise<void> {
	const handle = await open(path, "w", SIDECAR_MODE);
	try {
		await handle.writeFile(contents);
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export function defaultBindMapWriterDeps(
	ipsFile: string,
	sidecarFile: string,
): BindMapWriterDeps {
	return {
		ipsFile,
		sidecarFile,
		writeFile: writeFileSynced,
		renameFile: rename,
		removeFile: (path) => unlink(path),
	};
}

/** Derive the sidecar path from the ips-file path when none is configured. */
export function defaultSidecarPath(ipsFile: string): string {
	return `${ipsFile}.bindmap.json`;
}

/**
 * Generations are reserved once per write attempt and never reused by this
 * writer process. Only a successful publication advances the committed value.
 */
let committedGeneration = 0;
let reservedGeneration = 0;
let publicationTail: Promise<void> = Promise.resolve();
let tempCounter = 0;
let lastPublished: readonly BondEntry[] | undefined;

/** Drop the writer session (test isolation). Never call from production code. */
export function resetBindMapWriter(): void {
	committedGeneration = 0;
	reservedGeneration = 0;
	tempCounter = 0;
	lastPublished = undefined;
}

/** The generation the last successful publication carried, or 0 if none. */
export function currentBindMapGeneration(): number {
	return committedGeneration;
}

function tempPath(target: string): string {
	tempCounter += 1;
	return `${target}.${process.pid}.${tempCounter}.tmp`;
}

async function removeTemp(
	deps: BindMapWriterDeps,
	path: string,
): Promise<void> {
	try {
		await deps.removeFile(path);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
			logger.warn("bind-map: failed to remove temporary file", { error });
	}
}

/**
 * Publish the IP list and its sidecar, in that order.
 *
 * `changed` answers "does the sender need a SIGHUP" and is true for a
 * MAPPING-ONLY change as well as an IP-list change — moving a link from one
 * interface to another leaves the IP bytes byte-identical, so a digest-only
 * comparison would silently skip the reload that is the entire point.
 */
export function publishBondMapping(
	entries: readonly BondEntry[],
	deps: BindMapWriterDeps,
	current?: InterfaceCheck,
): Promise<BindMapPublication> {
	// Queue the whole pair: serializing only the sidecar could mix two writes.
	const publication = publicationTail.then(() =>
		writeBondMapping(entries, deps, current),
	);
	publicationTail = publication.then(
		() => undefined,
		() => undefined,
	);
	return publication;
}

async function writeBondMapping(
	entries: readonly BondEntry[],
	deps: BindMapWriterDeps,
	current?: InterfaceCheck,
): Promise<BindMapPublication> {
	const changed =
		lastPublished === undefined || !sameMapping(lastPublished, entries);
	const ipsContent = renderIpsFile(entries);

	const ipsTemp = tempPath(deps.ipsFile);
	const sidecarTemp = tempPath(deps.sidecarFile);
	const mappable = entries.every(isMappableEntry);
	const nextGeneration = ++reservedGeneration;
	let sidecarStaged = false;
	try {
		if (mappable && deps.captureAdapterProof) {
			try {
				await interfaceEffect(current, () =>
					deps.captureAdapterProof?.(nextGeneration, entries),
				);
			} catch (error) {
				if (error instanceof InterfaceReplacedError) throw error;
				logger.debug("bind-map: adapter proof unavailable", { error });
			}
		}
		try {
			await deps.writeFile(ipsTemp, ipsContent);
		} catch (error) {
			logger.error("bind-map: failed to publish the IP list", { error });
			return { ok: false, reason: "ips_write_failed", changed: false };
		}
		try {
			await interfaceEffect(current, () =>
				deps.renameFile(ipsTemp, deps.ipsFile),
			);
		} catch (error) {
			if (error instanceof InterfaceReplacedError) throw error;
			logger.error("bind-map: failed to publish the IP list", { error });
			return { ok: false, reason: "ips_write_failed", changed: false };
		}
		if (mappable) {
			interfaceEffect(current, () => undefined);
			const digest = createHash("sha256")
				.update(ipsContent, "utf8")
				.digest("hex");
			try {
				await deps.writeFile(
					sidecarTemp,
					JSON.stringify(buildBindMapDocument(entries, nextGeneration, digest)),
				);
				sidecarStaged = true;
			} catch (error) {
				logger.error("bind-map: failed to stage the sidecar", { error });
			}
		}
		if (!mappable || !sidecarStaged) {
			interfaceEffect(current, () => {
				lastPublished = [...entries];
			});
			await retireSidecar(deps);
			return {
				ok: false,
				reason: mappable ? "sidecar_write_failed" : "unmappable",
				changed,
			};
		}
		try {
			await interfaceEffect(current, () =>
				deps.renameFile(sidecarTemp, deps.sidecarFile),
			);
		} catch (error) {
			await retireSidecar(deps);
			if (error instanceof InterfaceReplacedError) throw error;
			logger.error("bind-map: failed to publish the sidecar", { error });
			interfaceEffect(current, () => {
				lastPublished = [...entries];
			});
			return { ok: false, reason: "sidecar_write_failed", changed };
		}
		return interfaceEffect(current, () => {
			committedGeneration = nextGeneration;
			lastPublished = [...entries];
			return {
				ok: true,
				generation: nextGeneration,
				changed,
				sidecarPath: deps.sidecarFile,
			};
		});
	} finally {
		await removeTemp(deps, ipsTemp);
		await removeTemp(deps, sidecarTemp);
	}
}

async function retireSidecar(deps: BindMapWriterDeps): Promise<void> {
	try {
		await deps.removeFile(deps.sidecarFile);
	} catch {
		// Absent is the state we wanted; anything else is already logged above.
	}
}
