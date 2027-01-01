/*
    CeraUI - web UI for the CERALIVE project
    Copyright (C) 2024-2025 CeraLive project


    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

/**
 * Post-connection reachability probe.
 *
 * The relay-validate RPC's final stage: once the host has been DNS-resolved to
 * an IP, prove the operator's `addr:port` is actually reachable WITHOUT opening
 * a full session. Send one REG2 for an unknown group on a connected UDP
 * socket. Rejection proves receiver presence, not stream ID validity.
 *
 *   • REG_NGP or REG_ERR        → reachable
 *   • any other reply           → unexpected_reply
 *   • an ICMP port-unreachable  → refused   (surfaced as the socket `error`
 *                                 handler on a connected UDP socket)
 *   • neither within `timeoutMs`→ timeout   (dropped / filtered / silent)
 *
 * The probe is fully async (no synchronous network I/O) and self-bounding: the
 * timer guarantees the promise settles within `timeoutMs` even if the OS never
 * reports anything, so it can never wedge the event loop.
 *
 * NOTE: `Bun.udpSocket` does NOT perform DNS resolution (`send`/`connect` take
 * IPs only), so callers MUST pass an already-resolved IP — the `dns` stage in
 * the procedure does that resolution and hands the IP down here.
 */

import { logger } from "../../../helpers/logger.ts";

/** Hard upper bound on how long a single probe may run. */
export const PROBE_TIMEOUT_MS = 3000;

function registrationProbe(): Uint8Array {
	const packet = new Uint8Array(258);
	packet.set([0x92, 0x01]);
	crypto.getRandomValues(packet.subarray(2));
	return packet;
}

/** Outcome of a reachability probe. */
export type ProbeResult =
	| { reachable: true }
	| { reachable: false; reason: "timeout" | "refused" | "unexpected_reply" };

/**
 * Probe `ip:port` for UDP reachability, bounded by `timeoutMs`.
 *
 * @param ip        An already-resolved IPv4/IPv6 address (NOT a hostname).
 * @param port      Destination port.
 * @param timeoutMs Hard timeout; the promise always settles within this window.
 */
export async function probeReachability(
	ip: string,
	port: number,
	timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<ProbeResult> {
	return await new Promise<ProbeResult>((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let socket: Awaited<ReturnType<typeof Bun.udpSocket>> | undefined;

		const finish = (result: ProbeResult): void => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearTimeout(timer);
			try {
				socket?.close();
			} catch {
				// socket may already be closed/closing — ignore.
			}
			resolve(result);
		};

		Bun.udpSocket({
			connect: { hostname: ip, port },
			socket: {
				data(_socket, reply): void {
					const rejected =
						reply[0] === 0x92 &&
						(reply[1] === 0x11 || reply[1] === 0x10) &&
						reply.subarray(2).every((byte) => byte === 0);
					finish(
						rejected
							? { reachable: true }
							: { reachable: false, reason: "unexpected_reply" },
					);
				},
				// On a connected UDP socket an ICMP port-unreachable surfaces here.
				error(): void {
					finish({ reachable: false, reason: "refused" });
				},
			},
		})
			.then((s) => {
				if (settled) {
					try {
						s.close();
					} catch {
						// already settled (e.g. immediate timeout) — just drop it.
					}
					return;
				}
				socket = s;
				timer = setTimeout(
					() => finish({ reachable: false, reason: "timeout" }),
					timeoutMs,
				);
				try {
					s.send(registrationProbe());
				} catch {
					// A synchronous send failure (e.g. instant ECONNREFUSED) means
					// the peer rejected us outright.
					finish({ reachable: false, reason: "refused" });
				}
			})
			.catch((err) => {
				// Socket creation/connect failed — treat as a hard refusal, but
				// surface the discarded cause at debug so a systemic bind/socket
				// failure is not invisible behind every "refused" verdict.
				logger.debug("probeReachability: socket setup failed", { err });
				finish({ reachable: false, reason: "refused" });
			});
	}).catch((err: unknown): ProbeResult => {
		if (
			err instanceof Error &&
			"code" in err &&
			(err.code === "ENETUNREACH" || err.code === "EHOSTUNREACH")
		) {
			logger.debug("probeReachability: socket setup failed", { err });
			return { reachable: false, reason: "refused" };
		}
		throw err;
	});
}
