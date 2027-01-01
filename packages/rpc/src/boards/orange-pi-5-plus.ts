import type { BoardProfile } from './index';

// Facing the sockets, components up. Each OHCI controller has one 12 Mb/s root.
export default {
	compatible: 'ceralive-orangepi5-plus',
	title: 'Orange Pi 5 Plus',
	ports: [
		{
			id: 'usb2-upper',
			place: 'socket',
			nameKey: 'network.devices.port.usb2Upper',
			paths: [
				{ controller: 'fc880000.usb', rootSide: 'usb2', port: '1' },
				{ controller: 'fc8c0000.usb', port: '1' },
			],
		},
		{
			id: 'usb2-lower',
			place: 'socket',
			nameKey: 'network.devices.port.usb2Lower',
			paths: [
				{ controller: 'fc800000.usb', rootSide: 'usb2', port: '1' },
				{ controller: 'fc840000.usb', port: '1' },
			],
		},
		{
			id: 'blue-upper',
			place: 'socket',
			nameKey: 'network.devices.port.blueUpper',
			paths: [
				{ controller: 'fc400000.usb', rootSide: 'usb2', port: '1.4' },
				{ controller: 'fc400000.usb', rootSide: 'usb3', port: '1.4' },
			],
		},
		{
			id: 'blue-lower',
			place: 'socket',
			nameKey: 'network.devices.port.blueLower',
			paths: [
				{ controller: 'fc400000.usb', rootSide: 'usb2', port: '1.3' },
				{ controller: 'fc400000.usb', rootSide: 'usb3', port: '1.3' },
			],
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
			paths: [
				{ controller: 'fc400000.usb', rootSide: 'usb2', port: '1' },
				{ controller: 'fc400000.usb', rootSide: 'usb3', port: '1' },
			],
		},
		{
			id: 'internal-wireless',
			place: 'built-in',
			paths: [{ controller: 'fc400000.usb', rootSide: 'usb2', port: '1.1' }],
		},
	],
} satisfies BoardProfile;
