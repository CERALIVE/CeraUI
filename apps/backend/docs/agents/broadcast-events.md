<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## BROADCAST EVENTS

### Netif publication and USB scan commits [EXISTS]

The OS producer waits up to 2 seconds before publishing interface names not
covered by the last committed USB scan. It scans the full parsed interface set,
rechecks after supersession and fences older OS refreshes. The periodic USB
caller joins an in-flight scan, so a sweep of the old netif set cannot replace
the producer's new-interface sweep.

`onUsbNetScanCommitted(listener)` is an internal subscription, with an unsubscribe
return value. It fires only after a changed committed snapshot; the deterministic
snapshot key includes covered names and physical descriptors, including serial
and idPath. It adds no wire event and never publishes raw serials. Steering
subscribes to request reconciliation even when the netif payload is unchanged.

`usbNetScanCovers(ifname)` accepts completed reads with or without a USB
descriptor. `identityDeadlineExpired(ifname)` uses the shared 15 second monotonic
clock (`getms` / `process.hrtime`) starting at first netif publication, warning once
when an uncovered name reaches fallback. Wall-clock corrections cannot expire it
early or revoke expiry. Consumers must use these predicates rather than independent
identity clocks. Steering holds recovered sharing while the first OS snapshot or Wi-Fi
zone classification is pending. Its separate startup reconcile deadline bypasses
Wi-Fi classification 15 seconds after the first pending result with a netif
snapshot; if classification never succeeds and no zone is known, that bypass
tears down recovered sharing. See `flow-sticky-shared-client-steering.md`.

First-sight admission uses positive `usb` evidence or an unreadable result from
each netdev's own sysfs bus link. Held rows report `enabled:false` in `netif` and enter neither SRTLA
collector. Coverage or the shared deadline settles the entry permanently for
its observed lifetime. The lazy scan settlement listener is installed by the
first `processIfconfigOutput` call, after module initialization.

A settlement calls both `triggerNetworkInterfacesChange()` and
`broadcastNetif()`, including a coverage-only commit with no subsequent poll.
An otherwise eligible row therefore reaches `broadcastMsg("netif", ...)` with
`enabled:true` even when raw enabled state and counters are unchanged. At least
one release frame is delivered; counter reconciliation may also send an identical
frame. Failed or pending bus reads hold an uncovered entry until coverage or the
shared deadline; a fresh readable non-USB result also releases it on publication.
Absent bus links with a present netdev, and vanished netdevs, keep the previous
admission behavior. Readable Ethernet and covered entries retain their timing.
See the first-sight USB contract in
`an-isolated-dongle-is-surfaced-without-entering-the-bond.md`.

### Per-uplink health (`uplinks`) [EXISTS]

`modules/network/uplink-health/` owns the client-steering health verdict. Its one
exported config object fixes the 5 s cadence, three-failure down threshold,
five-success recovery threshold, 15 s hold-down and three-probe concurrency cap.
While streaming, interfaces present in SRTLA telemetry receive zero active probes
unless already down: down paths use active probes at the same cadence until the
existing recovery streak and hold-down are met. RTT/NAK/staleness can degrade an up
path, while definitive carrier/route/disconnect/expiry evidence removes it from
client steering. Captive interception degrades an up path but keeps an already-down
path down with weight zero and resets its recovery streak, as does passive
degradation. Missing down records reset their streaks and are retained for at most
24 hours since last seen, with a cap of 32 evicting the longest-missing first.
Normal health ticks prune them; a pruned interface reappears as brand-new.
Modem signal is not an input.

The engine publishes `uplinks` records and `gateways.ts` filters default-route
candidates through their steering eligibility. The engine never edits routes;
`gateways.ts` remains the sole `ip route del default` owner. Post-login hydration
replays the current records immediately.

### …AND AN UPLINK'S KIND COMES FROM THE DEVICE, NOT FROM ITS NAME [EXISTS]

`modules/network/uplink-identity.ts` (`resolveUplinkIdentity`) is the ONE thing
the health runtime asks what an interface IS, at all three `observe()` sites. It
replaced a private `kindFor()` that read the interface NAME, and the two answers
were board-proven to disagree with the `netif` projection sitting beside them.

