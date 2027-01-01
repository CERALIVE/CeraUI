import { access } from "node:fs/promises";
import { parseStringPromise as parseXmlStringPromise } from "xml2js";
import { logger } from "../../helpers/logger.ts";
import { httpGet } from "../network/internet";
import { MEDIAMTX_CONFIG_PATH } from "../network/network-ingest.ts";

// Define specific types for the RTMP statistics
type StreamBandwidth = `${number} Kbps`;
type StreamName = `RTMP ingest - ${string}`;

// Define more specific record types
type RtmpStats = Record<StreamName, StreamBandwidth>;
type BytesCounter = Record<StreamName, number>;

// Track RTMP server stats
let currentStreamBandwidths: RtmpStats = {};
let previousBytesCounted: BytesCounter = {};

async function updateRtmpStats(): Promise<void> {
	const serverResponse = await httpGet({
		host: "localhost",
		port: 1936,
		timeout: 1000,
	});

	// Exit if request failed
	if (serverResponse.code !== 200) {
		currentStreamBandwidths = {};
		previousBytesCounted = {};
		return;
	}

	const newStreamBandwidths: RtmpStats = {};
	const currentBytesCounted: BytesCounter = {};

	// Parse XML response and navigate to live streams data
	const xmlData = await parseXmlStringPromise(serverResponse.body);
	const liveStreamData = xmlData.rtmp.server[0].application[0].live[0];

	// Process each active stream if any exist
	if (liveStreamData.stream) {
		for (const stream of liveStreamData.stream) {
			// Create standardized stream name
			const streamName = `RTMP ingest - ${stream.name[0]}` as StreamName;

			// Count total bytes received for this stream
			const bytes = Number(stream.bytes_in[0]);
			if (!Number.isSafeInteger(bytes) || bytes < 0) continue;
			currentBytesCounted[streamName] = bytes;

			// Calculate bandwidth based on difference since last check
			const previousBytes = previousBytesCounted[streamName];
			if (previousBytes === undefined || bytes < previousBytes) continue;
			const bytesDifference = bytes - previousBytes;
			const bandwidthKbps = Math.round((bytesDifference * 8) / 1024);

			// Store formatted bandwidth value
			newStreamBandwidths[streamName] =
				`${bandwidthKbps} Kbps` as StreamBandwidth;
		}
	}

	// Update global state with new values
	currentStreamBandwidths = newStreamBandwidths;
	previousBytesCounted = currentBytesCounted;
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

export async function initRTMPIngestStats(
	mediaConfig = MEDIAMTX_CONFIG_PATH,
): Promise<void> {
	// Skip RTMP stats polling in development mode (no RTMP server running)
	const isDevelopment =
		process.env.NODE_ENV === "development" && !(await pathExists("public"));

	if (isDevelopment) {
		logger.debug("Development mode: Skipping RTMP statistics polling");
		return;
	}

	// Only the legacy nginx gateway serves XML statistics on port 1936.
	if (await pathExists(mediaConfig)) return;
	let polling = false;
	setInterval(async () => {
		if (polling) return;
		polling = true;
		try {
			await updateRtmpStats();
		} catch (error) {
			currentStreamBandwidths = {};
			previousBytesCounted = {};
			logger.debug("RTMP stats update error", { err: error });
		} finally {
			polling = false;
		}
	}, 1000);
}

export function getRTMPIngestStats(): RtmpStats {
	return currentStreamBandwidths;
}
