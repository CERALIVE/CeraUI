import {
	createPreviewWebSocketHandler,
	defaultPreviewProxyDeps,
	type PreviewProxyDeps,
} from "../../modules/ui/preview-proxy.ts";
import { mintPreviewToken } from "../../modules/ui/preview-token.ts";
import type { PreviewSocketData } from "../../rpc/types.ts";

/** What the engine reads when each session opens the preview and sends its frames. */
export async function engineReads(
	resolvePreviewCapture: NonNullable<PreviewProxyDeps["resolvePreviewCapture"]>,
	sessions: readonly (readonly Record<string, unknown>[])[],
): Promise<Record<string, unknown>[]> {
	const frames: Record<string, unknown>[] = [];
	let wanted = 0;
	let arrived = Promise.withResolvers<void>();
	const upstream = Bun.serve({
		port: 0,
		fetch: (request, srv) =>
			srv.upgrade(request) ? undefined : new Response("no", { status: 400 }),
		websocket: {
			message(_ws, message) {
				frames.push(JSON.parse(String(message)));
				if (frames.length === wanted) arrived.resolve();
			},
		},
	});
	const handler = createPreviewWebSocketHandler({
		...defaultPreviewProxyDeps(),
		resolveUpstreamUrl: () => `ws://127.0.0.1:${upstream.port}`,
		resolvePreviewInputId: (id) => id,
		resolvePreviewCapture,
	});
	const proxy = Bun.serve<PreviewSocketData>({
		port: 0,
		fetch: (request, srv) => {
			const token = new URL(request.url).searchParams.get("token") ?? "";
			return srv.upgrade(request, { data: { kind: "preview", token } })
				? undefined
				: new Response("no", { status: 500 });
		},
		websocket: handler,
	});
	try {
		for (const sent of sessions) {
			wanted += sent.length;
			arrived = Promise.withResolvers<void>();
			const { token } = mintPreviewToken();
			const ws = new WebSocket(
				`ws://127.0.0.1:${proxy.port}/preview?token=${token}`,
			);
			ws.onopen = () => {
				for (const frame of sent) ws.send(JSON.stringify(frame));
			};
			await arrived.promise;
			ws.close();
		}
	} finally {
		proxy.stop(true);
		upstream.stop(true);
	}
	return frames;
}
