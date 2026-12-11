import { isIPv6 } from "node:net";
import type { LogBundleFailureReason } from "@ceraui/rpc/schemas";
import { credentialSpans } from "./credential-members.ts";

export class BundleReadError extends Error {
	readonly code: "READ_FAILED" | "BUSY";
	/** The closed stage that refused; never a cause, an input or a secret's position. */
	constructor(readonly reason: LogBundleFailureReason | "busy" = "internal") {
		const code = reason === "busy" ? "BUSY" : "READ_FAILED";
		super(code);
		this.code = code;
	}
}

const percentCase = (value: string) =>
	value.replace(/%[0-9a-f]{2}/gi, (part) => part.toLowerCase());

function isLocalIPv4(a: number, b: number): boolean {
	return (
		a === 10 ||
		a === 127 ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 169 && b === 254) ||
		(a === 100 && b >= 64 && b <= 127)
	);
}

/** Held values shorter than this are not matched: too many false hits. */
export const MIN_REDACTED_LENGTH = 4;

type TextSpan = readonly [start: number, end: number];

interface Redactor {
	/**
	 * Kinds (sorted, unique) of held values that are NOT matched because they
	 * are shorter than {@link MIN_REDACTED_LENGTH}. Callers must not treat
	 * output as redacted while this is non-empty.
	 */
	readonly unredacted: readonly string[];
	structured(value: string | number | boolean | null): void;
	/** Held secrets only, without the identifier and address patterns. */
	known(value: string): { readonly text: string; readonly redactions: number };
	text(
		value: string,
		exempt?: { readonly boot: TextSpan; readonly numeric?: TextSpan },
	): { readonly text: string; readonly redactions: number };
}

