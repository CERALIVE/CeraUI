# `@ceraui/cerastream` — Workspace API

Authoritative enumeration of every exported symbol. The wire-schema contract is
**additive-only** within protocol major `cerastream-ipc/1` (ADR-0002 §4): new
optional fields / schemas / methods are minor, any removal or semantic change of
an existing wire field bumps the protocol major. The exported TypeScript surface
grows additively across CalVer releases (see [`CHANGELOG.md`](./CHANGELOG.md)
"Versioning — SemVer on top of CalVer").

Derives from [`https://github.com/CERALIVE/cerastream/blob/main/docs/adr/ADR-0002-control-ipc.md`](https://github.com/CERALIVE/cerastream/blob/main/docs/adr/ADR-0002-control-ipc.md)
and the v1 inventory [`https://github.com/CERALIVE/cerastream/blob/main/docs/adr/schema.md`](https://github.com/CERALIVE/cerastream/blob/main/docs/adr/schema.md). This
file is the F1 audit reference.

> **Client implemented (Task 31).** Every Zod schema, type, and constant is real
> and frozen. `connect()` + the path/exec/config helpers are now functional over a
> Bun-native NDJSON/UDS transport; `NotImplementedError` remains exported (frozen
> surface) but no longer guards any path. `CerastreamClient` is the settled method
> surface.

---

## `constants.ts`

| Export                | Kind  | Value / Type                                                 |
| --------------------- | ----- | ------------------------------------------------------------ |
| `PROTOCOL_VERSION`    | const | `"cerastream-ipc/1"`                                         |
| `SCHEMA_VERSION`      | const | `"0.35.0"`; additive within `cerastream-ipc/1`               |
| `COMPOSITION_FEATURE` | const | `"composition"` (catalog token; gate on the engine response) |
| `DEFAULT_IPC_DIR`     | const | `"/run/cerastream"`                                          |
| `IPC_DIR_ENV`         | const | `"CERASTREAM_IPC_DIR"`                                       |
| `CONTROL_SOCKET_NAME` | const | `"control.sock"`                                             |
| `PREVIEW_SOCKET_NAME` | const | `"preview.sock"`                                             |
| `CONTROL_SOCKET_PATH` | const | `"/run/cerastream/control.sock"`                             |
| `PREVIEW_SOCKET_PATH` | const | `"/run/cerastream/preview.sock"`                             |
| `MAX_LINE_BYTES`      | const | `1048576` (1 MiB per-line framing cap)                       |
| `CERASTREAM_BIN`      | const | `"cerastream"`                                               |
| `DEFAULT_MIN_BITRATE` | const | `300` (kbps)                                                 |
| `DEFAULT_MAX_BITRATE` | const | `6000` (kbps)                                                |
| `DEFAULT_SRT_LATENCY` | const | `2000` (ms)                                                  |
| `DEFAULT_BALANCER`    | const | `"adaptive"`                                                 |

## `session-switch.ts` (0.18.0, additive)

| Export                                                      | Kind                   | Contract                                         |
| ----------------------------------------------------------- | ---------------------- | ------------------------------------------------ |
| `sessionSwitchTargetKindSchema` / `SessionSwitchTargetKind` | schema / inferred type | `capture` / `synthetic` / `network`              |
| `sessionSwitchTargetSchema` / `SessionSwitchTarget`         | schema / inferred type | `{input_id, kind}`                               |
| `listSwitchTargetsParamsSchema` / `ListSwitchTargetsParams` | schema / inferred type | `{}`                                             |
| `listSwitchTargetsResultSchema` / `ListSwitchTargetsResult` | schema / inferred type | `{session_id?, active_input?, switch_targets[]}` |

`CerastreamClient.listSwitchTargets()` returns `Promise<ListSwitchTargetsResult>`.
`ActiveEncode.switch_targets` is optional; absent is unknown, `[]` is explicit.
The root and `@ceraui/cerastream/session-switch` export this module.

## `start-attempt.ts` (scoped Start; Prepare fence added in 0.34.0)

| Export                                            | Kind                   | Contract                                                                                              |
| ------------------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `startAttemptIdSchema` / `StartAttemptId`         | schema / inferred type | UUID v4                                                                                               |
| `prepareStartResultSchema` / `PrepareStartResult` | schema / inferred type | `{attempt_id, expires_in_ms}`                                                                         |
| `cancelStartSchema` / `CancelStart`               | schema / inferred type | `{attempt_id}`, for both params and result                                                            |
| `prepareHandleSchema` / `PrepareHandle`           | schema / inferred type | 0.34.0. Decimal string from `1` to `18446744073709551615`. Compare it as text, never convert to number |
| `prepareStartParamsSchema` / `PrepareStartParams` | schema / inferred type | 0.34.0. `{prepare_handle}`, null or absent                                                            |
| `fencePrepareParamsSchema` / `FencePrepareParams` | schema / inferred type | 0.34.0. `{instance_id, prepare_handle}`                                                               |
| `fencePrepareResultSchema` / `FencePrepareResult` | schema / inferred type | 0.34.0. The same key plus `outcome: "fenced"`                                                         |

Feature tokens are `ATTEMPT_SCOPED_START_FEATURE` (`attempt-scoped-start`) and
`PREPARE_START_FENCE_FEATURE` (`prepare-start-fence`). `getCapabilitiesResultSchema`
carries `prepare_handle` as an optional, nullable field. These methods are kept out of
`V1_METHODS`. See [Prepare negotiation](#prepare-negotiation) for how the client uses them.

## `errors.ts`

| Export                                | Kind          | Notes                                                                                                                                                                      |
| ------------------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NotImplementedError`                 | class         | Frozen marker (no longer thrown by any path)                                                                                                                               |
| `CerastreamRpcError`                  | class         | Thrown on a JSON-RPC error response: `.code` (numeric), `.dataCode` (string), `.requestId`, additive `.data`, and typed `.captureCauses()`                                 |
| `CerastreamConnectionError`           | class         | Thrown when the control connection can't be reached / is lost; `.cause`, and `.discardReason` when the client closed it itself                                             |
| `SocketDiscardReason`                 | type          | `'timeout' \| 'unusable-reply' \| 'failed-restore'`                                                                                                                        |
| `CerastreamProtocolError`             | class         | `cause` of a `lost` error for an unusable reply on a connection that stays; `.method`                                                                                      |
| `CerastreamTimeoutError`              | class         | Thrown when a request exceeds `requestTimeoutMs`; a subscribe request that includes `status` rejects with `CerastreamConnectionError` `lost` instead, with this as `cause` |
| `rpcErrorCodeSchema`                  | Zod enum      | Tier 1 string codes (9; `audio.device_not_found` added with `switch-audio`)                                                                                                |
| `RpcErrorCode`                        | type          | `z.infer<typeof rpcErrorCodeSchema>`                                                                                                                                       |
| `RPC_ERROR_NUMERIC`                   | const record  | `RpcErrorCode → number` (JSON-RPC numeric)                                                                                                                                 |
| `processErrorCodeSchema`              | Zod enum      | Tier 2 runtime codes (7) — 1:1 with CeraUI `PROCESS_ERROR_CODES`                                                                                                           |
| `ProcessErrorCode`                    | type          | `z.infer<typeof processErrorCodeSchema>`                                                                                                                                   |
| `captureCauseSchema` / `CaptureCause` | schema + type | Capture refusal detail, including `composition-unsupported` and `secondary-unavailable`                                                                                    |
| `processErrorSourceSchema`            | Zod enum      | `"srtla" \| "engine"`                                                                                                                                                      |
| `ProcessErrorSource`                  | type          | inferred                                                                                                                                                                   |

## `envelope.ts`

| Export                              | Kind          | Notes                               |
| ----------------------------------- | ------------- | ----------------------------------- |
| `jsonrpcVersion`                    | Zod literal   | `"2.0"`                             |
| `requestId`                         | Zod union     | `number \| string`                  |
| `RequestId`                         | type          | inferred                            |
| `rpcRequestSchema` / `RpcRequest`   | schema + type | client → server request             |
| `rpcResponseSchema` / `RpcResponse` | schema + type | success response                    |
| `rpcErrorSchema` / `RpcError`       | schema + type | error response                      |
| `rpcEventSchema` / `RpcEvent`       | schema + type | generic event notification envelope |
| `helloParamsSchema` / `HelloParams` | schema + type | handshake params                    |
| `helloResultSchema` / `HelloResult` | schema + type | handshake result                    |

## `types.ts`

| Export                                          | Kind          | Notes                                        |
| ----------------------------------------------- | ------------- | -------------------------------------------- |
| `streamStateSchema` / `StreamState`             | enum + type   | `idle \| starting \| streaming \| stopping`  |
| `inputModeSchema` / `InputMode`                 | enum + type   | `manual \| auto`                             |
| `balancerAlgorithmSchema` / `BalancerAlgorithm` | enum + type   | `adaptive \| fixed \| aimd`                  |
| `mediaClassSchema` / `MediaClass`               | enum + type   | `video \| audio`                             |
| `previewTierSchema` / `PreviewTier`             | enum + type   | `webcodecs \| webrtc`                        |
| `srtConfigSchema` / `SrtConfig`                 | schema + type | SRT transport config                         |
| `bitrateConfigSchema` / `BitrateConfig`         | schema + type | bitrate / balancer config                    |
| `compositionLayoutSchema` / `CompositionLayout` | enum + type   | Six exact `rgacompositor` PiP/PbP enum nicks |
| `compositionConfigSchema` / `CompositionConfig` | schema + type | `{ secondary_input_id, layout, alpha? }`     |
| `cerastreamConfigSchema` / `CerastreamConfig`   | schema + type | **unified engine config** (= `start` params) |
| `PartialCerastreamConfig`                       | type          | `z.input<typeof cerastreamConfigSchema>`     |
| `DEFAULT_BITRATE_CONFIG`                        | const         | convenience default                          |
| `DEFAULT_SRT_LATENCY_MS`                        | const         | convenience default                          |
| `captureCapSchema` / `CaptureCap`               | schema + type | device capability                            |
| `captureDeviceSchema` / `CaptureDevice`         | schema + type | capture device                               |
| `configChangePhaseSchema` / `ConfigChangePhase` | schema + type | `change-config` transaction phase            |
| `srtStatsSchema` / `SrtStats`                   | schema + type | transport stats                              |

## `messages.ts` — the eight v1 methods (plus the additive ones)

Each method exports `<name>ParamsSchema` + `<name>Params` and
`<name>ResultSchema` + `<name>Result`.

| Method             | Params schema                                    | Result schema                 |
| ------------------ | ------------------------------------------------ | ----------------------------- |
| `start`            | `startParamsSchema` (= `cerastreamConfigSchema`) | `startResultSchema`           |
| `stop`             | `stopParamsSchema`                               | `stopResultSchema`            |
| `reload-config`    | `reloadConfigParamsSchema`                       | `reloadConfigResultSchema`    |
| `set-bitrate`      | `setBitrateParamsSchema`                         | `setBitrateResultSchema`      |
| `request-keyframe` | `requestKeyframeParamsSchema`                    | `requestKeyframeResultSchema` |
| `switch-input`     | `switchInputParamsSchema`                        | `switchInputResultSchema`     |
| `list-devices`     | `listDevicesParamsSchema`                        | `listDevicesResultSchema`     |
| `subscribe-events` | `subscribeEventsParamsSchema`                    | `subscribeEventsResultSchema` |
| `preview-session`  | `previewSessionParamsSchema`                     | `previewSessionResultSchema`  |

Plus: `eventTopicSchema` / `EventTopic`, `V1_METHODS` (the eight), `V1Method`,
and `requestSchemas` (method → `{ params, result }`, includes `hello`).

Additive (outside the frozen eight, like `get-capabilities`):
`switchAudioParamsSchema` / `SwitchAudioParams` + `switchAudioResultSchema` /
`SwitchAudioResult` for the `switch-audio` method (drives the live audio
`fallbackswitch`). Deliberately kept out of `V1_METHODS` / `requestSchemas`.

`requestKeyframeParamsSchema` / `RequestKeyframeParams` and
`requestKeyframeResultSchema` / `RequestKeyframeResult` describe the additive
`request-keyframe` method. `client.requestKeyframe()` sends the empty params object.
The engine delivers the all-headers upstream force-key-unit event into the running
encoder's src pad. The result preserves both `applied:true` (event accepted) and
`applied:false` (event refused); acceptance does not synchronously guarantee IDR
production. Passthrough still returns a `passthrough-restart-required` RPC error.

`edidProfileSchema` / `EdidProfile`, `edidSettleOutcomeSchema` /
`EdidSettleOutcome`, `setEdidProfileParamsSchema` / `SetEdidProfileParams` and
`setEdidProfileResultSchema` / `SetEdidProfileResult` describe the additive
`hdmirx.setEdidProfile` method, driven by `client.setEdidProfile()`. The result's
`devices[]` is the `list-devices` projection re-read AFTER the link settles, so it
is never the pre-switch mode list; `applied` is `z.literal(true)` because every
non-applied attempt is an RPC error instead. Also kept out of `V1_METHODS`.

Also additive: `changeConfigParamsSchema` / `ChangeConfigParams` +
`changeConfigResultSchema` / `ChangeConfigResult` for `change-config`, the
transactional live reconfigure (Todo 9), plus the `REASON_TEARDOWN_TIMEOUT`
`reason` token. Params are a DELTA of `startParamsSchema` — an absent field keeps
the live value and an empty delta is refused. Its optional `composition` field
reuses `compositionConfigSchema`; on an active composition it is applied without
a pipeline rebuild. Likewise kept out of `V1_METHODS`.

Also additive (`change-receipt`): the `changeConfigParamsSchema` `receipt` flag,
`changeReceiptKeySchema` / `ChangeReceiptKey`, `changeReceiptSchema` /
`ChangeReceipt` and `ackChangeReceiptResultSchema` / `AckChangeReceiptResult`
for `get-change-receipt` and `ack-change-receipt`, plus the
`CHANGE_RECEIPT_CAPACITY`, `CHANGE_RECEIPT_KEY_REQUIRED` and
`CHANGE_RECEIPT_DUPLICATE` tokens. Only a `settled` receipt is a verdict. A full
receipt table refuses `change-config` with `cerastream.state.change_receipt_capacity`
(`-32011`), not the Start reservation code. Older receipt-capable engines use
`cerastream.state.attempt_capacity` (`-32009`); both carry
`data.reason: "change-receipt-capacity"`. Acknowledge settled receipts before
retrying. Kept out of `V1_METHODS`.

## `events.ts` — the nine event payloads

Each topic exports `<name>EventSchema` + `<name>Event`:
`statusEventSchema`, `switchEventSchema`, `deviceEventSchema`,
`bitrateEventSchema`, `srtStatsEventSchema`, `runtimeErrorEventSchema`,
`previewEventSchema`, `audioLevelEventSchema`, `configChangeEventSchema`.

Plus: `eventParamsSchema` / `EventParams` (discriminated union of all nine),
`cerastreamEventSchema` / `CerastreamEvent` (full envelope), `EVENT_TOPICS`,
`EventTopicName`, `eventSchemas` (topic → schema).

`switchEventSchema` carries an additive optional `media_class` (`"video" |
"audio"`); `switch-audio` sets it to `"audio"`, legacy video-only emitters omit it.

`audioLevelEventSchema` (additive, Todo 21) is the always-on audio meter
(ADR-0007): a real per-channel level from the idle `sidecar` or the `streaming`
audio leg, or `unavailable: true` + `reason` — never a fabricated level. Distinct
from the preview-scoped `audio-level` WebSocket frame.

`configChangeEventSchema` (additive, Todo 9) reports one `change-config`
transaction: exactly one `applying` at entry, then exactly ONE terminal phase for
the same `attempt_id` (which the RPC result also echoes). A terminal phase is
published only after the outcome gate resolved, so `applied` means "PLAYING **and**
frames actually advancing", never merely "PLAYING".

## `paths.ts` — path/exec helpers

| Export              | Signature                       | Notes                                                        |
| ------------------- | ------------------------------- | ------------------------------------------------------------ |
| `resolveIpcDir`     | `(override?: string) => string` | override → `CERASTREAM_IPC_DIR` → `/run/cerastream`          |
| `controlSocketPath` | `(dir?: string) => string`      | `<ipcDir>/control.sock`                                      |
| `previewSocketPath` | `(dir?: string) => string`      | `<ipcDir>/preview.sock`                                      |
| `getCerastreamExec` | `(execPath?: string) => string` | file → dir+bin → `which` → `/usr/bin/cerastream` → bare name |

(re-exports `DEFAULT_IPC_DIR`, `CONTROL_SOCKET_NAME`, `PREVIEW_SOCKET_NAME`.)

`previewSocketPath` and the `PREVIEW_SOCKET_*` constants preserve v1 values.
The engine does not bind that path. Use CeraUI's `/preview` WebSocket.

## `config.ts` — persisted-config helpers

The unified engine config IS the `start` params, so a written config is exactly
what `client.start()` accepts.

| Export                      | Signature                              | Notes                                                     |
| --------------------------- | -------------------------------------- | --------------------------------------------------------- |
| `DEFAULT_CONFIG_PATH`       | const                                  | `/var/lib/cerastream/config.json`                         |
| `serializeCerastreamConfig` | `(config) => string`                   | validate + canonical JSON                                 |
| `writeCerastreamConfig`     | `(config, path?) => string`            | validate + write; returns path                            |
| `readCerastreamConfig`      | `(path?) => CerastreamConfig`          | read + validate                                           |
| `migrateCerastreamConfig`   | `(input: unknown) => CerastreamConfig` | fill omitted bitrate/srt/balancer defaults, then validate |

## `client.ts` — IPC client surface

| Export              | Kind      | Notes                                                                                                                                                       |
| ------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConnectOptions`    | interface | all fields optional (`connect({})` is valid): `socketPath`, `client`, `requestTimeoutMs`, `autoReconnect`, `reconnectInitialDelayMs`, `reconnectMaxDelayMs` |
| `DisconnectHandler` | type      | `(error: CerastreamConnectionError) => void \| Promise<void>`                                                                                               |
| `SubscribeOptions`  | interface | `{ onDisconnect? }`, the optional third argument of `subscribeEvents`                                                                                       |
| `EventHandler`      | type      | `(event: EventParams) => void`                                                                                                                              |
| `Subscription`      | interface | `{ result, close() }`                                                                                                                                       |
| `StartWriteGate`    | type      | `() => undefined`, the optional last argument of `start`                                                                                                    |
| `PrepareWriteGate`  | type      | `(key: Readonly<FencePrepareParams> \| undefined) => undefined`, the optional argument of `prepareStart`                                                    |
| `CerastreamClient`  | interface | the settled method surface                                                                                                                                  |
| `connect`           | function  | `(options?: ConnectOptions) => Promise<CerastreamClient>` — opens the UDS, runs `hello`, returns a live client                                              |

`CerastreamClient` members: `hello` (readonly), `start`, `prepareStart`,
`fencePrepare`, `cancelStart`, `stop`, `reloadConfig`,
`setBitrate`, `requestKeyframe`, `setEdidProfile`, `switchInput`, `listDevices`,
`getCapabilities`, `changeConfig`, `subscribeEvents`, `previewSession`, `close`,
and the optional `getChangeReceipt` and `ackChangeReceipt` (gate on
`CHANGE_RECEIPT_FEATURE`).

### Prepare negotiation

Call `getCapabilities()` on the socket that will launch, and await it before
`prepareStart()`. The permission it grants belongs to that socket alone. A reconnect
withdraws it, and so does starting another read. If reads overlap, only the newest one can
grant permission. An older reply on the same socket still resolves for its own caller, but
it grants nothing, even when the newer read failed. `SCHEMA_VERSION` is the client's own
version and proves nothing about the running engine.

The table assumes that the newest read has succeeded.

| Engine reply                                                       | `prepareStart()`                                                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Both tokens, a handle, and `hello.instance_id`                     | Sends `{prepare_handle}`. Works once per socket, even if the reply is lost or capabilities are read again |
| Both tokens, null or missing handle                                | Rejects without a write                                                                          |
| `attempt-scoped-start` only (older scoped engine)                  | Sends `prepare-start` without params, as before 0.34.0. No fence key exists                      |
| Neither token (older unscoped engine)                              | Rejects without a write. Plain `start` without `attempt_id` is unchanged                         |

A malformed handle always rejects its `getCapabilities()` call. The newest read also
rejects a contradictory reply: a fence token without scoped Start, a handle without the
fence token, a fence token that disappears on the same socket, a handle without a valid
instance ID, or a different handle on the same socket. An older overlapping read skips
those checks, so its result isn't proof of a usable offer. The client never falls back
to an unscoped Start by itself, and callers shouldn't treat a failed negotiation as an
older engine.

`fencePrepare(key)` settles a Prepare whose reply was lost. Use a fresh socket to the same
engine instance, one that hasn't called `prepareStart()`. Another instance is refused
before any write, and the reply must echo both key fields. A receipt retires the
reservation. It doesn't stop a stream or prove that the device is idle. On an older scoped
engine, only `cancelStart()` with a known attempt ID is available, and it doesn't prove Idle
either.

**Write gates.** A gate runs synchronously just before the bytes are written, so a caller
can record its intent or refuse. If it throws, the request rejects with that error and
nothing is sent. Returning anything but `undefined`, including a Promise, also refuses.
`PrepareWriteGate` receives the fence key, or `undefined` on an older scoped engine. An error
or timeout after the gate has passed doesn't prove that the engine missed the request.

### Stop quarantine

The client returns the targeted `stop` outcome without translating
`quarantined` into an exception. A matching quarantine, including one
observed later in authority `last_end` or `stop_settlement`, means the
engine could not verify release in time and keeps Start blocked. A Stop
retry cannot clear it. Before offering Start, require a fresh authority
snapshot with `vacant: true`, from either instance:

- The same instance, if the late work has since released everything. Its
  `last_end` still names the stream as `quarantined`. A vacant frame that
  doesn't name that stream may predate the Stop.
- The replacement instance, after the streaming service restarts.

Waiting only for a new `instance_id` can block Start for good: an engine
that released late is healthy, and nothing restarts it. Neither case
turns the old Stop into a success. Treat `previous_stream`
as history, not readiness or success of the old Stop. Finish client-owned
cleanup before offering Start. A reply or a final status may be missing;
`retiring`, a disconnect, or an ordinary status heartbeat is not release
proof. See the [Stop and shutdown limits](https://github.com/CERALIVE/cerastream/blob/main/docs/notes/session-retirement.md#known-stop-and-shutdown-limits).

### `onDisconnect` contract

A subscription belongs to the connection that acknowledged it. Its events and its
loss come from that connection only.

| Situation                                                                          | `onDisconnect`                                                                                                                   |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Peer closes, transport error or fatal framing error                                | once, code `lost`: after events already received, before a pending request's rejection is observed, before any reconnect attempt |
| `autoReconnect`, an attempt ends without a valid acknowledgement of all its topics | not repeated, and no event is delivered                                                                                          |
| `autoReconnect`, re-subscribed, then closed again                                  | once more, even if the fresh snapshot had not arrived                                                                            |
| `autoReconnect`, subscription with no topics                                       | once; a reconnect never re-subscribes it                                                                                         |
| No `autoReconnect`                                                                 | once; the subscription is over and released, so connect and subscribe again                                                      |
| `client.close()`, or after the subscription's `close()`                            | never                                                                                                                            |

After a successful reconnect, a `snapshot` subscription's next `status` is the fresh
snapshot (`snapshot: true`), with `client.hello` already that connection's. A
reconnect can reach another engine process or build: compare `hello.instance_id`.
An engine without snapshot support sends none, and without `snapshot` no event marks
the recovery. The callback is not awaited; a throw or rejection is logged and affects
neither other subscriptions nor reconnection.

An authority snapshot may include `status.active_encode` for the settled live
`stream_id` in that same frame. For reconciliation, use the snapshot's encode and
`stream_id` together with `hello.instance_id` from that connection. Missing
encode is not a negative result: request a fresh authority snapshot when needed
and never fill it from ordinary telemetry or an earlier frame.

An authority edge or snapshot can also report `capture_transition_active`.
Read it on the same ordered observer as `stream_id`: `true` parks a Stop for
that owner until an ordered clear or owner end. Absence is not a clear.
Ordinary status and its diagnostic transition telemetry are unchanged.

### Several subscriptions on one client

The engine keeps one topic set and one status mode per connection, and each
`subscribe-events` replaces the topic set. A later `subscribeEvents` therefore asks
for its topics and those already subscribed, in the mode already set. Each handler
still gets only its own topics, and `result` lists only those. An unchanged snapshot
that only another subscription's topics caused is not delivered again; a changed one
is. Frames of other topics queued in the engine at that moment can be lost.

On an authority client, pass every topic to the first `subscribeEvents`, and call it
once per connection. A later `subscribeEvents` on the same client sends another
`subscribe-events`, whether it adds topics or repeats them. If an `error` or
`config-change` frame published since it subscribed is still unread at that moment,
the engine closes the connection instead of answering: the call rejects as lost, and
the client must reconnect, subscribe again and reconcile.

The first status subscription fixes a connection's status mode, even after it closes.
A status subscription whose `snapshot` or `authority` differs is refused without a
request, as is `authority` without a status `snapshot`: `CerastreamRpcError`,
`cerastream.params.invalid`. Use another client.

A subscribe request has one of three outcomes, decided before the next frame is read:

| Reply, from the connection that was asked        | Outcome                                                                                                                                                                                                                                                                                |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A valid response with only a `result`            | subscribed; a status request fixes the mode                                                                                                                                                                                                                                            |
| A valid response with only an `error`            | refused; only this request's claim on the mode ends                                                                                                                                                                                                                                    |
| Anything else, or none within `requestTimeoutMs` | a request that includes `status` rejects with code `lost` and the connection is discarded; a direct call that does not include it rejects and leaves the connection as it was. An unusable reply to it has code `lost`, no `discardReason`, and a `CerastreamProtocolError` as `cause` |

A request includes `status` when the caller or an existing subscription asked for it. An
event is a frame without an `id`; one that carries a subscribe request's `id` is its
reply, and unusable if it also has a `method`.

A restore that is refused or gets no usable reply always ends its attempt, with or
without `status`: that connection is discarded, other calls in flight on it reject with
code `lost`, and the client tries again.

Discarding has the effects of losing the connection: every call in flight rejects with
code `lost`, `onDisconnect` runs, and an auto-reconnecting client connects again. All of
them, and any call that waited for a restore, get the same `CerastreamConnectionError`,
whose `discardReason` tells it apart:

| `discardReason`  | Who ended the connection                                                                                                                                                                            |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timeout`        | the client: a subscribe request that includes `status` got no reply in time (`cause` is the `CerastreamTimeoutError`)                                                                               |
| `unusable-reply` | the client: its reply was neither a result alone nor an error alone                                                                                                                                 |
| `failed-restore` | the client: a reconnect attempt failed before its subscriptions were restored (`cause` says how); only calls in flight on that attempt see it, never `onDisconnect`                                 |
| `undefined`      | not the client: the engine or the transport (end of stream, error, framing error), or an event handler that threw; unless `cause` is a `CerastreamProtocolError`, when the connection is still open |

Discarding is intentional. Nobody can tell which mode and topics the engine gave such a
socket, and a late reply could change them. It includes a subscribe that times out on a
slow engine. As closing any connection does, it cancels a scoped Start on that connection
that is prepared or still starting, so await the subscription before Start, or use another
client. A Start call that timed out first may still be starting in the engine, and the
reset then cancels it.

While a reconnected socket is being restored, a new subscription joins that restore.
Once the restore was sent, only one it already covers joins; another follows it. Both
reject with code `lost` if the attempt is abandoned or the socket dies first, and
`closed` after `client.close()`; a rejected subscription is not restored, even if it
was told of that loss first. A call made outside a restore whose socket dies with its
acknowledgement resolves, after `onDisconnect`. With no socket open, `subscribeEvents`
still rejects with code `closed`, whatever mode it asks for. A failed write rejects with
code `lost`, claims no mode and leaves the connection as it was.

These rules, and the reconnect rules above, also apply to subscriptions without
`onDisconnect`.
