/**
 * The reference mock with a mutation journal in front of it.
 *
 * The mock never blocks a modem, so the four recovery RPCs are answered here by
 * `MutationBlockDevice`, which keeps the backend's own transitions. Everything
 * else is the live mock backend. Two modems get known ports: the first
 * directly managed one is `MODEM`, the first router dongle is `DONGLE`.
 */
import type { Page, WebSocketRoute } from '@playwright/test';

import { MutationBlockDevice } from '../../../src/tests/helpers/mutation-block-device';
import { isBackendSocket } from './backend-socket.js';

export const MODEM = 'e2e-port-modem';
export const DONGLE = 'e2e-port-dongle';

type Frame = Record<string, unknown>;
type Roster = Record<string, Frame>;

export interface MutationBlockWire {
	readonly device: MutationBlockDevice;
	/** Replay the current readings without the full device descriptors. */
	radioUpdate(): void;
	/** The modem at this port leaves the roster, now and in every later frame. */
	unplug(port: string): void;
	/** Fields the dongle's row reports beyond the mock's. */
	readonly dongle: Frame;
	/** The next recovery request waits until `release` is called. */
	hold(): () => void;
	/** Drop the socket; the page reconnects by itself. */
	drop(): Promise<void>;
}

function patchModems(frame: Frame, withPorts: (rows: Roster) => Roster): Frame {
	let next = frame;
	for (const key of ['status', 'result'] as const) {
		const inner = next[key] as Frame | undefined;
		if (inner && typeof inner === 'object' && inner.modems)
			next = { ...next, [key]: { ...inner, modems: withPorts(inner.modems as Roster) } };
	}
	if (next.modems) next = { ...next, modems: withPorts(next.modems as Roster) };
	return next;
}

/** Before any navigation. Pages that share a `device` are two browsers on one box. */
export async function attachMutationBlocks(
	page: Page,
	device = new MutationBlockDevice(),
	respond?: (path: string, frame: Frame) => unknown,
): Promise<MutationBlockWire> {
	let route: WebSocketRoute | null = null;
	const unplugged = new Set<string>();
	const dongle: Frame = {};
	let gate: Promise<void> | undefined;
	let roster: Roster | undefined;
	const classes = new Map<string, string>();

	// Every update lists all IDs, but only full descriptors identify the device class.
	function withPorts(rows: Roster): Roster {
		roster = rows;
		for (const id of classes.keys()) if (!Object.hasOwn(rows, id)) classes.delete(id);
		const assigned = new Set<string>();
		const visible: Roster = {};
		for (const [id, entry] of Object.entries(rows)) {
			const full = 'ifname' in entry;
			if (full) classes.set(id, entry.device_class === 'router-ethernet' ? DONGLE : MODEM);
			const port = classes.get(id);
			if (!port || assigned.has(port)) {
				visible[id] = entry;
				continue;
			}
			assigned.add(port);
			if (unplugged.has(port)) continue;
			visible[id] = full ? { ...entry, ...(port === DONGLE ? dongle : {}), stable_key: port } : entry;
		}
		return visible;
	}

	const answer = (path: string, input: Frame): unknown => {
		switch (path) {
			case 'modems.listMutationBlocks':
				return device.list();
			case 'modems.acknowledgeMutation':
				return device.acknowledge(input as Parameters<typeof device.acknowledge>[0]);
			case 'modems.decommissionMutation':
				return device.decommission(String(input.stableKey));
			case 'modems.rebaselineMutation':
				return device.rebaseline(String(input.stableKey));
			default:
				return undefined;
		}
	};

	await page.routeWebSocket(isBackendSocket, (ws) => {
		if (new URL(ws.url()).pathname !== '/ws') {
			ws.connectToServer();
			return;
		}
		route = ws;
		classes.clear();
		roster = undefined;
		const server = ws.connectToServer();
		ws.onMessage(async (message) => {
			let frame: Frame | undefined;
			try {
				frame = JSON.parse(message.toString()) as Frame;
			} catch {
				server.send(message);
				return;
			}
			const path = Array.isArray(frame.path) ? frame.path.join('.') : '';
			const reply =
				respond?.(path, frame) ?? answer(path, (frame.input ?? {}) as Frame);
			if (reply === undefined) {
				server.send(message);
				return;
			}
			if (path !== 'modems.listMutationBlocks') await gate;
			ws.send(JSON.stringify({ id: frame.id, result: reply }));
		});
		server.onMessage((message) => {
			try {
				const frame = JSON.parse(message.toString()) as Frame;
				ws.send(JSON.stringify(patchModems(frame, withPorts)));
			} catch {
				ws.send(message);
			}
		});
	});

	return {
		device,
		radioUpdate: () => {
			if (!roster || !route) throw new Error('No modem roster to refresh');
			const readings = Object.fromEntries(
				Object.entries(roster).map(([id, { status, radio_health }]) => [id, { status, radio_health }]),
			);
			route.send(JSON.stringify({ status: { modems: withPorts(readings) } }));
		},
		unplug: (port) => {
			unplugged.add(port);
			route?.send(JSON.stringify({ modems: withPorts(roster ?? {}) }));
		},
		dongle,
		hold: () => {
			let open = () => {};
			gate = new Promise((resolve) => {
				open = resolve;
			});
			return () => {
				gate = undefined;
				open();
			};
		},
		drop: async () => {
			await route?.close({ code: 1012, reason: 'e2e link drop' });
		},
	};
}
