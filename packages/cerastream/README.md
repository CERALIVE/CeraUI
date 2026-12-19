# @ceraui/cerastream

**2026.11.4 / schema 0.26.0** adds an opt-in current lifecycle
snapshot. Check `getCapabilities().features` for `STATUS_SNAPSHOT_FEATURE`,
then use `subscribeEvents({ topics: ['status'], snapshot: true }, handler)`.
Treat `event.snapshot === true` on a status as current state, not a transition.
If the producer doesn't advertise support or a snapshot doesn't arrive,
silence is not evidence of Idle.

**2026.11.3 / schema 0.25.0** adds attempt-scoped Start. On a
non-auto-reconnecting launch connection, check `getCapabilities().features`
for `ATTEMPT_SCOPED_START_FEATURE`, call `prepareStart()`, and pass its
`attempt_id` into `start()` on that same connection. Match that ID in the Start
reply or correlated status before crediting the launch. For ambiguous cleanup,
reuse the ID with `cancelStart()` on a separately handshaked connection; never
fall back to device-wide `stop()`. A Cancel acknowledgement is not an Idle
snapshot. Binding version alone does not establish engine support.

**2026.11.2 / schema 0.24.0** (published 2026-11-16) adds `changeConfig({input_mode: null})` to remove an
explicit family and use the destination's existing defaults, plus `input_id: null`
to remove a capture selection when changing to test/ingest. Omission retains each
live value; concrete values still replace it. START is unchanged. Import
`ChangeConfigParams` and `CAPTURE_SELECTION_CLEAR_FEATURE` from this package.
Before sending either null, require that token in `client.getCapabilities()`
`features`; the catalog, schema number, package version and older `input-mode`
token alone are insufficient. Refuse a clear transaction against a legacy engine,
rather than dropping null and reporting success.

The running engine must advertise the token.

**2026.11.1 / schema 0.23.0** (published 2026-11-14) carries audio input configs, track routing,
per-input levels, `client.setAudioMix()`, and a free `composition.rect` with the
additional `custom` layout. The shared limits and the `audio-mix` and
`composition-geometry` feature tokens are exported. Gate use on the running
engine's capabilities, not the exported catalog.

`2026.9.11` / schema `0.21.0` (published 2026-09-23) adds an optional capture-status report
and source-mode fields on switch targets plus a closed `retime`/`adapt` input
policy. Capture status accepts future token strings without dropping a status
event; malformed capture blocks become absent without hiding encode data.
`INTERNAL_TRANSITION_WORST_CASE_BOUND_MS` is `65_000` in both IPC and bindings.
Publication alone is not an engine recovery implementation. When this was written, the engine
did not advertise the capability tokens yet; gate on the running engine's capabilities.

`2026.9.10` / schema `0.20.0` (published 2026-09-20) carries optional
`active_encode.skip_to_live` alongside encoder health counters. It counts
age-based RAM backlog discards in the current session, not outages or lost frames.
Absence is unknown; zero is not loss-free delivery. Reconnect preserves the count,
and session replacement resets it.

**2026.9.9 / schema 0.19.0** (published 2026-09-18) adds `raw_video` and `unknown` capture
classifications. They do not promise a selectable capture mode. `camlink` remains
unchanged for identified Elgato hardware. Older closed-enum validators can reject the entire device reply.

Type-safe control-IPC **schema + client** for the cerastream streaming engine.
A private workspace client with no native dependencies for driving the
engine's JSON-RPC 2.0 / NDJSON control plane over a Unix domain socket.

- JSON-RPC 2.0 envelope + `hello` handshake schemas
- The eight v1 control methods (Zod params + result schemas + inferred types)
- The nine server-push event payloads (discriminated union)
- Two-tier error codes (RPC + runtime)
- Typed capture-probe causes retained on runtime events and rejected-start exceptions
  (including HDMI `unsupported-format`, `interlaced-unsupported`, `source-changed`)
- Typed platform capture-converter reporting (`librga`, `v4l2-rga2`, or `none`)
- Typed RK3588 composition config (secondary input, six PiP/PbP layouts, alpha),
  gated by the READY-trialled `composition` capability token
- A unified engine config schema (= `start` params)
- A `CerastreamClient` interface + `connect()` factory (UDS transport)
- Additive `client.getCapabilities()` discovery for platform, source, encoder, and
  local preview availability
- Per-codec encoder capability entries with format, resolution/framerate, and
  explicit 4K60 qualification-gate truth
- Additive `client.setEdidProfile()` — switch the HDMI-RX EDID between the named
  `full` / `robust-4k60` profiles as one transaction: written, byte-verified,
  persisted, then the device projection re-read only after the link settles
