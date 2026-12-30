import type { BoardProfile } from './index';

// Facing the sockets, components up. The upper blue socket's low/full-speed
// OHCI companion and the internal modem slot have not been verified.
export default {
	compatible: 'ceralive-rock-5b-plus',
	title: 'ROCK 5B+',
	ports: [
		{
			id: 'blue-upper',
			place: 'socket',
			nameKey: 'network.devices.port.blueUpper',
			partial: true,
			paths: [
				{ controller: 'fc880000.usb', rootSide: 'usb2', port: '1' },
				{ controller: 'fcd00000.usb', rootSide: 'usb3', port: '1' },
			],
		},
		{
			id: 'blue-lower',
			place: 'socket',
			nameKey: 'network.devices.port.blueLower',
			paths: [
				{ controller: 'fc400000.usb', rootSide: 'usb2', port: '1' },
				{ controller: 'fc400000.usb', rootSide: 'usb3', port: '1' },
			],
		},
		{
			id: 'other-lower',
			place: 'socket',
			nameKey: 'network.devices.port.otherLower',
			paths: [{ controller: 'fc800000.usb', rootSide: 'usb2', port: '1.1' }],
		},
		{
			id: 'other-upper',
			place: 'socket',
			nameKey: 'network.devices.port.otherUpper',
			paths: [{ controller: 'fc800000.usb', rootSide: 'usb2', port: '1.2' }],
		},
		{
			id: 'usb-c-data',
			place: 'socket',
			nameKey: 'network.devices.port.usbCData',
			paths: [
				{ controller: 'fc000000.usb', rootSide: 'usb2', port: '1' },
				{ controller: 'fc000000.usb', rootSide: 'usb3', port: '1' },
			],
		},
		{
			id: 'internal-hub',
			place: 'built-in',
			paths: [{ controller: 'fc800000.usb', rootSide: 'usb2', port: '1' }],
		},
		{
			id: 'bluetooth',
			place: 'built-in',
			paths: [{ controller: 'fc800000.usb', rootSide: 'usb2', port: '1.3' }],
		},
	],
} satisfies BoardProfile;
