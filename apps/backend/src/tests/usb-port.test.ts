import { afterAll, beforeAll, expect, test } from "bun:test";
import { usbPort } from "../modules/streaming/camera-identity.ts";
import { usbSockets } from "./helpers/usb-sockets.ts";

// Places as the kernel named them on an Orange Pi 5 Plus, a ROCK 5B+ and a PC.
const PLACES = [
	["platform/fc880000.usb/usb5/5-1", "fc880000.usb-1"],
	["platform/fcd00000.usb/xhci-hcd.9.auto/usb8/8-1", "fcd00000.usb-1"],
	["platform/fc400000.usb/xhci-hcd.0.auto/usb1/1-1/1-1.3", "fc400000.usb-1.3"],
	["pci0000:00/0000:00:14.0/usb2/2-4", "0000:00:14.0-4"],
] as const;
let usb: ReturnType<typeof usbSockets>;

beforeAll(() => {
	usb = usbSockets();
	usb.plug(PLACES.map(([place]) => place));
});
afterAll(() => usb.close());

const named = (place: string) => `usb:${place.split("/").at(-1)}`;

test.each(PLACES)("%s is the port %s", (place, port) => {
	expect(usbPort(named(place))).toBe(port);
});

test("a port has the same name under other bus and controller numbers", () => {
	usb.plug(["platform/fcd00000.usb/xhci-hcd.10.auto/usb3/3-1"]);
	expect(usbPort("usb:3-1")).toBe("fcd00000.usb-1");
});

test.each([
	undefined,
	"usb:6-1",
	"usb:",
	"port:platform:fdee0000.hdmi_receiver",
])("%s is no port with a device", (groupId) => {
	expect(usbPort(groupId)).toBeUndefined();
});
