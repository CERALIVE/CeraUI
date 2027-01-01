/**
 * From apps/backend: bun scripts/measure-apn-catalog.ts --samples 30
 * Cold process and reader, not cold OS pages. Never downloads data. The
 * no-lookup arm models main's zero catalog work with the same imports.
 */
import assert from "node:assert/strict";
import { loadavg } from "node:os";
import { resolve } from "node:path";
import { sizes } from "./lib/apn-catalog-sample.ts";

const [option, count, ...rest] = Bun.argv.slice(2);
assert(
	option === "--samples" && count && /^[1-9]\d*$/.test(count) && !rest.length,
	"Usage: bun scripts/measure-apn-catalog.ts --samples N",
);
const n = Number(count);
assert(Number.isSafeInteger(n));
const pin = await Bun.file(
	new URL("../../../.bun-version", import.meta.url),
).text();
assert.equal(Bun.version, pin.trim(), "Use the repository's pinned Bun");
const worker = resolve(import.meta.dir, "lib/apn-catalog-sample.ts");
const arms = ["control", "json", "xml", "rpc"] as const;
type Arm = (typeof arms)[number];

async function run(arm: Arm) {
	const child = Bun.spawn([process.execPath, worker, arm], {
		cwd: resolve(import.meta.dir, ".."),
		env: { ...process.env, NODE_ENV: "test" },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [status, out, err] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	assert.equal(status, 0, `${arm} sample failed: ${err}\n${out}`);
	const values: unknown = JSON.parse(out);
	assert(values && typeof values === "object");
	const result = new Map<string, number>();
	for (const [key, value] of Object.entries(values)) {
		assert(
			typeof value === "number" && Number.isFinite(value),
			`${arm}.${key}`,
		);
		result.set(key, value);
	}
	return (key: string) => {
		const value = result.get(key);
		assert(value !== undefined, `Missing ${arm}.${key}`);
		return value;
	};
}

const metrics = new Map<string, number[]>();
function record(name: string, value: number) {
	const series = metrics.get(name) ?? [];
	series.push(value);
	metrics.set(name, series);
}

const startLoad = loadavg();
const bytes = await sizes();
console.log(`Bun ${Bun.version}, ${process.platform}/${process.arch}`);
console.log(
	`${n} interleaved rounds: ${arms.join(" -> ")}, fresh process per arm`,
);
console.log("raw/gzip-9 bytes (n=1)", JSON.stringify(bytes));
for (let i = 0; i < n; i++) {
	const control = await run("control");
	for (const arm of arms) {
		const value = arm === "control" ? control : await run(arm);
		if (arm === "rpc") {
			for (const key of ["cold", "warm", "gap", "mm"])
				record(`rpc.${key}`, value(key));
			continue;
		}
		for (const key of ["tick", "cold", "gap", "heap", "rss", "rssAfter"])
			record(`${arm}.${key}`, value(key));
		if (arm === "control") continue;
		record(`${arm}.hit`, value("hit"));
		record(`${arm}.miss`, value("miss"));
		// Subtract within each matched round, not after taking percentiles.
		for (const key of ["gap", "heap", "rss"])
			record(`${arm}.extra.${key}`, value(key) - control(key));
	}
}
console.log(
	"host load 1/5/15 min",
	startLoad.join(" "),
	"->",
	loadavg().join(" "),
);
console.log(
	"Time in ns, heap and RSS in bytes. Nearest ranks. No discarded samples.",
);
console.log("metric count p50 p95 max");
const summary = new Map<string, { p95: number; max: number }>();
for (const [key, series] of metrics) {
	assert.equal(series.length, n);
	const sorted = [...series].sort((a, b) => a - b);
	const median = sorted[Math.ceil(n * 0.5) - 1];
	const high = sorted[Math.ceil(n * 0.95) - 1];
	const max = sorted.at(-1);
	assert(high !== undefined && max !== undefined);
	summary.set(key, { p95: high, max });
	console.log(key, n, median, high, max);
}
console.log(
	"paired extra gap ns in collection order:",
	metrics.get("json.extra.gap")?.join(" "),
);

const targets = [
	["json.hit", "p95", "<", 1_000_000],
	["json.miss", "p95", "<", 1_000_000],
	["json.extra.heap", "max", "<=", 1024 * 1024],
	["json.cold", "p95", "<=", 50_000_000],
	["json.extra.gap", "p95", "<=", 10_000_000],
] as const;
let passed = n >= 30;
if (!passed) console.log("HOLD: fewer than 30 samples");
const raw = bytes.json[0];
assert(raw !== undefined);
const sizeOk = raw <= 128 * 1024;
console.log(sizeOk ? "PASS" : "HOLD", "json.raw", raw, "<=", 128 * 1024);
passed &&= sizeOk;
for (const [key, stat, comparison, target] of targets) {
	const actual = summary.get(key)?.[stat];
	assert(actual !== undefined);
	const ok = comparison === "<" ? actual < target : actual <= target;
	console.log(ok ? "PASS" : "HOLD", key, stat, actual, comparison, target);
	passed &&= ok;
}
console.log(passed ? "PASS" : "HOLD", "host-only APN Help engineering targets");
if (!passed) process.exitCode = 1;
