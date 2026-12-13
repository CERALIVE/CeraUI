/*
 * #731: the saved login is the one router request that carries the operator's
 * credential, so it goes out through a name bound to the netdev the fence
 * witnessed at issue, never through the interface name a replacement can take
 * between the last check and curl's bind. The real takeover against the real
 * kernel and curl is `saved-login-bind-kernel.test.ts`.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";

import * as runner from "../helpers/run.ts";

import {
	type CredentialVerifyDeps,
	defaultRouterLoginPort,
	verifyModemCredential,
} from "../modules/modems/modem-credential-verify.ts";
import { resetModemLockSessionsForTest } from "../modules/modems/modem-lock-state.ts";
import {
	resetPhysicalIdentityRegistry,
	resolvePhysicalDevice,
} from "../modules/modems/physical-identity.ts";
import {
	type NetdevWitness,
	netdevBindName,
} from "../modules/network/netdev-lifetime.ts";
import { defaultRouterAdminProbeDeps } from "../modules/network/router-cellular-admin.ts";

const IFNAME = "enx0c5b8f279a64";
const ISSUED: NetdevWitness = { ifindex: 7, node: "0:4242", present: true };
const SESSION =
	"<response><SesInfo>SessionID=fixture</SesInfo><TokInfo>fixture-token</TokInfo></response>";
const STATE =
	"<response><State>-1</State><password_type>4</password_type></response>";

afterEach(() => {
	resetModemLockSessionsForTest();
	resetPhysicalIdentityRegistry();
});

function savedLogin(
	bindNetdev: CredentialVerifyDeps["bindNetdev"],
	lifetime = { current: true },
) {
	const posts: string[] = [];
	const deps: CredentialVerifyDeps = {
		isRealDevice: async () => true,
		resolveTarget: () => ({
			ifname: IFNAME,
			adminUrl: "http://192.168.8.1",
			dialect: "hilink",
			device: resolvePhysicalDevice({
				ifname: IFNAME,
				idPath: "platform-xhci-hcd.0.auto-usb-0:1.3.1",
				vid: "12d1",
				pid: "14dc",
			}),
		}),
		readCredential: () => ({ username: "admin", password: "fixture-only-731" }),
		loginPort: { ...defaultRouterLoginPort, detectOpen: async () => "locked" },
		transport: {
			fetchViaInterface: async (_ifname, urls) =>
				urls.map((url) => (url.endsWith("SesTokInfo") ? SESSION : STATE)),
			postViaInterface: async (binding) => {
				posts.push(binding);
				return "<error><code>108006</code></error>";
			},
		},
		now: () => 1_700_000_000_000,
		lifetimeFence: () =>
			Object.assign(() => lifetime.current, { issued: ISSUED }),
		bindNetdev,
	};
	return { posts, outcome: verifyModemCredential("1000", deps) };
}

describe("the saved login's netdev binding (#731)", () => {
	it("sends the login only through the name bound to the issuing netdev", async () => {
		const binds: Array<[string, NetdevWitness]> = [];
		const { posts, outcome } = savedLogin(async (ifname, issued) => {
			binds.push([ifname, issued]);
			return `cera-${issued.ifindex}`;
		});

		expect(await outcome).toMatchObject({
			success: false,
			error: "auth_failed",
		});
		expect(binds).toEqual([[IFNAME, ISSUED]]);
		expect(posts).toEqual(["cera-7"]);
	});

	it("sends nothing and answers unreachable when the binding cannot be proven", async () => {
		const { posts, outcome } = savedLogin(async () => {
			throw new Error("cera-7 is not on ifindex 7");
		});

		expect(await outcome).toMatchObject({
			success: false,
			error: "unreachable",
			verification: "admin_unreachable",
		});
		expect(posts).toEqual([]);
	});

	it("sends nothing when the netdev is lost while its binding is proven", async () => {
		const lifetime = { current: true };
		const { posts, outcome } = savedLogin(async (_ifname, issued) => {
			lifetime.current = false;
			return `cera-${issued.ifindex}`;
		}, lifetime);

		expect(await outcome).toMatchObject({
			success: false,
			error: "no_credential",
		});
		expect(posts).toEqual([]);
	});

	it("adds the bind name to the witnessed ifindex, never to whatever holds the interface name", async () => {
		const calls: string[][] = [];
		const ip = spyOn(runner, "run").mockImplementation(async (_bin, args) => {
			calls.push(args);
			return args[0] === "-j" ? JSON.stringify([{ ifindex: 7 }]) : "";
		});
		try {
			expect(await netdevBindName(IFNAME, ISSUED)).toBe("cera-7");
		} finally {
			ip.mockRestore();
		}

		expect(calls[0]).toEqual([
			"link",
			"property",
			"add",
			"dev",
			"if7",
			"altname",
			"cera-7",
		]);
	});

	it("gives both ip steps one shared 1 s budget on the monotonic clock", async () => {
		let now = 0;
		let wall = 50_000;
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		// The wall clock steps back 5 s during each step; the budget must not grow.
		const wallClock = spyOn(Date, "now").mockImplementation(() => wall);
		const timeouts: Array<number | undefined> = [];
		const ip = spyOn(runner, "run").mockImplementation(
			async (_bin, args, opts) => {
				timeouts.push(opts?.timeout);
				now += args[0] === "-j" ? 299 : 700;
				wall -= 5_000;
				return args[0] === "-j" ? JSON.stringify([{ ifindex: 7 }]) : "";
			},
		);
		try {
			expect(await netdevBindName(IFNAME, ISSUED)).toBe("cera-7");
			expect(timeouts).toEqual([1_000, 300]);

			now = 0;
			timeouts.length = 0;
			ip.mockImplementation(async (_bin, _args, opts) => {
				timeouts.push(opts?.timeout);
				now += 1_000;
				return "";
			});
			await expect(netdevBindName(IFNAME, ISSUED)).rejects.toThrow();
			expect(timeouts).toEqual([1_000]);
		} finally {
			ip.mockRestore();
			wallClock.mockRestore();
			clock.mockRestore();
		}
	});

	it.each([1_000, 1_000.25])(
		"does not send the login when valid link proof arrives at %f ms",
		async (proofReceivedAt) => {
			let now = 0;
			const clock = spyOn(performance, "now").mockImplementation(() => now);
			const ip = spyOn(runner, "run").mockImplementation(async (_bin, args) => {
				if (args[0] === "-j") {
					now = proofReceivedAt;
					return JSON.stringify([{ ifindex: 7 }]);
				}
				now = 999.75;
				return "";
			});
			try {
				const { posts, outcome } = savedLogin(netdevBindName);

				expect(await outcome).toMatchObject({
					success: false,
					error: "unreachable",
					verification: "admin_unreachable",
				});
				expect(posts).toEqual([]);
			} finally {
				ip.mockRestore();
				clock.mockRestore();
			}
		},
	);

	it("binds the router POST to an interface only, never to a host of that name", async () => {
		const spawn = spyOn(Bun, "spawn").mockReturnValue({
			stdout: new Response("<response>OK</response>").body,
			exited: Promise.resolve(0),
			exitCode: 0,
		} as never);
		try {
			await defaultRouterAdminProbeDeps.postViaInterface(
				"cera-7",
				"http://192.168.8.1/api/user/login",
				"fixture body",
			);

			const [argv] = spawn.mock.calls[0] as [string[], unknown];
			expect(argv[argv.indexOf("--interface") + 1]).toBe("if!cera-7");
		} finally {
			spawn.mockRestore();
		}
	});
});
