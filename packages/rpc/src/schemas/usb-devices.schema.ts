/**
 * Read-only USB device tree on the status feed.
 *
 * The object is an allowlist. Interface names are not on it: a name such as
 * `wlx` plus twelve hex digits is a MAC, and `net0` / `net1` are only local
 * placeholders. Bond identities do not belong in the USB tree.
 */
import { z } from 'zod';

/** Keep literal local names, including identifier-like text, but not control characters. */
export function cleanUsbName(raw: string): string {
	return raw.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
}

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

const usbChange = z
	.object({
		socketKey: usbDeviceWireNodeSchema.shape.socketKey,
		basicName: usbDeviceWireNodeSchema.shape.basicName,
		nameKey: usbDeviceWireNodeSchema.shape.nameKey,
		side: usbDeviceWireNodeSchema.shape.side,
		kind: usbDeviceKindSchema,
		at: z.int().nonnegative().max(8640000000000000),
		count: z.int().positive(),
	})
	.strict();

export const USB_HISTORY_LIMIT = 100;
export const usbEventsWireSchema = z
	.object({
		live: z.boolean(),
		rows: z
			.array(
				z.discriminatedUnion('reason', [
					usbChange.extend({ reason: z.enum(['add', 'remove']) }),
					usbChange.extend({
						reason: z.literal('speed'),
						fromMbps: z.number().positive().max(40000),
						toMbps: z.number().positive().max(40000),
					}),
				]),
			)
			.max(USB_HISTORY_LIMIT),
	})
	.strict();
export type UsbEventsWire = z.infer<typeof usbEventsWireSchema>;
