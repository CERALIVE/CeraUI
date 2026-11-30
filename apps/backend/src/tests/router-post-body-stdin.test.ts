/*
 * Every router POST hands its body to curl on stdin, so a saved login never sits
 * on curl's command line, where any local user can read /proc/<pid>/cmdline for
 * as long as the request runs. The wire bytes must stay exactly those of the
 * `--data-raw` argument the body used to travel in.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

import {
	type CredentialVerifyDeps,
	defaultRouterLoginPort,
	hilinkLoginDocument,
	verifyModemCredential,
} from "../modules/modems/modem-credential-verify.ts";
import { resetModemLockSessionsForTest } from "../modules/modems/modem-lock-state.ts";
import {
	resetPhysicalIdentityRegistry,
	resolvePhysicalDevice,
} from "../modules/modems/physical-identity.ts";
import { defaultRouterAdminProbeDeps } from "../modules/network/router-cellular-admin.ts";

const USERNAME = "operator-731";
const PASSWORD = `p@ss"w'rd&<ñ>-731`;
const TOKEN = "fixture-token";
const SESSION = `<response><SesInfo>SessionID=fixture</SesInfo><TokInfo>${TOKEN}</TokInfo></response>`;
const LOGIN_URL = "http://192.168.8.1/api/user/login";
const FORM = "Content-Type: application/x-www-form-urlencoded; charset=UTF-8";

afterEach(() => {
	resetModemLockSessionsForTest();
	resetPhysicalIdentityRegistry();
});

function savedLoginDeps(type: 3 | 4): CredentialVerifyDeps {
	return {
		isRealDevice: async () => true,
		resolveTarget: () => ({
			ifname: "enx0c5b8f279a64",
			adminUrl: "http://192.168.8.1",
			dialect: "hilink",
			device: resolvePhysicalDevice({
				ifname: "enx0c5b8f279a64",
				idPath: "platform-xhci-hcd.0.auto-usb-0:1.3.1",
				vid: "12d1",
				pid: "14dc",
			}),
		}),
		readCredential: () => ({ username: USERNAME, password: PASSWORD }),
		loginPort: { ...defaultRouterLoginPort, detectOpen: async () => "locked" },
		transport: {
			fetchViaInterface: async (_ifname, urls) =>
				urls.map((url) =>
					url.endsWith("SesTokInfo")
						? SESSION
						: `<response><State>-1</State><password_type>${type}</password_type></response>`,
				),
			postViaInterface: defaultRouterAdminProbeDeps.postViaInterface,
		},
		now: () => 1_700_000_000_000,
		lifetimeFence: () =>
			Object.assign(() => true, { issued: { ifindex: 7, node: "0:1" } }),
		bindNetdev: async (_ifname, issued) => `cera-${issued.ifindex}`,
	};
}

describe("the saved login's curl command line", () => {
	it.each([3, 4] as const)(
		"carries no type %i credential; stdin carries the login",
		async (type) => {
			const spawned: Array<{ argv: string[]; stdin: unknown }> = [];
			const spawn = spyOn(Bun, "spawn").mockImplementation(((
				argv: string[],
				options: { stdin?: unknown },
			) => {
				spawned.push({ argv, stdin: options.stdin });
				return {
					stdout: new Response("<error><code>108006</code></error>").body,
					exited: Promise.resolve(0),
					exitCode: 0,
				};
			}) as never);
			try {
				expect(
					await verifyModemCredential("1000", savedLoginDeps(type)),
				).toMatchObject({ success: false, error: "auth_failed" });
			} finally {
				spawn.mockRestore();
			}

			const document = hilinkLoginDocument(type, USERNAME, PASSWORD, TOKEN);
			const derived = /<Password>(.*)<\/Password>/.exec(document)?.[1];
			expect(spawned).toHaveLength(1);
			const [{ argv, stdin }] = spawned as [{ argv: string[]; stdin: unknown }];
			for (const secret of [document, USERNAME, PASSWORD, derived ?? "absent"])
				expect(argv.join("\n")).not.toContain(secret);
			expect(argv.slice(-3)).toEqual(["--data-binary", "@-", LOGIN_URL]);
			expect(new TextDecoder().decode(stdin as Uint8Array)).toBe(document);
		},
	);
});

describe("router POST bytes on the wire", () => {
	it("match the request main built from --data-raw, with the body only on stdin", async () => {
		const captured: Array<{ bytes: Buffer; cmdline: string }> = [];
		let chunks: Buffer[] = [];
		const server = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(socket, chunk) {
					chunks.push(Buffer.from(chunk));
					const bytes = Buffer.concat(chunks);
					const end = bytes.indexOf("\r\n\r\n");
					if (end < 0) return;
					const head = bytes.subarray(0, end).toString("latin1");
					const length = Number(/content-length: (\d+)/i.exec(head)?.[1]);
					if (bytes.length < end + 4 + length) return;
					captured.push({ bytes, cmdline: liveCurlCmdline(server.port) });
					chunks = [];
					socket.end(
						"HTTP/1.1 200 OK\r\nContent-Length: 23\r\nConnection: close\r\n\r\n<response>OK</response>",
					);
				},
			},
		});
		const url = `http://127.0.0.1:${server.port}/api/user/login`;
		const cookie = [
			"Cookie: SessionID=fixture",
			`__RequestVerificationToken: ${TOKEN}`,
		];
		const requests: Array<[string, string[]]> = [
			[hilinkLoginDocument(4, USERNAME, PASSWORD, TOKEN), cookie],
			[hilinkLoginDocument(3, USERNAME, PASSWORD, TOKEN), cookie],
			[
				JSON.stringify({ cmdid: "getoverview", sessionId: "s-1" }),
				["Authorization: s-1", "Content-Type: application/json;charset=UTF-8"],
			],
			[
				"<request>\r\n<DhcpIPAddress>192.168.9.1</DhcpIPAddress>\n</request>\n",
				cookie,
			],
		];
		try {
			for (const [body, headers] of requests) {
				expect(
					await defaultRouterAdminProbeDeps.postViaInterface(
						"lo",
						url,
						body,
						headers,
					),
				).toBe("<response>OK</response>");
				const viaStdin = captured.pop();
				// main's argv for the same request is the reference for the bytes.
				const main = Bun.spawn(
					[
						"curl",
						"--silent",
						"--interface",
						"lo",
						"--max-time",
						"8",
						"--header",
						FORM,
						...headers.flatMap((header) => ["--header", header]),
						"--data-raw",
						body,
						url,
					],
					{ stdout: "ignore", stderr: "ignore" },
				);
				expect(await main.exited).toBe(0);
				const viaArgv = captured.pop();
				expect(viaStdin?.bytes.equals(viaArgv?.bytes ?? Buffer.alloc(0))).toBe(
					true,
				);
				expect(viaArgv?.cmdline).toContain(body);
				expect(viaStdin?.cmdline).toContain("--data-binary\0@-\0");
				expect(viaStdin?.cmdline).not.toContain(body);
			}
		} finally {
			server.stop(true);
		}
	});
});

function liveCurlCmdline(port: number): string {
	for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
		try {
			const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
			if (cmdline.startsWith("curl\0") && cmdline.includes(`:${port}/`))
				return cmdline;
		} catch {
			// The process ended between listing and reading.
		}
	}
	return "";
}
