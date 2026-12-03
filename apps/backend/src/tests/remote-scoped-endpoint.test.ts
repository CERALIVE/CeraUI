import { expect, spyOn, test } from "bun:test";
import { getConfig } from "../modules/config.ts";
import { setDnsResolverFactoryForTest } from "../modules/network/dns.ts";
import * as gateways from "../modules/network/gateways.ts";
import { getRemoteWebSocket, initRemote } from "../modules/remote/remote.ts";
import { setup } from "../modules/setup.ts";
import {
	dnsNotFound,
	installFakeResolvers,
	queriesFor,
	settleAll,
} from "./helpers/dns-resolver-fixture.ts";

test("legacy remote startup retries an unsupported scoped IPv6 host without opening a socket", async () => {
	const config = getConfig();
	const previousKey = config.remote_key;
	const previousHost = setup.remote_endpoint_host;
	const host = "fe80::1%eth0";
	config.remote_key = "synthetic-remote-key";
	setup.remote_endpoint_host = host;
	const hub = installFakeResolvers();
	const gateway = spyOn(gateways, "queueUpdateGw").mockImplementation(() => {});
	const timeouts = spyOn(globalThis, "setTimeout");
	const intervals = spyOn(globalThis, "setInterval");
	const previousSocket = getRemoteWebSocket();
	try {
		const starting = initRemote();
		settleAll(hub.queries, dnsNotFound(), []);

		expect(await starting).toBeUndefined();
		expect(queriesFor(hub, host).map((query) => query.method)).toEqual([
			"resolve4",
			"resolve6",
		]);
		expect(getRemoteWebSocket()).toBe(previousSocket);
		expect(timeouts.mock.calls.filter(([, ms]) => ms === 1_000)).toHaveLength(
			1,
		);
	} finally {
		for (const result of timeouts.mock.results) {
			if (result.type === "return") clearTimeout(result.value);
		}
		for (const result of intervals.mock.results) {
			if (result.type === "return") clearInterval(result.value);
		}
		intervals.mockRestore();
		timeouts.mockRestore();
		gateway.mockRestore();
		setDnsResolverFactoryForTest(null);
		config.remote_key = previousKey;
		setup.remote_endpoint_host = previousHost;
	}
});