- Additive `client.changeConfig()` — reconfigure the live session (resolution,
  framerate, codec, pipeline, source) as one transaction with typed rollback;
  composition-only changes use live layout/alpha writes and secondary rebind

Package **2026.9.8** (published 2026-09-17) carries `changeConfig({composition: null})`
to disable composition through a full graph transaction. Omission preserves the
live mode. Import `ChangeConfigParams` from this package. The device engine separately needs the correction from PR #170.

The Zod schemas, types, and constants are the frozen wire contract; `connect()`
drives that contract over an NDJSON/UDS transport with no native dependencies.

`reloadConfig({ preview_encode })` records a preference for the next stream
session. On an RK3588 engine with the hardware-only live preview policy,
`"software"` can still be accepted but does not imply a software branch:
`status.preview_encoder_realized` reports the actual hardware encoder or is
absent if no branch was spliced. No bindings upgrade is needed for this policy.

## Workspace

Private to CeraUI. Never publish this package.

From the CeraUI root:

```bash
bun install --frozen-lockfile
bun run --filter @ceraui/cerastream check
bun run --filter @ceraui/cerastream test
bunx biome check packages/cerastream
```

The `cerastream-client-live` job builds `ipc-echo-server` at the revision in
`packages/cerastream/fixtures/SOURCE.json`. For the same coverage locally,
set `CERASTREAM_TEST_ENGINE` to that binary and `CERASTREAM_REQUIRE_ENGINE=1`.
Only `bun packages/cerastream/scripts/sync-fixtures.ts <commit>` may refresh the corpus.

## Usage

The schemas validate any control message on either side of the wire:

```ts
import { startParamsSchema, eventParamsSchema } from '@ceraui/cerastream';

const params = startParamsSchema.parse({
	pipeline: 'h264_camlink_1080p',
	srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
	bitrate: { min_bitrate: 500, max_bitrate: 6000 }, // balancer defaults to "adaptive"
});

const event = eventParamsSchema.parse(incomingNotification.params); // typed by `type`
```

Drive the engine through the control plane:

```ts
import { connect } from '@ceraui/cerastream';

const client = await connect({ autoReconnect: true }); // hello handshake runs here
console.log(client.hello.engine_version);
const capabilities = await client.getCapabilities();
console.log(capabilities.preview?.bound);

const sub = await client.subscribeEvents({ topics: ['status', 'bitrate'] }, (ev) => {
	if (ev.type === 'bitrate') console.log('bitrate', ev.current_bitrate);
});

await client.start({
	pipeline: 'h264_camlink_1080p',
	srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
	bitrate: { min_bitrate: 500, max_bitrate: 6000 },
});
await client.setBitrate({ max_bitrate: 4500 });
await client.switchInput({ input_id: 'video0' });
await client.stop();

sub.close();
await client.close(); // closes the connection; never spawns the engine
```

`connect()` honours `socketPath`, `requestTimeoutMs`, and `autoReconnect`
(capped backoff + re-handshake + re-subscribe). Pass
`subscribeEvents(params, handler, { onDisconnect })` to learn at once that a
subscription's connection closed; the [contract](API.md#ondisconnect-contract)
covers both reconnect modes. The reconnect rules there also apply to auto-reconnect
clients without the callback: events come only from a connection that validly
acknowledged the subscription, and a subscription made during a reconnect joins or
follows the restore. A status subscribe that times out or gets an unusable reply rejects
with code `lost` and, intentionally, resets the connection. The error's `discardReason`
(`timeout`, `unusable-reply` or `failed-restore`) tells such a reset from an engine that
went away, where it is `undefined`. A `lost` error whose `cause` is a
`CerastreamProtocolError` is neither: a subscribe without `status` got an unusable reply
and the connection is still open. The engine runs as a
systemd-owned service — the client connects to it and never spawns it.

## Versioning

Version **2026.9.6 / schema 0.18.0** adds
`client.listSwitchTargets()` and optional `active_encode.switch_targets`.
Targets are `{input_id, kind: "capture"|"synthetic"|"network"}`; the query returns
`{session_id?, active_input?, switch_targets: [...]}`. They describe built live
legs, not idle capabilities; passthrough/composition explicitly return `[]`.
Import `SessionSwitchTarget` and `ListSwitchTargetsResult` from this package,
never shadow the wire types. Re-query before switching and handle refusal; the
snapshot does not reserve a leg. Land wire changes in cerastream first.
The wire schema is additive within `cerastream-ipc/1`. The workspace version
records client provenance and does not authorize any runtime feature.

## License

GPL-3.0-or-later
