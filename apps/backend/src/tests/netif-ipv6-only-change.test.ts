import { afterEach, expect, spyOn, test } from "bun:test";
import * as runner from "../helpers/run.ts";
import * as network from "../modules/network/network-interfaces.ts";
import {
	startLinkTelemetry,
	stopLinkTelemetry,
} from "../modules/streaming/link-telemetry.ts";
import { PairedBond } from "../modules/streaming/paired-bond.ts";

let ipv6 = "";
const run = spyOn(runner, "run");

async function poll(address: string): Promise<void> {
	ipv6 = address;
	run.mockImplementation(async (command, args = []) => {
		if (command === "ifconfig")
			return [
				"eth7: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500",
				"        inet 192.0.2.7  netmask 255.255.255.0  broadcast 192.0.2.255",
				`        inet6 ${ipv6}  prefixlen 64  scopeid 0x0<global>`,
				"        RX packets 1  bytes 1 (1.0 B)",
				"        TX packets 1  bytes 1 (1.0 B)",
			].join("\n");
		return command === "ip" && args[0] === "-6"
			? `2: eth7    inet6 ${ipv6}/64 scope global dynamic`
			: "";
	});
	await network.updateNetif();
}

afterEach(() => {
	network.resetNetifSnapshotForTest();
});

test("a rotated IPv6 address does not disturb an IPv4 bond", async () => {
	await poll("2001:db8::1");
	let changes = 0;
	const stop = network.onNetworkInterfacesChange(() => {
		changes += 1;
	});
	try {
		await poll("2001:db8::2");
		expect(network.getNetworkInterfaces().eth7?.ipv6).toBe("2001:db8::2");
		expect(changes).toBe(0);
	} finally {
		stop();
	}
});

test("a paired stream still hears about it", async () => {
	await poll("2001:db8::1");
	let changes = 0;
	const stop = network.onIpv6AddressChange(() => {
		changes += 1;
	});
	try {
		await poll("2001:db8::2");
		expect(changes).toBe(1);
	} finally {
		stop();
	}
});

test("an IPv6 address is offered only while a relay or a live stream can use it", async () => {
	await poll("2001:db8::1");
	const offered = () => network.netIfBuildMsg().eth7?.ipv6Eligible;
	expect(offered()).toBeUndefined();
	network.setIpv6LinkUser("relay", true);
	expect(offered()).toBe(true);
	startLinkTelemetry("/nonexistent/stats", [], {
		receiverBond: new PairedBond(),
		watch: () => ({ stop: () => {} }) as never,
	});
	network.setIpv6LinkUser("relay", false);
	expect(offered()).toBe(true);
	stopLinkTelemetry();
	expect(offered()).toBeUndefined();
});
