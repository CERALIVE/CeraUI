/**
 * A schema_version skew between the engine and the bindings CeraUI was built
 * against is the same fact for every probe and capability read, so repeated
 * observations of the same skew are logged once per engine instance. For older
 * peers without an instance ID, observed control loss re-arms the warning.
 *
 * A lost or unreachable connection starts a new connection generation; a
 * matching schema only clears the reported pair. A probe or read takes the
 * generation when it starts and passes it back, so one that outlived its
 * connection can neither use up nor clear the next connection's warning.
 */

interface SkewLogger {
	warn(message: string, meta?: unknown): void;
}

let reported: string | undefined;
let instanceId: string | undefined;
let generation = 0;

/** The engine connection generation a probe or read starts under. */
export function engineSchemaGeneration(): number {
	return generation;
}

/** Record the engine schema seen on a live connection; warn on a new skew. */
export function observeEngineSchema(
	logger: SkewLogger,
	versions: {
		readonly engine: string;
		readonly bindings: string;
		readonly engineVersion?: string;
		readonly instanceId?: string;
	},
	seenIn: number = generation,
): void {
	if (seenIn !== generation) return;
	if (versions.instanceId !== instanceId) {
		// A reply still in flight from the replaced peer must not reclaim ownership.
		if (instanceId !== undefined) generation += 1;
		instanceId = versions.instanceId;
		reported = undefined;
	}
	if (versions.engine === versions.bindings) {
		reported = undefined;
		return;
	}
	const key = `${versions.engine}\u0000${versions.bindings}`;
	if (reported === key) return;
	reported = key;
	logger.warn(
		"cerastream: engine schema_version differs from bindings (additive-only, informational)",
		{
			engine: versions.engine,
			bindings: versions.bindings,
			...(versions.engineVersion !== undefined
				? { engineVersion: versions.engineVersion }
				: {}),
		},
	);
}

/** The engine connection that showed the skew is gone; warn on the next one. */
export function forgetEngineSchemaSkew(seenIn: number = generation): void {
	if (seenIn !== generation) return;
	generation += 1;
	if (instanceId === undefined) reported = undefined;
}

export function resetEngineSchemaSkew(): void {
	forgetEngineSchemaSkew();
	instanceId = undefined;
	reported = undefined;
}
