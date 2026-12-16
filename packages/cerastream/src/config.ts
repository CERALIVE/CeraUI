import { readFileSync, writeFileSync } from 'node:fs';
import {
	DEFAULT_BALANCER,
	DEFAULT_MAX_BITRATE,
	DEFAULT_MIN_BITRATE,
	DEFAULT_SRT_LATENCY,
} from './constants.js';
import {
	type CerastreamConfig,
	cerastreamConfigSchema,
	type PartialCerastreamConfig,
} from './types.js';

// Persisted-config helpers. The unified engine config IS the `start` params
// (types.cerastreamConfigSchema), so a config written here is exactly what
// `client.start()` accepts — wire shape and stored profile cannot drift.

/** Default on-device config path (systemd `StateDirectory=cerastream`). */
export const DEFAULT_CONFIG_PATH = '/var/lib/cerastream/config.json';

/** Validate and pretty-print a config to its canonical JSON form. */
export function serializeCerastreamConfig(config: PartialCerastreamConfig): string {
	const parsed = cerastreamConfigSchema.parse(config);
	return `${JSON.stringify(parsed, null, 2)}\n`;
}

/** Validate `config` and write it to disk as canonical JSON. Returns the path. */
export function writeCerastreamConfig(
	config: PartialCerastreamConfig,
	path: string = DEFAULT_CONFIG_PATH,
): string {
	writeFileSync(path, serializeCerastreamConfig(config));
	return path;
}

/** Read + validate a config from disk. Throws on a missing file or bad shape. */
export function readCerastreamConfig(path: string = DEFAULT_CONFIG_PATH): CerastreamConfig {
	return cerastreamConfigSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

/**
 * Coerce a loose/legacy config object into a valid {@link CerastreamConfig},
 * filling defaults for any omitted bitrate/SRT/balancer field before validation.
 * Use it to migrate a stored profile to the current schema; it throws if the
 * required `pipeline` + `srt.host`/`srt.port` cannot be recovered.
 */
export function migrateCerastreamConfig(input: unknown): CerastreamConfig {
	if (typeof input !== 'object' || input === null) {
		throw new TypeError('migrateCerastreamConfig: expected a config object');
	}
	const raw = input as Record<string, unknown>;
	const srt = asRecord(raw.srt);
	const bitrate = asRecord(raw.bitrate);

	const candidate: Record<string, unknown> = {
		...raw,
		srt: {
			...srt,
			latency_ms: srt.latency_ms ?? DEFAULT_SRT_LATENCY,
		},
		bitrate: {
			min_bitrate: bitrate.min_bitrate ?? DEFAULT_MIN_BITRATE,
			max_bitrate: bitrate.max_bitrate ?? DEFAULT_MAX_BITRATE,
			balancer: bitrate.balancer ?? DEFAULT_BALANCER,
		},
	};
	return cerastreamConfigSchema.parse(candidate);
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}
