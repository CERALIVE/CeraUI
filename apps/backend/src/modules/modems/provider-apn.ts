import { createHash } from "node:crypto";
import { readStoredStateBytes } from "../system/update-orchestrator/stored-state-file.ts";
import {
	decodeAuthorityUtf8,
	parseAuthorityJson,
} from "../system/update-orchestrator/strict-authority-json.ts";
import { PROVIDER_CATALOG_SHA256 } from "./provider-catalog-digest.ts";

const path = "/usr/share/ceralive/carriers/v1.json";
const maxBytes = 128 * 1024;
const unavailable = Object.freeze({ kind: "unavailable" } as const);

// Keep first Help off the schema compiler's cold path.
function validLogin(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^[^\p{Cc}\p{Cs}\u2028\u2029]{0,128}$/u.test(value)
	);
}

function example(value: unknown) {
	if (!Array.isArray(value) || value.length !== 4) return undefined;
	const [apn, username, password, plan]: unknown[] = value;
	if (
		typeof apn !== "string" ||
		!/^[a-zA-Z0-9._-]{1,64}$/.test(apn) ||
		!validLogin(username) ||
		!validLogin(password) ||
		(plan !== "prepaid" &&
			plan !== "postpaid" &&
			plan !== "both" &&
			plan !== "unspecified")
	)
		return undefined;
	return Object.freeze({
		kind: "example",
		apn,
		...(username && { providerUsername: username }),
		...(password && { providerPassword: password }),
		plan,
	} as const);
}

function parseCatalog(bytes: Uint8Array) {
	const raw = parseAuthorityJson(decodeAuthorityUtf8(bytes));
	if (
		!raw ||
		typeof raw !== "object" ||
		Array.isArray(raw) ||
		!("version" in raw) ||
		raw.version !== 1 ||
		!("entries" in raw) ||
		Object.keys(raw).length !== 2
	)
		return undefined;
	const { entries } = raw;
	if (!entries || typeof entries !== "object" || Array.isArray(entries))
		return undefined;

	const index = new Map<string, NonNullable<ReturnType<typeof example>>>();
	for (const [code, value] of Object.entries(entries)) {
		if (!/^[0-9]{5,6}$/.test(code)) return undefined;
		const row = example(value);
		if (!row) return undefined;
		index.set(code, row);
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
