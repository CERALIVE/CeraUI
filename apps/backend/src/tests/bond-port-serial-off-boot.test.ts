import { expect, test } from "bun:test";
import { getNetworkInterfaces } from "../modules/network/network-interfaces.ts";
import {
	firstOnly,
	sortedSenders,
	toggle,
	useObserver,
} from "./helpers/bond-port-boot-window-fixture.ts";
import {
	a,
	addUplinks,
	at,
	first,
	installBondPortFixture,
	onRealDevice,
	reload,
	scan,
	second,
	start,
} from "./helpers/bond-port-record-fixture.ts";
import { clearBondNetworkFixture } from "./helpers/bond-toggle-fixture.ts";

installBondPortFixture();

async function boot(vendor: string, serial: string) {
	if (a === undefined) throw new Error("Missing USB port fixture");
	await reload();
	clearBondNetworkFixture();
	await scan(at({ ...a, idVendor: vendor }, serial));
	addUplinks(first);
	delete getNetworkInterfaces()[second];
}

test.each(["auto", "forced"] as const)(
	"a serial-keyed OFF in %s emulation survives an unreadable real boot at another vendor's port",
	async (mode) => {
		const forced = process.env.CERALIVE_DEVICE_TYPE;
		delete process.env.CERALIVE_DEVICE_TYPE;
		try {
			await onRealDevice(async () => {
				await start({});
				await boot("413c", "");
				await toggle("first", false);
				expect(sortedSenders()).toEqual(["eth0"]);

				const settleEmulated = mode === "auto" ? useObserver() : undefined;
				if (mode === "forced") process.env.CERALIVE_DEVICE_TYPE = "emulated";
				await boot("12d1", "F6-HUAWEI-UNIQUE");
				await settleEmulated?.("emulated");
				expect(sortedSenders()).toEqual(firstOnly);
				await toggle("first", false);
				expect(sortedSenders()).toEqual(["eth0"]);

				delete process.env.CERALIVE_DEVICE_TYPE;
				const settleReal = useObserver();
				await boot("12d1", "");
				const pending = sortedSenders();
				await settleReal("real");
				expect({ pending, settled: sortedSenders() }).toEqual({
					pending: ["eth0"],
					settled: ["eth0"],
				});
				await boot("413c", "");
				expect(sortedSenders()).toEqual(["eth0"]);
				await boot("1e0e", "");
				expect(sortedSenders()).toEqual(firstOnly);
			});
		} finally {
			if (forced === undefined) delete process.env.CERALIVE_DEVICE_TYPE;
			else process.env.CERALIVE_DEVICE_TYPE = forced;
		}
	},
);
