/**
 * A schema_version skew between the engine and the bindings CeraUI was built
 * against is the same fact for every probe and capability read, so repeated
 * observations of the same skew are logged once per engine instance. For older
 * peers without an instance ID, observed control loss re-arms the warning.
 *
 * Order fresh sockets by connection attempt and record the hello before any
 * further RPC. A late result from an older attempt cannot reclaim the warning.
 */

import {
	type CerastreamClient,
	CerastreamProtocolError,
	SCHEMA_VERSION,
} from "@ceralive/cerastream";
import { isEngineControlLoss } from "./engine-control-loss.ts";

interface SkewLogger {
	warn(message: string, meta?: unknown): void;
}

let reported: string | undefined;
let instanceId: string | undefined;
let peerKey: string | undefined;
let nextAttempt = 0;
let earliestCurrentAttempt = 0;
let retiredThrough = 0;
let peerEpoch = 0;
const sessionEpochs = new WeakMap<CerastreamClient, number>();
const lostSockets = new WeakSet<CerastreamClient>();

export function beginEngineSchemaObservation(): number {
	return ++nextAttempt;
}

export function recordEngineSchemaSocket(
	client: CerastreamClient,
	attempt: number,
	logger: SkewLogger,
	bindings: string = SCHEMA_VERSION,
): void {
	const hello = client.hello;
	const previousEpoch = peerEpoch;
	observeEngineHello(logger, hello, attempt, bindings);
	// A retired handshake only has authority if it established a different peer.
	if (
		(attempt > retiredThrough || peerEpoch !== previousEpoch) &&
		schemaPeerKey(
			hello.instance_id,
			hello.schema_version,
			hello.engine_version,
		) === peerKey
	)
		sessionEpochs.set(client, peerEpoch);
}

/** A successful Start or adopted status proves this session actually answered. */
export function confirmEngineSchemaSession(
	client: CerastreamClient,
	evidenceAttempt?: number,
	logger?: SkewLogger,
): void {
	if (sessionEpochs.get(client) === peerEpoch || lostSockets.has(client))
		return;
	const hello = client.hello;
	const key = schemaPeerKey(
		hello.instance_id,
		hello.schema_version,
		hello.engine_version,
	);
	// A session result can't replace an independently observed different peer.
	if (key === peerKey) {
		// A fresh response from an owned socket proves it survived another
		// socket's loss. Do not let it supersede an independent hello.
		sessionEpochs.set(client, peerEpoch);
		return;
	}
	if (
		evidenceAttempt === undefined ||
		logger === undefined ||
		evidenceAttempt <= retiredThrough ||
		earliestCurrentAttempt > retiredThrough
	)
		return;
	recordEngineSchemaSocket(client, evidenceAttempt, logger);
}

function schemaPeerKey(
	id: string | undefined,
	schema: string,
	release: string | undefined,
): string {
	return id === undefined ? JSON.stringify([schema, release]) : id;
}

export function observeEngineHello(
	logger: SkewLogger,
	hello: CerastreamClient["hello"],
	attempt: number,
	bindings: string = SCHEMA_VERSION,
): void {
	observeEngineSchema(
		logger,
		{
			engine: hello.schema_version,
			bindings,
			engineVersion: hello.engine_version,
			instanceId: hello.instance_id,
		},
		attempt,
	);
}

/** Record the engine schema seen on a live connection; warn on a new skew. */
export function observeEngineSchema(
	logger: SkewLogger,
	versions: {
		readonly engine: string;
		readonly bindings: string;
		readonly engineVersion?: string;
		readonly instanceId?: string | undefined;
	},
	attempt: number,
): void {
	if (attempt < earliestCurrentAttempt) return;
	const observedPeer = schemaPeerKey(
		versions.instanceId,
		versions.engine,
		versions.engineVersion,
	);
	// A pending hello for the lost peer is not recovery evidence. A different
	// identity is, provided no newer hello has already been accepted.
	if (
		attempt <= retiredThrough &&
		(peerKey === undefined || observedPeer === peerKey)
	)
		return;
	earliestCurrentAttempt = attempt;
	if (observedPeer !== peerKey) {
		peerEpoch += 1;
		peerKey = observedPeer;
	}
	if (versions.instanceId !== instanceId) {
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
export function noteEngineSchemaLoss(
	origin: number | CerastreamClient,
	error: unknown,
): void {
	const socket = typeof origin === "number" ? undefined : origin;
	if (
		!isEngineControlLoss(error, socket) ||
		error.code === "closed" ||
		error.discardReason !== undefined ||
		error.cause instanceof CerastreamProtocolError
	)
		return;
	if (
		typeof origin === "number" &&
		(origin <= retiredThrough || origin < earliestCurrentAttempt)
	)
		return;
	if (socket !== undefined) {
		if (lostSockets.has(socket)) return;
		lostSockets.add(socket);
	}
	if (socket !== undefined && sessionEpochs.get(socket) !== peerEpoch) return;
	// A pending hello predating this loss is not fresh recovery evidence.
	retiredThrough = nextAttempt;
	if (typeof origin === "number") earliestCurrentAttempt = origin + 1;
	peerEpoch += 1;
	if (instanceId === undefined) reported = undefined;
}

export function resetEngineSchemaSkew(): void {
	retiredThrough = nextAttempt;
	earliestCurrentAttempt = retiredThrough + 1;
	peerEpoch += 1;
	instanceId = undefined;
	peerKey = undefined;
	reported = undefined;
}