**BOARD-PROVEN MISMATCH** (`ceralive2`, 2026-08-30). `eth1` is a Huawei E3372
LTE dongle (`cdc_ether`, `12d1:14dc`). The `netif` projection reads USB
descriptors and stamps it `router_cellular` correctly; the health engine matched
`/^(?:eth|en)/` and published `kind: "ethernet"`. Its IDENTICAL TWIN — same SKU,
same hub, one port apart — won the udev rename race, is called
`enx0c5b8f279a64`, matched the `enx` arm first, and published `cellular`. One
device class, typed two ways, decided entirely by a rename race.

- **The markers are consulted FIRST and are authoritative.**
  `getRouterCellularMarker` then `getModemNetMarker` — the SAME cache
  `applyRouterCellularProjection` / `applyModemNetProjection` stamp onto the
  `netif` wire, so the two surfaces cannot disagree about one device. There is
  no second classifier and no second sysfs read; this module only reads.
- **The name ladder BELOW them is a fallback, never a second opinion.** It
  covers what the USB sweep structurally cannot describe — a PCIe/MHI modem, a
  PPP link — and it still runs at boot, before the asynchronous marker sweep has
  landed. `enx*` is DELIBERATELY REMOVED from its cellular arm: it is systemd's
  predictable name for ANY USB network adapter, so reading it as cellular is
  precisely the coin-flip above. `ww*` / `ppp*` / `usb*` stay, because those
  describe a device class rather than guessing at one.
- **`displayName` is ADDITIVE-OPTIONAL and NEVER FABRICATED.** It composes
  through `routerCellularDisplayName` — the SAME rule that titles the device's
  modem row — so a device is called one thing across both surfaces. A device the
  classifier could not name carries NO name, and the row renders the raw `iface`
  byte-identically to before the field existed.
- **The dongle's own admin API is NOT consulted here.** This runs on the 5 s
  health cadence while the admin cache is filled on a 30 s poll, so a name that
  changed depending on which poll last landed would be worse than the descriptor
  answer that is always available.
- **Absence RETRACTS.** `#reduce` re-derives `displayName` from the observation
  every tick and omits it when absent, rather than preserving `current`. Keeping
  it would latch a resolved identity onto whatever re-enumerates under that
  interface next — the `policy_route_missing` latch, exactly.
- **`iface` remains the row identity.** Nothing keys, joins or correlates on the
  name; two units of one SKU legitimately share one.

