import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ATTEMPT_SCOPED_START_FEATURE,
	rpcRequestSchema,
} from "@ceralive/cerastream";
import {
	clearCapabilitiesCache,
	MINIMAL_SAFE_CAPABILITIES,
} from "../modules/streaming/capabilities.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { StreamStartFailure } from "../modules/streaming/start-failure-taxonomy.ts";

const prepared = "bb40676b-2524-4f42-b43c-1c80c68513bd";
const otherAttempt = "d03dbe58-2c8b-4b87-95c1-e393416131f6";
const config = {
	max_br: 8_000,
	srt_latency: 2_000,
	balancer: "adaptive" as const,
};
const options = {
	pipeline: "hdmi",
	host: "127.0.0.1",
	port: 9000,
	streamid: "fixture",
};

afterEach(clearCapabilitiesCache);

test.each([
	{ failure: "absent at dial", warnings: 2 },
	{ failure: "EOF during hello", warnings: 2 },
	{ failure: "EOF during scoped Start", warnings: 2 },
	{ failure: "wrong scoped Start echo", warnings: 1 },
] as const)(
	"$failure leaves $warnings schema skew warning(s) after recovery",
	async ({ failure, warnings }) => {
		clearCapabilitiesCache();
		const work = await mkdtemp(join(tmpdir(), "cs"));
		const unix = join(work, "s");
		const missing = join(work, "missing");
		const warned: unknown[] = [];
		const methods: string[] = [];
		let launch = false;
		const server = Bun.listen<{ pending: string }>({
			unix,
			socket: {
				open(peer) {
					peer.data = { pending: "" };
				},
				data(peer, chunk) {
					const lines = (peer.data.pending + chunk.toString()).split("\n");
					peer.data.pending = lines.pop() ?? "";
					for (const line of lines) {
						const { id, method } = rpcRequestSchema.parse(JSON.parse(line));
						methods.push(method);
						const reply = (result: unknown) =>
							peer.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
						switch (method) {
							case "hello":
								if (launch && failure === "EOF during hello") peer.end();
								else
									reply({
										protocol: "cerastream-ipc/1",
										schema_version: "0.30.0",
										engine_version: "fixture",
									});
								break;
							case "get-capabilities":
								reply({
									...MINIMAL_SAFE_CAPABILITIES,
									features: [ATTEMPT_SCOPED_START_FEATURE],
								});
								break;
							case "subscribe-events":
								reply({ subscribed: ["status"] });
								break;
							case "prepare-start":
								reply({ attempt_id: prepared, expires_in_ms: 10_000 });
								break;
							case "start":
								if (failure === "EOF during scoped Start") peer.end();
								else
									reply({
										attempt_id: otherAttempt,
										state: "streaming",
										session_id: "fixture",
									});
								break;
							case "cancel-start":
								reply({ attempt_id: prepared });
								break;
						}
					}
				},
			},
		});
		const logger = {
			debug: () => {},
			info: () => {},
			warn: (message: string, meta?: unknown) => {
				if (message.includes("schema_version")) warned.push(meta);
			},
			error: () => {},
		};
		const backend = new CerastreamBackend({
			logger,
			connectOptions: { socketPath: unix },
		});
		const starter =
			failure === "absent at dial"
				? new CerastreamBackend({
						logger,
						connectOptions: { socketPath: missing },
					})
				: backend;
		try {
			await backend.probeEngine(true);
			expect(warned).toHaveLength(1);
			methods.length = 0;
			launch = true;
			await expect(starter.start(config, options)).rejects.toBeInstanceOf(
				StreamStartFailure,
			);
			if (failure === "absent at dial") expect(methods).toEqual([]);
			else if (failure === "EOF during hello")
				expect(methods).toEqual(["hello"]);
			else expect(methods).toContain("start");
			launch = false;
			await backend.probeEngine(true);
			expect(warned).toHaveLength(warnings);
		} finally {
			server.stop(true);
			await rm(work, { recursive: true, force: true });
		}
	},
);
