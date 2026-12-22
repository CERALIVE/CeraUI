import { statusResponseSchema } from '@ceraui/rpc/schemas';
import en from '../../../../../packages/i18n/messages/en.json' with { type: 'json' };
import type { WorkerBackend } from '../fixtures/backend.js';
import { type BackendRpc, expect, type Page } from '../fixtures/index.js';
import { isBackendSocket } from './backend-socket.js';
import { ensureAuthenticated, navigateTo } from './index.js';

export async function status(rpc: BackendRpc) {
	return statusResponseSchema.parse(await rpc.call(['status', 'getStatus']));
}

export async function holdAutomatic(
	worker: WorkerBackend,
	rpc: BackendRpc,
	mode: 'wait' | 'lose-prepare' = 'wait',
) {
	expect(await rpc.call(['system', 'setAutostart'], { autostart: true })).toEqual({
		success: true,
		applied: { autostart: true },
	});
	expect(await worker.boundary(mode)).toMatchObject({
		automatic: true,
		recovery: true,
		settled: false,
		generation: 0,
		effects: [],
		events: [],
	});
	expect(await status(rpc)).toMatchObject({
		is_streaming: false,
		stream_lifecycle: 'idle',
		automatic_start_pending: true,
	});
}

// Observe both directions on the app's authenticated socket. Only the legacy
// negative control removes a field; never synthesize a reply or a status.
export async function openLive(page: Page, legacy = false) {
	const calls: string[] = [];
	const replies: unknown[] = [];
	const pending: boolean[] = [];
	let omissions = 0;
	await page.routeWebSocket(
		(url) => isBackendSocket(url) && url.pathname === '/ws',
		(socket) => {
			const server = socket.connectToServer();
			const methods = new Map<string, string>();
			socket.onMessage((raw) => {
				const { path, id } = JSON.parse(raw.toString());
				if (Array.isArray(path)) {
					const method = path.join('.');
					methods.set(id, method);
					if (method === 'streaming.start' || method === 'streaming.stop') calls.push(method);
				}
				server.send(raw);
			});
			server.onMessage((raw) => {
				const frame = JSON.parse(raw.toString());
				const method = methods.get(frame.id);
				methods.delete(frame.id);
				if (method === 'streaming.start' || method === 'streaming.stop') {
					replies.push(frame.result);
				}
				const state = method === 'status.getStatus' ? frame.result : frame.status;
				if (state && Object.hasOwn(state, 'automatic_start_pending')) {
					if (legacy) {
						omissions++;
						Reflect.deleteProperty(state, 'automatic_start_pending');
						socket.send(JSON.stringify(frame));
						return;
					}
					pending.push(state.automatic_start_pending);
				}
				socket.send(raw);
			});
		},
	);
	await page.goto('/');
	await ensureAuthenticated(page);
	await navigateTo(page, 'live');
	await expect(page.getByTestId('live-bar')).toBeVisible();
	return {
		calls,
		replies,
		pending,
		omissions: () => omissions,
		start: page.getByRole('button', { name: en['live.startStream'], exact: true }),
		stop: page.getByRole('button', { name: en['live.stopStream'], exact: true }),
	};
}
