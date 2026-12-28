/**
 * Read-only USB device tree on the status feed.
 *
 * The object is an allowlist. Interface names are not on it: a name such as
 * `wlx` plus twelve hex digits is a MAC, and `net0` / `net1` are only local
 * placeholders. The payload carries the link id the server joined, or null.
 */
import { z } from 'zod';

export const USB_DEVICE_KINDS = ['modem', 'wifi', 'capture', 'hub', 'other'] as const;
export const usbDeviceKindSchema = z.enum(USB_DEVICE_KINDS);

export const USB_LINK_CLASSES = ['usb3', 'usb2', 'full', 'low', 'unknown'] as const;
export const usbLinkClassSchema = z.enum(USB_LINK_CLASSES);

export const USB_PORT_SCOPES = ['socket', 'hub-port', 'built-in', 'root', 'generic'] as const;
export const usbPortScopeSchema = z.enum(USB_PORT_SCOPES);

export const USB_SOCKET_PRESENCE = ['present', 'nothing-detected'] as const;
export const usbSocketPresenceSchema = z.enum(USB_SOCKET_PRESENCE);

export const USB_TREE_STATUSES = ['ok', 'unavailable'] as const;
export const usbTreeStatusSchema = z.enum(USB_TREE_STATUSES);

const HEX4 = /^[0-9a-f]{4}$/;
const LINK_ID = /^[A-Za-z0-9:._-]{1,80}$/;

export const usbDeviceWireNodeSchema = z
	.object({
		key: z.string().min(1).max(120),
		parentKey: z.string().min(1).max(120).nullable(),
		controller: z.string().min(1).max(40).nullable(),
		portPath: z.string().min(1).max(32).nullable(),
		socketKey: z.string().min(1).max(120),
		peerKey: z.string().min(1).max(120).optional(),
		speedClass: usbLinkClassSchema,
		rootSpeedClass: usbLinkClassSchema,
		side: z.enum(['usb2', 'usb3']).nullable(),
		path: z.string().min(1).max(256).nullable(),
		scope: usbPortScopeSchema,
		nameKey: z.string().min(1).max(120).nullable(),
		basicName: z.string().min(1).max(80),
		kind: usbDeviceKindSchema,
		product: z.string().min(1).max(80).nullable(),
		vendorId: z.string().regex(HEX4).nullable(),
		productId: z.string().regex(HEX4).nullable(),
		presence: usbSocketPresenceSchema,
		/** SuperSpeed supported according to a complete BOS; null when unknown. */
		superspeedCapable: z.boolean().nullable(),
		linkId: z.string().regex(LINK_ID).nullable(),
	})
	.strict()
	.refine((node) => node.scope !== 'root' || node.path === null)
	.refine(
		(node) =>
			node.presence === 'present' ||
			(node.scope === 'socket' && node.nameKey !== null && node.path === null),
	);
export type UsbDeviceWireNode = z.infer<typeof usbDeviceWireNodeSchema>;

export const usbDevicesWireSchema = z
	.object({
		status: usbTreeStatusSchema,
		board: z.string().min(1).max(80).nullable(),
		nodes: z.array(usbDeviceWireNodeSchema).max(512),
	})
	.strict()
	.refine((tree) => tree.board !== null || tree.nodes.every((node) => node.presence === 'present'));
export type UsbDevicesWire = z.infer<typeof usbDevicesWireSchema>;