export function buildRedactor(
	secrets: readonly { readonly kind: string; readonly value: string }[],
	bootIds?: ReadonlySet<string>,
): Redactor {
	const literals = new Map<string, string>();
	const unredacted = new Set<string>();
	let secretBytes = 0;
	for (const { kind, value } of secrets) {
		if (!/^[a-z][a-z0-9_]{0,31}$/.test(kind)) throw new BundleReadError();
		if (value.length < MIN_REDACTED_LENGTH) {
			if (value.length > 0) unredacted.add(kind);
			continue;
		}
		secretBytes += Buffer.byteLength(value);
		if (secretBytes > 64 * 1024) throw new BundleReadError("budget");
		const bytes = Buffer.from(value);
		const base64 = bytes.toString("base64");
		let uri: string;
		try {
			uri = encodeURIComponent(value);
		} catch {
			throw new BundleReadError();
		}
		for (const form of [
			value,
			JSON.stringify(value).slice(1, -1),
			uri,
			base64,
			base64.replace(/\+/g, "-").replace(/\//g, "_"),
			bytes.toString("base64url"),
		]) {
			const key = percentCase(form);
			if (!literals.has(key)) literals.set(key, `[REDACTED:${kind}]`);
		}
	}
	const alternatives = [...literals.keys()]
		.sort((a, b) => b.length - a.length)
		.map((value) =>
			value
				.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
				.replace(/%[0-9a-f]{2}/g, (part) =>
					part.replace(
						/[a-f]/g,
						(letter) => `[${letter}${letter.toUpperCase()}]`,
					),
				),
		);
	const exact = alternatives.length
		? new RegExp(alternatives.join("|"), "g")
		: null;
	const bootForms = [...(bootIds ?? [])]
		.filter((id) => /^[0-9a-f]{32}$/i.test(id))
		.flatMap((id) => [
			id,
			id.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-"),
		]);
	// A lookahead visits each start so overlapping IDs reach the span merger.
	const exactBoot = bootForms.length
		? new RegExp(`(?=(${bootForms.join("|")}))`, "gi")
		: null;
	return {
		unredacted: [...unredacted].sort(),
		structured(value: string | number | boolean | null) {
			if (exact === null || value === null) return;
			exact.lastIndex = 0;
			if (exact.test(String(value))) throw new BundleReadError("collision");
		},
		known(value: string) {
			if (exact === null) return { text: value, redactions: 0 };
			let redactions = 0;
			const text = value.replace(exact, (match) => {
				redactions++;
				return literals.get(percentCase(match)) ?? "[REDACTED]";
			});
			return { text, redactions };
		},
		text(value: string, exempt) {
			const spans: Array<{
				start: number;
				end: number;
				marker: string;
				known: boolean;
			}> = [];
			if (exact !== null) {
				for (const match of value.matchAll(exact))
					spans.push({
						start: match.index,
						end: match.index + match[0].length,
						marker: literals.get(percentCase(match[0])) ?? "",
						known: true,
					});
			}
			const addresses: Array<{
				readonly start: number;
				readonly end: number;
				readonly masked: boolean;
				readonly local: boolean;
			}> = [];
			for (const match of value.matchAll(
				/(?<![\w.])(?<![\da-f:]:)[\da-f]{0,4}:[\da-f:.]+(?:%[\w.~-]+)?(?![\w:%]|\.[\w:.])/gi,
			)) {
				const address = match[0].replace(/\.+$/, "");
				const host = address.split("%", 1)[0] ?? "";
				if (!isIPv6(host)) continue;
				const start = match.index;
				const end = start + address.length;
				let masked = /^[23][\da-f]{3}:/i.test(host);
				if (!masked && /(?:ffff|ff9b):/i.test(host)) {
					const canonical = new URL(`http://[${host}]`).hostname;
					const mapped = /^\[::ffff:([\da-f]+):[\da-f]+\]$/.exec(canonical);
					const translated = /^\[64:ff9b::(?:([\da-f]+):)?[\da-f]*\]$/.exec(
						canonical,
					);
					if (mapped || translated) {
						// A single translated hextet is the low 16 bits.
						const high = Number.parseInt(
							mapped?.[1] ?? translated?.[1] ?? "0",
							16,
						);
						masked = !isLocalIPv4(high >>> 8, high & 255);
					}
				}
				const local = /^(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/i.test(host);
				addresses.push({ start, end, masked, local });
				if (masked) {
					const bracketed = value[start - 1] === "[" && value[end] === "]";
					spans.push({
						start: bracketed ? start - 1 : start,
						end: bracketed ? end + 1 : end,
						marker: "[IP]",
						known: false,
					});
				}
			}
			const mask = (
				pattern: RegExp,
				replacement: (
					match: string,
					address?: (typeof addresses)[number],
				) => string,
				addressContext = false,
				ignore?: TextSpan,
				spanGroup = 0,
			) => {
				let addressIndex = 0;
				for (const match of value.matchAll(pattern)) {
					const text = match[spanGroup];
					if (!text) continue;
					const end = match.index + text.length;
					if (ignore && ignore[0] <= match.index && end <= ignore[1]) continue;
					let containing: (typeof addresses)[number] | undefined;
					if (addressContext) {
						let address = addresses[addressIndex];
						while (address && address.end <= match.index)
							address = addresses[++addressIndex];
						if (address && address.start <= match.index && end <= address.end)
							containing = address;
					}
					const next = replacement(text, containing);
					if (next !== text)
						spans.push({
							start: match.index,
							end,
							marker: next,
							known: false,
						});
				}
			};
			if (exactBoot) mask(exactBoot, () => "[BOOT_ID]", false, exempt?.boot, 1);
			const numericSpan = exempt?.numeric ?? exempt?.boot;
			mask(/(?<!\d)89\d{17,18}(?!\d)/g, () => "[ICCID]", false, numericSpan);
			mask(/(?<!\d)\d{15}(?!\d)/g, () => "[ID]", false, numericSpan);
			mask(
				/\b[0-9a-f]{2}([:-])[0-9a-f]{2}\1[0-9a-f]{2}\1[0-9a-f]{2}\1[0-9a-f]{2}\1[0-9a-f]{2}\b/gi,
				(match, address) => {
					if (address) return match;
					const separator = match.charAt(2);
					return `${match.slice(0, 8)}${separator}**${separator}**${separator}**`;
				},
				true,
			);
			mask(
				/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g,
				(match, address) => {
					if (address?.masked || address?.local) return match;
					const a = Number.parseInt(match, 10);
					const b = Number.parseInt(match.slice(match.indexOf(".") + 1), 10);
					if (
						match
							.split(".")
							.map(Number)
							.some((octet) => octet > 255) ||
						isLocalIPv4(a, b)
					)
						return match;
					return "[IP]";
				},
				true,
			);
			mask(
				/(?<![\d.])[+-]?\d{1,3}\.\d{4,}\s*,\s*[+-]?\d{1,3}\.\d{4,}(?![\d.])/g,
				(match) => {
					const latitude = Number.parseFloat(match);
					const longitude = Number.parseFloat(
						match.slice(match.indexOf(",") + 1),
					);
					return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
						? "[GPS]"
						: match;
				},
			);
			// Same value shapes as the logger, global here to count every occurrence.
			mask(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, () => "[REDACTED:token]");
			mask(
				/v[0-9]+\.(?:public|local)\.[A-Za-z0-9\-_]+/g,
				() => "[REDACTED:token]",
			);
			mask(
				/eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/g,
				() => "[REDACTED:token]",
			);
			for (const member of credentialSpans(value))
				spans.push({ ...member, known: false });
			spans.sort((a, b) => a.start - b.start);
			const merged: typeof spans = [];
			for (const span of spans) {
				const previous = merged.at(-1);
				if (previous && span.start < previous.end) {
					previous.end = Math.max(previous.end, span.end);
					if (span.known && !previous.known) {
						previous.marker = span.marker;
						previous.known = true;
					}
				} else merged.push({ ...span });
			}
			let position = 0;
			const parts = merged.map((span) => {
				const part = value.slice(position, span.start) + span.marker;
				position = span.end;
				return part;
			});
			return {
				text: parts.join("") + value.slice(position),
				redactions: merged.length,
			};
		},
	};
}
