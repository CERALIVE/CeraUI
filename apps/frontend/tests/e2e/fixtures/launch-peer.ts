import { listen } from 'bun';
import {
	ATTEMPT_SCOPED_START_FEATURE,
	listDevicesParamsSchema,
	listDevicesResultSchema,
	PROTOCOL_VERSION,
	rpcRequestSchema,
	SCHEMA_VERSION,
	startParamsSchema,
} from '../../../../../packages/cerastream/src/index.js';
import {
	getMockEngineDevices,
	startMockStreaming,
} from '../../../../backend/src/mocks/providers/streaming.js';

// An older scoped engine cannot fence a Prepare whose reply was lost. Both
// branches run the production client and count requests at the receiving end.
export function launchPeer(effects: string[], losePrepare: boolean, onLivePoll: () => void) {
	const instance = crypto.randomUUID();
	return listen<{ partial: string; attempt?: string; started?: boolean }>({
		unix: '/proc/self/cwd/engine.sock',
		socket: {
			open(socket) {
				socket.data = { partial: '' };
			},
			data(socket, bytes) {
				const lines = (socket.data.partial + bytes.toString()).split('\n');
				socket.data.partial = lines.pop() ?? '';
				for (const line of lines) {
					const { id, method, params } = rpcRequestSchema.parse(JSON.parse(line));
					const reply = (result: unknown) =>
						socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
					switch (method) {
						case 'hello':
							reply({
								protocol: PROTOCOL_VERSION,
								schema_version: SCHEMA_VERSION,
								engine_version: 'fixture',
								instance_id: instance,
							});
							break;
						case 'get-capabilities':
							reply({
								platform: {
									supports_h265: false,
									hardware_accelerated: false,
									max_resolution: '1920x1080',
								},
								encoder: {
									codecs: ['h264'],
									bitrate_range: { min: 1, max: 8000, unit: 'kbps' },
								},
								sources: [],
								features: [ATTEMPT_SCOPED_START_FEATURE],
							});
							break;
						case 'subscribe-events':
							reply({ subscribed: ['status'] });
							break;
						case 'list-devices': {
							const media = listDevicesParamsSchema.parse(params)?.media_class;
							const { devices } = getMockEngineDevices();
							const roster = media ? devices.filter((d) => d.media_class === media) : devices;
							reply(listDevicesResultSchema.parse({ devices: roster }));
							if (socket.data.started) onLivePoll();
							break;
						}
						case 'prepare-start':
							effects.push(method);
							socket.data.attempt = crypto.randomUUID();
							if (losePrepare) socket.end();
							else reply({ attempt_id: socket.data.attempt, expires_in_ms: 30_000 });
							break;
						case 'start': {
							effects.push(method);
							const start = startParamsSchema.parse(params);
							if (!socket.data.attempt || start.attempt_id !== socket.data.attempt)
								throw new Error('Start did not consume this socket’s preparation');
							startMockStreaming(start);
							socket.data.started = true;
							reply({ session_id: 'e2e', state: 'streaming', attempt_id: start.attempt_id });
							break;
						}
						default:
							effects.push(method);
							socket.end();
					}
				}
			},
		},
	});
}
