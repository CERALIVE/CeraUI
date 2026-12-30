import { createHash } from "node:crypto";
import { z } from "zod";
import { readStoredStateBytes } from "../system/update-orchestrator/stored-state-file.ts";
import {
	decodeAuthorityUtf8,
	parseAuthorityJson,
} from "../system/update-orchestrator/strict-authority-json.ts";
import { PROVIDER_CATALOG_SHA256 } from "./provider-catalog-digest.ts";

const path = "/usr/share/ceralive/carriers/v1.json";
const maxBytes = 128 * 1024;
const unavailable = Object.freeze({ kind: "unavailable" } as const);

function parseCatalog(bytes: Uint8Array) {
	const raw = parseAuthorityJson(decodeAuthorityUtf8(bytes));
	const { entries } = z
		.strictObject({ version: z.literal(1), entries: z.unknown() })
		.parse(raw);
	if (!entries || typeof entries !== "object" || Array.isArray(entries))
		return undefined;

	const login = z
		.string()
		.max(128)
		.regex(/^[^\p{Cc}\p{Cs}\u2028\u2029]*$/u);
	const row = z.tuple([
		z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/),
		login,
		login,
		z.enum(["prepaid", "postpaid", "both", "unspecified"]),
	]);
	function example([apn, username, password, plan]: z.infer<typeof row>) {
		return Object.freeze({
			kind: "example" as const,
			apn,
			...(username && { providerUsername: username }),
			...(password && { providerPassword: password }),
			plan,
		});
	}

	const index = new Map<string, ReturnType<typeof example>>();
	for (const [code, value] of Object.entries(entries)) {
		if (!/^[0-9]{5,6}$/.test(code)) return undefined;
		index.set(code, example(row.parse(value)));
	}
	return (code: string | undefined) => index.get(code ?? "") ?? unavailable;
}

type Catalog = ReturnType<typeof parseCatalog>;

export function createProviderApnReader(
	expectedDigest: string | null,
	read: (path: string, limit: number) => Promise<Uint8Array | null>,
) {
	let cached: Promise<Catalog> | undefined;

	async function load(): Promise<Catalog> {
		if (!expectedDigest) return undefined;
		const bytes = await read(path, maxBytes);
		if (!bytes || bytes.length > maxBytes) return undefined;
		if (createHash("sha256").update(bytes).digest("hex") !== expectedDigest)
			return undefined;
		return parseCatalog(bytes);
	}

	// Publish one promise before yielding. Only the next explicit Help retries.
	return () => {
		cached ??= load()
			.catch(() => undefined)
			.then((catalog) => {
				if (!catalog) cached = undefined;
				return catalog;
			});
		return cached;
	};
}

export const loadProviderApnCatalog = createProviderApnReader(
	PROVIDER_CATALOG_SHA256,
	readStoredStateBytes,
);