Coverage: `tests/uplink-identity.test.ts` — the bench topology driven through the
REAL `refreshUsbNetMarkers` sweep (the eth-named dongle typing `cellular` and
naming itself, both twins agreeing, the MM-managed data function named after its
modem), the plain-Ethernet regression lock, the markers-absent fallback proving
the pre-existing ladder, the `enx`-never-guesses negative, and the record/wire
half (stamped, omitted, retracted, `iface` still the key). Frontend half:
[an uplink row names a device](../../../frontend/docs/agents/rpc-pattern.md#an-uplink-row-names-a-device-above-the-kernel-name-it-answers-to-exists).

The backend pushes typed events to all connected clients via `rpc/events.ts`. Each event type carries a monotonic `seq` counter (`Map<string, number>`) that resets to 0 on server restart.

| Event type | Interval | Source |
|------------|----------|--------|
| `netif` | 5 s | `modules/network/network-interfaces.ts` |
| `sharing_diag` | 30 s, on-change + post-login snapshot | `modules/network/sharing-diag/` (real devices only — `isRealDevice()`-gated) |
| `sensors` | 1 s | `modules/system/sensors.ts` |
| `encoder-load` | 2 s | `modules/system/encoder-load.ts` (real devices only — `isRealDevice()`-gated) |
| `fan` | 5 s | `modules/system/fan.ts` (real devices only — `isRealDevice()`-gated) |
| `cpu` | boot + initial-state push | `modules/system/cpu.ts` (core count; NOT gated — every host has CPUs) |
| `gateways` | 2 s | `modules/network/gateways.ts` |
| `modems` | 30 s | `modules/modems/modem-update-loop.ts` |
| `status` | on-change + 5 s; `linkTelemetry` also per sender report (~1 s) | streaming state transitions; carries `linkTelemetry`, `network_ingest`, and the typed `audio_sources` beside legacy `asrcs` |
| `config` | on-change | `setConfig` / `start` / `stop` |
| `wifi` | on-change | WiFi scan / connect / disconnect |
| `relays` | on-change | relay list mutations |
| `acodecs` | on-change | audio codec list changes |
| `pipelines` | on-change | pipeline list changes; each entry carries `requires_gateway` (rtmp/srt) + `audio_kind` (`selectable`/`embedded`/`none`) — **deprecation shim**, see "Device-First Source Model" below |
| `sources` | on-change + post-login snapshot | unified device-first source list (`modules/streaming/sources.ts`), folds pipelines+devices+device_modes into one `StreamSource[]` |
| `capabilities` | post-login snapshot | engine capability contract; carries `transports`, per-device `device_modes` (Tier-2 caps folded from `list-devices`, kbps-normalized bitrate — **deprecation shim**, see below), and `network_embedded_audio` |
| `notifications` | on-demand | user-facing toast events |
| `log` | on-demand | `system.getLog` / `system.getSyslog` — diagnostic journal for download |
| `ping` | 5 s | heartbeat emitter |

### Observable logs (`getLog` / `getSyslog`) [EXISTS]

`system.getLog` (device/application log, defaults to the `ceralive.service` unit)
and `system.getSyslog` (full boot journal) both invoke `modules/system/logs.ts`
`getLog(conn, service?, request?)`, which `journalctl`s the journal, pushes it as a `log`
event the frontend `LogsDialog` turns into a file download, AND returns
`{ name, contents }`, which both procedures answer as `{ log: contents }`, so
the RPC is a real data source (NOT the former
`{ log: "" }` stub that fired no push). On a dev/CI host there is no systemd
journal, so under `shouldUseMocks()` `getLog` serves the in-memory log ring
buffer (`helpers/logger.ts` `getRecentLogLines`) — a bounded mirror of the same
backend records fed by a Winston `Stream` transport after `redact()` — so the
whole getLog → `log` push → download path is exercisable end-to-end without
hardware (`tests/observable-logs.test.ts`, e2e `logs-dialog.spec.ts`).
The push is sent before the call answers, on the same socket, and carries the
client's `request` id when the call had one (`{ name, contents, request }`), so
the frontend ties the file to the request that asked for it. A frontend talking
to a device that echoes no id tells the unit log from the full journal by the
file name (`ceralive_system_log.txt` is the full journal), so keep the names
stable. A journal read that fails answers with an empty `log` and no push (plus
a `log_error` notification); the frontend reports that download as failed once
its file deadline passes.

With `NODE_ENV=production`, the logger writes debug and above to the console
for the journal (`journalctl -u ceralive`), with `<3>` for errors, `<4>` for
warnings, `<6>` for info and `<7>` for other levels before the JSON record.
It creates no file transport on devices. Non-production keeps the bounded
`debug.log` file and its existing console levels and pretty/JSON selection.
`setJournalDetail('info' | 'debug')` changes only the production console level;
`LOG_LEVEL` overrides both the startup default and later detail changes.
Redaction and RPC trace gating are unchanged.

The ring remains unprefixed JSON. `getLogRingOffset()` counts evicted and
cleared records, so offset plus array index is a stable sequence.
`onLogLine(listener)` receives each redacted line and its sequence, returning
an unsubscribe function. Each line uses a snapshot of its listeners: removal
during a callback affects later lines, and a newly added listener starts with
the next line. A throwing or asynchronously rejecting callback cannot interrupt
the ring or its peers. Failures attempt one static `console.error` diagnostic
per process, outside the logger; an unavailable diagnostic sink is contained.
Synchronous callback logs reach the ring and console but skip listeners; later async logs dispatch normally.
Coverage: `tests/logger-journal.test.ts`, `tests/logger-transports.test.ts`
and `tests/logger-listeners.test.ts`.

`notifications.getPersistent` returns the live persistent set via
`getPersistentNotifications(true)` (not an empty stub). The post-auth replay
frame adds `replay: true` and the process's `publisher`, which tells a page that
the list is complete, and `settled`: the kinds of notices this process knows the state
of, so a page can end those from before a restart (`settleNotifications`, also sent live
once). The one other notification frame a login gets shows or
removes the "reload this page" notice (`rpc/middleware/ui-build.middleware.ts`).
A login runs no command, and the CeraLive update notice is removed only live, from
connected tabs. The frontend
NotificationsPanel reads the live `notification` push cache; this RPC is the
pull-equivalent (same data) for any consumer asking for the snapshot directly —
keep it even though the panel does not call it.

### Post-login initial-state push

After a client authenticates, the backend immediately broadcasts a full snapshot of every event type. Clients don't need to wait for the first periodic tick to render.

For `device-stats`, `device-stats-snapshot.ts` retains the completed collector
payload before fan-out, and `rpc/adapter.ts` sends it to the newly authenticated
browser. Before sampling it sends nothing rather than fabricating values.
Replacement is whole-snapshot, never a merge of old optional readings. Coverage:
`tests/device-stats-initial-push.test.ts` and the browser
`device-health-initial-snapshot.spec.ts`; the latter excludes periodic rescue.

### Heartbeat emitter

`rpc/events.ts` emits `{ ping: { t: number } }` every 5 s to all connected clients. This lets the frontend detect half-open connections (no ping for ~15 s triggers a reconnect) without relying on TCP keepalive alone.

### Sensor coalescing

High-frequency sensor ticks (1 s) are coalesced before broadcast — only the latest value within a tick window is sent, preventing queue buildup under slow clients.

### Applied-state returns

All RPC setters return `{ success: boolean, applied: <fields> }`. The `applied` object reflects post-clamp, post-validation values actually written to config — not the raw client input. Clients must lock fields to `applied`, not to their intended value.

### Store-and-forward buffering (`status.buffering`)

`CerastreamBackend.handleEvent` (`cerastream-backend.ts`) reads the additive
store-and-forward fields off the cerastream `status` event (cerastream Task 32:
`buffering` / `spooled_bytes` / `data_headroom_bytes` / `disk_warning`) via the
pure `extractBufferingStatus()` and re-broadcasts them on the EXISTING `status`
event bus through `bridge.broadcastBuffering()` — it rides the engine event bus,
NOT the 5-signal `device-stats` channel (S1 lock untouched). `extractBufferingStatus`
returns `null` when the engine does not advertise `buffering` (the capability gate
the HUD honors), so an older engine surfaces no indicator. The wire shape lives in
`@ceraui/rpc/schemas` (`bufferingStatusSchema`, `buffering` on `statusResponseSchema`);
fields are read defensively so a partial frame never throws. The engine sends
these fields without `active_encode` or audio fields. That is no news about
either, so the backend keeps the program and audio mode it last read. Coverage:
`tests/buffering-status.test.ts`, `tests/engine-recovery-evidence.test.ts`.

### srtla link telemetry (`status.linkTelemetry`)

`modules/streaming/link-telemetry.ts` folds `srtla_send`'s per-uplink telemetry
into the existing `status` flow as a `linkTelemetry` field — no new endpoint.
`startStream` passes `--stats-file` (`srtlaStatsFile()` → `/tmp/srtla-send-stats-9000.json`,
the binding's `senderTelemetryPath` convention) and starts the binding's
`watchTelemetry`; the watcher stops when `srtla_send` exits or the stream stops.
When the sender supports stats subscriptions, the local Unix connection
normally supplies the metrics. A dropped connection resumes the file poll
and schedules a retry within the same telemetry session. Stopping that
session cancels the retry and discards late connections.

**`verified_kind` [PARTIAL: needs the unreleased sender proof fields].** The
map writer calls `captureAdapterLeases` before the sidecar becomes visible, so
CeraUI holds each mapped adapter's `dev_snmp6` proc entry from before the
sender can bind against it. While a holder stays live, every later map for the
same link and adapter reuses it, including after maps that left the link out. A
publication requested before a Stop opens no holder. A retried restoration
launch reopens holders for the published map without rewriting it, because the
rolled-back attempt released them. Restoration releases holders only while the
session is idle, so a newer start keeps its own.
A row whose `bind_observation` falls in a held span is confirmed once per
socket by a fresh `get_stats` on the live subscription connection, which must
name the sender PID this session launched and repeat the exact proof. An
adapter replugged faster than CeraUI republishes keeps its birth map, so a dead
holder is replaced by one opened then, and a capture that failed at publication
is retried the same way for that publication only. Either late holder is
accepted only when the proc entry and the live interface number both match the
proof (this could mislabel only if software puts a virtual adapter onto the old
number). Every render rechecks that the holder still names the live entry and
reads the class again, so a USB scan that finishes after confirmation corrects
it; a USB adapter the scan has not read yet is unknown. A proof gap clears the
class only until the proof returns; a replaced adapter, holder loss, another
sender, a stale row or an unclassifiable adapter leave it absent. A link's older
holders are closed once the sender reports a later socket for it; a link the
sender does not list yet keeps its holder. Stopping the session, or refusing a
start or restoration after publication, closes them all. `projectRemoteStatus` strips the
field.

Once a class was shown, a row that can no longer be proven carries
`verified_kind: null`, so every page, including one opened during the gap, shows
it as unconfirmed rather than the first-sight guess or a current adapter name. A
row nothing identifies reads `Link · <port>`.

`broadcastLinkTelemetryIfChanged` emits a `status` message only when the payload
changes. It runs for each fresh sender report (about once a second, through
`onLinkTelemetrySnapshot`, which re-evaluates stream health first) and on the
5 s heartbeat tick, which publishes the change to stale when the sender goes
quiet.

`active_links` is the sender's count of links that are connected and not timed
out. It is absent when the source carries no connection state (the file poll),
when the reading is stale, and while a newly started bond is still registering:
for up to `SRTLA_REGISTRATION_GRACE_MS` (5 s) after the sender starts, a report
with fewer active links than reported links and none timed out leaves bond
activity unknown. The sender times out a link lost after connecting, so a real
drop still publishes the active count immediately. At the deadline, a link
that has not registered counts as down on the next evaluation.

Shape (`null` when unavailable):

```ts
linkTelemetry: {
  links: Array<{
    conn_id: string;       // srtla tlm_id, stringified
    iface: string;         // human name from the backend-owned IP list
    rtt_ms: number;        // sender reports 0 (RTT is receiver-side)
    nak_count: number;
    weight_percent: number; // link's normalized share of total selection weight (0-100, active links sum to ~100; lone link = 100). Source: the srtla sender's src/telemetry_file.rs weight_share_percent
    bytes_sent_total?: number; // CUMULATIVE wire BYTES this uplink sent this session (srtla_send ADR-002). Absent = UNKNOWN.
    verified_kind?: "ethernet" | "wifi" | "cellular" | null; // LOCAL ONLY. Absent = UNKNOWN; null = shown earlier, no longer provable.
    stale: boolean;
  }>;
  bytes_sent_total?: number;   // CUMULATIVE wire BYTES the whole bond sent this session. Absent = UNKNOWN.
} | null
```

**`bytes_sent_total` is BYTES and is NOT summed here.** It sits beside
`bitrate_bps` (bits/s, ×8) and carries no multiplication — a count, not a rate.
The bond-level value is **forwarded verbatim** from the sender's own session
accumulator: a link torn down by a SIGHUP IP-list reload leaves `connections[]`
while its bytes stay banked, so summing the live links would make an operator's
"total transferred" run **backwards**. It survives a per-link reconnect and a
backend restart that re-adopts a running stream (the sender owns the counter, not
CeraUI), and restarts at 0 only on a genuinely new stream — `srtla_send` is
spawned once per session, so process lifetime IS session lifetime. Full contract:
[ADR-002](https://github.com/CERALIVE/srtla-send-rs/blob/main/docs/adr/ADR-002-session-bytes-telemetry.md).

**It read `undefined` while the npm binding was pinned**, and that was
expected, not a bug: the pinned binding's Zod reader strips unknown keys, so
`asCumulativeBytes` (which reads the field defensively, like the audio join keys
in `sources.ts`) finds nothing. Absent means UNKNOWN, never zero — the same
convention `bitrate_bps` already uses. Coverage:
`tests/link-telemetry.test.ts` → "cumulative session bytes".

Three observable states: `srtla_send` not running (or no fresh snapshot yet) →
`null`; last read stale/absent while running → cached links flagged `stale: true`;
fresh read → values populated, `stale: false`.

**conn_id → iface mapping is backend-only.** `srtla_send` assigns each link a
stable numeric `tlm_id` in source-IP-file order on first appearance (monotonic,
reset on process restart). CeraUI WROTE that file, so it is the only component
that can map a `conn_id` back to an interface name. `registerSrtlaIpList`
(called from `setSrtlaIpList`) mirrors srtla's assignment exactly so SIGHUP
reloads stay correlated. Do not change `SRTLA_LISTEN_PORT` (9000) without
updating both the spawn site and the stats-file path.

See [`docs/RPC_COMMUNICATION.md`](../../../../docs/RPC_COMMUNICATION.md) for the full wire-protocol reference.
