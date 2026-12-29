# Changelog

All notable changes to `@ceralive/cerastream` are documented here.

## Versioning — SemVer on top of CalVer

This package carries **two distinct version axes**; do not conflate them:

1. **Wire-schema version** — `PROTOCOL_VERSION` (`cerastream-ipc/1`) +
   `SCHEMA_VERSION`. This versions the JSON message shapes on the wire and is
   pinned **cross-language** with the Rust engine (`crates/cerastream-ipc`) and
   the conformance fixtures. Within protocol major `cerastream-ipc/1` the schema
   is **additive-only** (ADR-0002 §4): new optional fields/methods/events are
   backward-compatible; any removal or semantic change of an existing field bumps
   the protocol major. It moves only in lockstep across both languages.

2. **npm package version** — the `version` in `package.json`. This is the release
   line of the bindings _library_ and uses **CalVer** (`YYYY.MINOR.PATCH`),
   matching the cerastream workspace and the CeraUI APT convention. **SemVer
   intent applies within the CalVer string**: a backward-compatible feature is a
   minor/patch (e.g. `2026.6.0` → `2026.6.1`), a breaking change to the _exported
   TypeScript surface_ bumps the CalVer minor/major and is called out here.
   Release candidates use a `-rc.N` pre-release suffix and publish to the npm
   `next` dist-tag; stable releases publish to `latest`.

Publishing uses `.github/workflows/publish-bindings.yml`: a
`bindings-vYYYY.M.P[-rc.N]` tag builds, tests (incl. the live engine), guards the
tarball, and runs `npm publish` through GitHub Actions OIDC trusted publishing.
Node/npm are required for that exchange; no `NPM_TOKEN` is used. Provenance is
disabled while the source repository is private. Manual `workflow_dispatch`
defaults to `dry_run=true`; explicitly setting it to `false` publishes through
the same gates without the tag-push-only CeraUI refresh notification.

## [Unreleased] - schema 0.36.0

- `LIVE_PROGRAM_OUTPUT_FEATURE` (`live-program-output`) tells CeraUI when
  the connected engine can change the encoded size or frame rate without
  switching cameras. Direct passthrough still requires the camera's own mode.
- `start` takes an optional third argument `timeoutMs`, the limit of that one
  request. Absent keeps `requestTimeoutMs`. A match-feed Start without a
  `locked_size` needs it, because the engine waits for a picture to measure.
- New export `SRT_INPUT_UNAVAILABLE` (`srt-input-unavailable`), the engine's
  existing `cerastream.params.invalid` reason for a `change-config` to a stream
  whose SRT input has no video.
- `start` accepts `source_orientation` (`landscape`, `portrait`,
  `sourceOrientationSchema`), positional Start element 15, sent only when the
  running engine lists `SOURCE_ORIENTATION_FEATURE` (`source-orientation`). It
  picks how the selected USB camera captures and never sets the output shape or
  size. `change-config` never carries it.
- New `cerastream.params.invalid` reason `SOURCE_ORIENTATION_UNAVAILABLE` (also a
  `preview-error` reason of the idle preview), read through the new
  `CerastreamRpcError.reason()` accessor.

## schema 0.35.0

- `start` and `change-config` accept `picture_shape` (`widescreen`, `vertical`,
  `match-feed`, `pictureShapeSchema`), sent only when the running engine lists
  `PICTURE_SHAPE_FEATURE` (`picture-shape`). Naming it locks the encoded size for
  the whole stream; `resolution` still picks the camera mode.
- `start` accepts `locked_size` (`"WxH"`) for a restore; `change-config` does not.
  The Start reply, a `change-config` result and a settled change receipt carry
  `locked_size` only for a stream that named a shape.
- `active_encode.picture_shape` and `active_encode.tier` report the running shape
  and the smallest tier that holds `resolution` (`1080p` for `1080x1920`). Both
  are open strings.
- New `cerastream.params.invalid` reasons: `SHAPE_UNSUPPORTED_WITH_COMPOSITION`
  (vertical or match the feed with a two-camera layout) and `NO_PICTURE_TO_MATCH`.

## schema 0.34.0

- Optional Prepare fence (`PREPARE_START_FENCE_FEATURE`, `prepare-start-fence`): an
  engine that lists it with `attempt-scoped-start` returns a `prepare_handle` from
  `get-capabilities`. `prepareStart()` sends that handle once per socket. If the reply is
  lost, `fencePrepare()` on a fresh socket to the same engine instance retires the
  reservation. A receipt doesn't stop a stream or prove Idle.
- A null handle can't prepare a Start. A malformed handle rejects `getCapabilities()`, and
  the newest read also rejects contradictory offers. The client doesn't fall back to an
  unscoped Start.
- Starting a capabilities read withdraws permission to prepare until it succeeds. When
  reads overlap, an older reply still answers its caller but can't restore permission.
- Older engines keep their requests: scoped engines without the fence still get
  `prepare-start` without params, and unscoped Start is unchanged. Without a fence, a lost
  Prepare reply leaves no attempt ID to cancel.
- `start()` and `prepareStart()` accept an optional synchronous write gate
  (`StartWriteGate`, `PrepareWriteGate`) that can refuse just before the write.
- New exports: `prepareHandleSchema`, `prepareStartParamsSchema`,
  `fencePrepareParamsSchema`, `fencePrepareResultSchema` and their types.

## schema 0.33.0

- `active_encode.capture.network_auto_resume` is present only while the program
  is on standby for a network input. `true` (SRT): the engine rebuilds the input
  and returns by itself, so never ask for Stop and Start. `false` (RTMP): the
  input has ended until the next Start. Absent: no network standby, or an older
  engine.
- SRT sessions report `active_encode.capture` while they run, with `state`
  `normal` or `standby`.
- A `change-config` while the SRT input has no video is refused with
  `cerastream.params.invalid` and `data.reason: "srt-input-unavailable"`.

## [2026.12.3] - schema 0.32.0 (unreleased)

- `video_passthrough` accepts `"on"`, and `get-capabilities.features` lists
  `VIDEO_PASSTHROUGH_ON_FEATURE` (`video-passthrough-on`) on engines that honor
  it. Only `"on"` sends a camera's own stream untouched, and only with a fixed
  bitrate; the camera then sets the bitrate. Send it only when the operator
  turned passthrough on and the engine lists the feature.
- `"auto"`, `"force"` and `"off"` always re-encode, as every released engine
  did, and no value fails a Start any more. A camera that cannot pass through
  re-encodes and `active_encode.route_reason` says why.
- New route reason `camera-close-slow` in `ROUTE_REASONS`: the camera did not
  confirm its close in time after the passthrough check, so the stream
  re-encodes.

## [2026.12.2] - schema 0.31.0 (published 2026-12-11)

- When all 32 change receipt slots are occupied, the engine rejects a
  `change-config` request with `receipt: true` and returns
  `cerastream.state.change_receipt_capacity` (`-32011`). Start reservation
  exhaustion still uses `cerastream.state.attempt_capacity` (`-32009`).
  Match `data.reason: "change-receipt-capacity"` to recognize a full change
  receipt table on both schema 0.30.0 and 0.31.0 engines.

## [2026.12.1] - schema 0.30.0 (published 2026-12-11)

- Change receipts (`change-receipt`): a `change-config` with `receipt: true`,
  `stream_id` and `attempt_id` keeps its one terminal under
  `{instance_id, stream_id, attempt_id}`. `getChangeReceipt()` reads it while
  Idle or on a later stream and `ackChangeReceipt()` retires it. Only `settled`
  is a verdict. A full table (32) refuses with
  `cerastream.state.attempt_capacity` and `data.reason`
  `change-receipt-capacity`. Receipts do not survive an engine restart.
- A stream rebuild or its rollback keeps the applied bitrate bounds, failover
  rate policy, A/V delay, and the mix gain, mute and delay of retained legs.
  Rollback still restores the proven picture and its audio bindings. Refused or
  source-fixed bitrate requests and echoed-only `reload-config` fields do not
  change what a rebuild uses. A live write acknowledged after Apply begins wins,
  even when it repeats the previous value. In a `live_only` reload, the signed
  A/V delay takes precedence over the unsigned field; an unscoped reload echoes
  the signed field without applying or saving it. This is engine behavior: the
  TypeScript API and the wire schema are unchanged.

## [2026.12.0] - schema 0.30.0 (published 2026-12-08)

- A targeted Stop of any cause cuts into an in-flight Start, Apply or live layout
  write; a capture recovery still yields only to an operator Stop. `change-config`
  accepts `stream_id` and echoes the caller's `attempt_id` in replies and events.
  Targeted `stop` accepts `discard_change` to restore the last accepted preview.
- A `change-config` that a targeted Stop cuts into after `applying` publishes
  its one `config-change` terminal, `rollback_failed` with reason `stopped`, in
  the section that accepts the Stop, before that Stop's `stopping` edge; its
  reply carries the same `stopped`. That event never proves native release: wait
  for the Stop's `released` settlement, and show no failure for reason
  `stopped`. A live composition change reads `reverted` only when nothing on the
  graph changed or every touched link and layout property was proven put back;
  otherwise it ends `rollback_failed` and the stream ends. A change whose own
  work unwinds after `applying` ends `rollback_failed` with the new reason
  `internal_error`.
- A camera whose earlier close the engine has not confirmed is not opened again
  by a capture rejoin, a live secondary swap, a passthrough GOP probe or
  `list-devices`; the swap and the probe refuse with `capture-source-unavailable`
  and cause `device_busy`. Once an operator Stop is accepted, camera recovery
  starts no further native step on that stream, and a camera lost or a capture
  error there publishes no degrade. A camera that rejoins during a live layout
  change is attached with the current rectangle and opacity. Each recovery pass
  asks again for a close a camera refused, so a camera whose close lands later
  rejoins without a Stop, and a rejoin to a held camera reads `device_busy`. A
  Stop never reads `released` while such a close is unconfirmed: a close that
  returns without reaching NULL ends the stream `quarantined`, and one that never
  returns leaves the Stop answering `cerastream.state.stop_retiring`. Camera work
  still yields only to an operator Stop.
- The engine holds event lines on a connection until an owed Stop reply has
  started, closes a connection that makes no write progress for 5 s while a Stop
  reply is owed (the Stop still completes), and closes an authority subscription
  that lagged past an `error` or `config-change` frame: reconnect and reconcile
  from a fresh snapshot.
- A `start`, `stop` or `change-config` that waits for a busy audio meter or the
  device monitor no longer ties up an engine worker, so requests from other
  connections that do not need the meter are no longer delayed.
- `hello` reports an optional process UUID (`instance_id`).
- After a service restart, `hello.previous_stream` can report the last recorded
  Stop cause and its actual outcome, without delaying Stop or service readiness.
- Engines advertising `lifecycle-authority` (`LIFECYCLE_AUTHORITY_FEATURE`) add
  `stream_id`, `vacant`, `stop_cause` and `last_end` to lifecycle `status`
  frames, accept `subscribe-events` `authority: true`, a targeted
  `stop({attempt_id, cause})` replying `{state, attempt_id, outcome}`, and
  `reload-config` `live_only` with `stream_id` replying `live`. Without these
  parameters replies, frames and status `seq` numbering are unchanged. An
  `authority` subscription keeps that mode across the client's opt-in
  auto-reconnect.
  `client.stop()` rejects a targeted
  reply for another identity. The unreleased `stop-settlement` method,
  `client.stopSettlement()` and `STOP_SETTLEMENT_FEATURE` are removed before
  release; `status.stop_settlement` is unchanged.
- Authority snapshots can carry optional `active_encode` sampled with the
  snapshot's live `stream_id`, including the frame counter and liveness.
  Authority hides provisional encode during Apply and internal recovery;
  ordinary status delivery is unchanged.
- Authority status edges and snapshots carry optional `capture_transition_active`,
  ordered with the current stream identity through internal capture recovery.
- `subscribeEvents(params, handler, { onDisconnect })` reports, once per closure,
  that the subscription's connection closed, even when nothing else is in flight.
  It runs after the events already received and before any reconnect attempt.
  Failed attempts don't repeat it. After a successful auto-reconnect a `snapshot`
  subscription's next `status` is the fresh snapshot; a client without
  `autoReconnect` must connect and subscribe again. Library-only and optional: the
  wire schema stays 0.30.0.
- With or without that callback, events reach a subscription only from the
  connection that acknowledged it, and an invalid acknowledgement, including an
  invalid JSON-RPC envelope, does not count. On reconnect it is a failed attempt. A
  `subscribeEvents` call made while a reconnected socket is being restored joins
  that restore or follows it, instead of racing it. Reconnection continues when an
  event handler throws on the replacement snapshot, and `client.close()` while a
  reconnect opens its socket no longer leaves it connected.
- A `subscribeEvents` request that includes `status` and times out, or gets anything
  but a valid result-only or error-only reply, now rejects with code `lost` (a timeout
  is its `cause`, where it used to be the error) and discards the connection, as the
  engine may have changed its topics and status mode. Calls in flight reject with
  `lost`, and auto-reconnect connects again. A failed restore discards its connection
  the same way. Closing a connection cancels a scoped Start that is prepared or still
  starting on it, even one whose call already timed out.
- `CerastreamConnectionError.discardReason` (`SocketDiscardReason`: `timeout`,
  `unusable-reply` or `failed-restore`) is set when the client closed the connection
  itself, on rejections and on `onDisconnect`, and `undefined` when the engine or the
  transport ended it. An unusable reply to a subscribe without `status` keeps the
  connection: its `lost` error has no `discardReason` and a `CerastreamProtocolError`
  (`method`) as `cause`.
- A second `subscribeEvents` on one client no longer silences the first: it asks for
  both topic sets. A status mode other than the one the connection already has, and
  `authority` without a status `snapshot`, are refused before the request with the
  engine's own `cerastream.params.invalid` error.
- A failed or timed-out initial `hello`, including a fatal framing error,
  closes the opened socket without replacing the original connection error.

## [2026.11.7] - schema 0.28.0 (published 2026-11-29)

- Ordinary Stop can report `cerastream.state.stop_retiring` with the committed
  Start attempt ID rather than failing while release is still pending.
  `status.stop_settlement` correlates terminal release or quarantine, including
  on late subscription snapshots. `cerastream-ipc/1` and the Idle success
  response are unchanged.

## [2026.11.6] - schema 0.27.0 (published 2026-11-26)

- Add `check-mic-routes` and `client.checkMicRoutes()` to check the exact
  prospective local microphone legs without opening capture, reserving Start,
  or changing the selection. Admission returns an ordered batch of opaque
  proofs for a qualified route. Verification requires the same batch; a
  non-proof result never supplies an alternative selector.
- Add attempt-scoped `start-verified`. The client sends this method when
  `client.start()` includes `mic_route_proofs` for an attempt prepared on the
  same socket. Both new calls require a matching JSON-RPC reply on that socket.
  The engine rechecks the binding at preflight and at the single or mixed
  program source's open. ALSA uses the package-owned private UCM profile;
  PipeWire pins the node serial and disallows fallback, moves and reconnects.
  A changed or missing binding refuses the launch rather than picking another
  microphone. Failed opens stay owned by the original Start attempt through
  teardown.
- Export `MIC_ROUTE_CHECK_FEATURE` (`mic-route-check`). Require the running
  engine to advertise it on the Start connection. No receiver is qualified, so
  the capability remains inert. The schema version, protocol major, frozen
  V1 method set and all 67 legacy fixture files are unchanged; microphone
  checks add their own conformance cases.

## [2026.11.5] - schema 0.27.0 (published 2026-11-26)

- Add `set-meter-targets` and `client.setMeterTargets()` to replace the idle
  meter target list. Each target has an `input_id`, capture `device` and
  optional `backend`. An empty list clears the targets and leaves the single
  `reload-config.audio.meter_device` preference in effect.
  `audio-level.input_states` optionally reports every target's state by
  `input_id`, even without a level reading. `inputs` still contains only
  targets with readings, and `no_signal` is a per-target state, never a new
  event-level `reason`.
- Add optional `switch-audio.input_id` to rebind that running mix leg to
  `audio_input_id`, including the reserved `silence` value. The leg keeps its
  identity, gain, mute, delay and tracks. The reply reports the leg in
  `active_audio_input` and its new device in `bound_device`. Omitting
  `input_id` keeps the existing switch behavior. The bindings expose
  `client.switchAudio()`.
- Start's `audio.inputs[]` accepts optional `device` for the `source` leg (a
  capture id or `embedded`) and `silent: true` for the `silent-source` leg (no
  device lookup). Export `AUDIO_SOURCE_INPUT_ID`,
  `AUDIO_SILENT_SOURCE_INPUT_ID` and `AUDIO_SILENCE_INPUT_ID`.
- The Start result and streaming `status` can report `session_seq` and
  `audio_launch` (`none`, `silence`, `single` or `mix`). On a `single` launch,
  `audio_device` is the device or `embedded` fixed at Start, and
  `audio_silenced` says whether the silence leg is selected. Missing fields are
  unknown. `get-audio-mix` and `client.getAudioMix()` read the running mix's
  `session_seq` and applied inputs; mix-state entries can now report
  `bound_device` and running `tracks`.
- Export `AUDIO_IDLE_INPUT_METERS_FEATURE` (`audio-idle-input-meters`) and
  `AUDIO_MIX_SOURCE_FOLLOW_FEATURE` (`audio-mix-source-follow`). Check the
  running engine's capabilities before using either one. Installing the
  bindings does not update the engine.
- Every new field on an existing payload is optional, so a 0.26.0 reader
  ignores it and keeps the event or reply.

## [2026.11.4] - schema 0.26.0 (published 2026-11-24)

- Opt into one current lifecycle `status` with `subscribe-events.snapshot: true`.
  A supporting engine advertises `status-snapshot` and sends `snapshot: true`
  before subsequent live events, even when the engine is freshly Idle.
  Scoped Starting, Streaming and Stopping snapshots preserve `attempt_id`;
  Idle and unscoped status omit it. Existing subscriptions do not opt in.

## [2026.11.3] — 2026-11-24 — schema 0.25.0 (published 2026-11-24)

- Prepare one attempt on the launch socket, submit the optional
  `start.attempt_id`, and cancel only that attempt, even after a lost reply.
  Export the capability token, preparation and cancellation types, and typed
  ownership errors. Legacy Start requests, named or positional, are accepted
  as before; an explicit `attempt_id: null` is rejected with `-32602`.
- Correlate committed Streaming status with the launch ID. A successful Cancel
  confirms release for that attempt, not whole-device Idle.
- A prepared attempt belongs to its socket: closing that socket before commit
  cancels the attempt and frees its reservation. A committed stream survives
  the socket closing, as legacy streams do.
- Status events are cleaner for every client: a deliberate Stop publishes
  exactly one Idle, after native release (previously two), and a
  `change-config` rebuild no longer publishes a transient Idle.

## [2026.11.2] — 2026-11-16 — schema 0.24.0 (published 2026-11-16)

- Accept explicit null for `change-config.input_mode` and `input_id`; omission
  still retains each live value and concrete values replace it. START is unchanged.
- Export `CAPTURE_SELECTION_CLEAR_FEATURE = "capture-selection-clear"` and require
  its presence in the running engine's capabilities before sending either clear.
  A mode clear delegates to existing destination defaults, without pinning a family.
- Schema `0.24.0` and its generated IPC fixtures are already committed.
  Published to npm on 2026-11-16 as a fresh version; `2026.11.1` remains immutable
  with schema `0.23.0`. Installing it doesn't upgrade the device engine; the engine
  release that implements the clears is separate.

## [2026.11.1] — 2026-11-13 — schema 0.23.0 (published 2026-11-14)

- Carry optional audio input configs with per-input gain, mute, delay and track
  routing, audio mix capability bounds, and per-input `audio-level.inputs`.
  Export the audio input, track and level types and their Zod schemas.
- Add `set-audio-mix` params/results and `client.setAudioMix()` for live input
  gain, mute and delay; track assignments remain start-time configuration.
- Carry the additional `custom` layout and optional `composition.rect` frame
  fractions, preserving all six existing preset nicks.
- Export `AUDIO_MIX_FEATURE = "audio-mix"` and
  `COMPOSITION_GEOMETRY_FEATURE = "composition-geometry"` in the mirrored
  `ENGINE_FEATURES` catalog, with the shared mix limits and rectangle minimum.
  Consumers negotiate support from the running engine's capabilities.
- Schema `0.23.0` and its generated IPC fixtures are already committed.
  Published to npm on 2026-11-14.

## [2026.11.0] — 2026-11-12 — schema 0.22.0 (published 2026-11-13)

- Add optional `encoder.default_codec` and `active_encode.route_reason` as open
  strings, with the known `ROUTE_REASONS` catalog exported from the package.
  Legacy payloads remain valid and future codec/reason tokens remain readable.
- Advance both schema constants to `0.22.0` and regenerate Rust IPC fixtures.
  Published to npm on 2026-11-13.

## [2026.9.8] — 2026-09-17 — schema 0.18.0

- Preserve explicit `composition: null` in `changeConfigParamsSchema` and its
  exported `ChangeConfigParams` type. Null disables composition transactionally;
  omission preserves it, and an object updates it. Existing object requests are
  unchanged. The cross-language schema-version constant remains 0.18.0.
- Requires the engine correction merged in PR #170, including the switching
  allocation-router cadence fix. This package contains the control contract,
  not a Rust engine binary; installing it does not update the device engine.
- Publish `bindings-v2026.9.8` and verify the registry artifact before merging
  consumers. Published 2026.9.7 predates PR #170 and does not accept null.

## [2026.9.7] — 2026-09-16 — schema 0.18.0

- Corrected `requestKeyframeResultSchema.applied` from literal `true` to a
  boolean, matching the Rust result. `client.requestKeyframe()` now preserves
  encoder refusal (`applied:false`) rather than throwing a validation error.
- Acceptance reports delivery into the encoder's src pad, not synchronous IDR
  production. No field, method or protocol version changed. Older bindings
  reject refusal replies; consumers must upgrade to this published package.
- Paired with engine `2026.9.4`, which also carries the canonical
  `gstreamer1.0-libuvcsrc` dependency correction.

## [2026.9.6] — 2026-09-14 — schema 0.18.0

- Added `list-switch-targets` and `client.listSwitchTargets()` returning
  `{session_id?, active_input?, switch_targets: [{input_id, kind}]}`. Kind is
  `capture`, `synthetic`, or `network`; the ids address existing `switch-input`.
- Added optional `activeEncodeSchema.switch_targets` with the same producer-owned
  `SessionSwitchTarget` type. Absence is unknown/legacy, empty is an explicit
  denial; passthrough/composition do not offer synthetic targets.
- Exported the complete `session-switch` schema/type module. Rust/TS constants and
  generated conformance fixtures advance together. No existing field changed.
- Promoted the unpublished `2026.9.6-rc.0` staging marker to a distinct stable
  version. Package `2026.9.5` remains schema `0.17.0`; do not consume via links.
- Paired with engine `2026.9.3`. This is not U6 qualification: the muxed-VUI
  assertion for synthetic B's `2:4:7:1` is unproven and U6 remains **0/10**.

## Schema 0.17.0 (package 2026.9.5)

- HDMI-RX capture causes: `unsupported-format` (including NV24),
  `interlaced-unsupported`, and `source-changed` on the existing start-error and
  runtime capture-error surfaces. The latter signals bounded renegotiation.

- Added the additive `hdmirx.setEdidProfile` method (`edidProfileSchema`,
  `setEdidProfileParamsSchema`, `edidSettleOutcomeSchema`,
  `setEdidProfileResultSchema`) and `client.setEdidProfile()`.
- The result carries the committed `profile`, the `previous` one it replaced, the
  `settle` outcome, and the `list-devices` projection re-read only after the link
  settles — never the pre-switch mode list.
- `applied` is `z.literal(true)`: a refused or rolled-back attempt is an RPC error,
  not a negative result. Both liveness refusals — the engine's own pre-check and the
  driver's `-EBUSY` — arrive as one `cerastream.params.invalid` prefixed
  `capture-active`, so a client branches on one class rather than two.

Kept out of `V1_METHODS` / `requestSchemas`, like `get-capabilities` before it.

## Published in 2026.9.4 — schema 0.16.0

- Added `request-keyframe` schemas and `client.requestKeyframe()`.
- Added optional `get-capabilities.pixel_paths = "silicon-only"` and the
  `decoder-unavailable` / `software-pixel-path-rejected` capture causes.
- Added the optional per-codec `get-capabilities.encoders[]` ladder with explicit
  resolution, framerate, raw-format, and 4K60 qualification-gate truth.
- Added typed `codec-unsupported` and `input-format-unsupported` ParamsInvalid
  refusals that name the rejected codec or format.

## [2026.9.3] — 2026-09-04 — schema 0.14.0

- Added optional `start.composition` with a secondary input id, one of the six
  `rgacompositor` PiP/PbP layout nicks, and optional bounded alpha.
- Added the same complete composition object to `change-config` for live layout,
  alpha, and secondary-input changes.
- Added the conditional `composition` feature token and typed
  `composition-unsupported` / `secondary-unavailable` capture causes.

The new object remains absent for switching sessions. Consumers must gate it on
the token emitted by the engine, not on the bindings catalog constant.

## [2026.9.2] — 2026-09-04 — schema 0.13.0

- Added optional `get-capabilities.platform.converter` with the typed values
  `"librga"`, `"v4l2-rga2"`, and `"none"`.
- Added `"no_silicon_converter"` to the typed capture-probe cause vocabulary.

Both additions complete the already-staged schema 0.13.0 line and are additive:
older consumers strip the field/cause detail without losing the enclosing response.

## [2026.9.1] — 2026-09-01 — schema 0.13.0

- Added optional `start.audio.backend` (`"alsa" | "pipewire"`) as a per-session
  override; absence delegates to persisted engine config.
- Added optional `reload-config.audio.backend` and
  `reload-config` result `applies: "next-session"`.
- Added optional `get-capabilities.audio_backends` with factory-derived
  `supported` values and the effective `active` backend.

All fields are additive. The typed unavailable-backend failure remains fail-closed;
the engine never substitutes ALSA for an unavailable PipeWire selection.

## [2026.7.6] — 2026-08-09

The live-preview encoder contract. `SCHEMA_VERSION` stays **`0.11.0`** — every field
below is additive-optional, so 2026.7.5 bytes still decode and a 2026.7.5 consumer
field-ignores the new keys. `V1_METHODS` stays at eight, `EVENT_TOPICS` stays at nine,
and every prior export is frozen.

The engine can now encode the preview branch on hardware instead of software
`x264enc`, on a board that publishes a preview-encoder capability. That is three
separate facts for a consumer — _can this board do it_, _what did the running session
actually build_, and _what did the operator ask for_ — and they are carried on three
different channels chosen by **lifetime**, never conflated into one identity field.

### Added — `previewAvailabilitySchema.preview_hw_capability` (optional `boolean`)

On `get-capabilities`, under `preview`. A **platform** fact with a process lifetime:
true whether or not a session exists, so a UI can decide whether to offer the toggle
while the device is idle. A status-only capability would be invisible until a stream
was already running.

Render the toggle on `=== true` and on nothing else. `false` (a board that publishes
no preview encoder) and `undefined` (a pre-2026.7.6 engine that stated no capability)
both hide it, but they are **not the same fact** and must not be normalized into one
boolean.

### Added — `statusEventSchema.preview_encoder_realized` (optional object)

```ts
{
  selected_element?: string;   // what the platform's descriptor publishes
  realized_element: string;    // what is actually in the graph
  mode: "software" | "hardware";
  fallback_reason?: { code: "factory-missing" }
                  | { code: "property-failure"; property: string };
}
```

A **session** fact, read from the resolution recorded when that session's graph was
built — a mid-stream config write must not make live status claim an encoder the
running graph does not have. It is a sibling of `active_encode`, not nested inside it:
preview and egress are different graph branches and are independently absent, and the
whole field is absent when no preview branch is spliced.

Read the two element names as a pair — that pairing is the informational content:

| `selected_element` | `realized_element` | `mode`   | `fallback_reason`               | Means                                      |
| ------------------ | ------------------ | -------- | ------------------------------- | ------------------------------------------ |
| absent             | `x264enc`          | software | absent                          | board publishes no preview encoder         |
| `<hw>`             | `x264enc`          | software | absent                          | operator chose software on a capable board |
| `<hw>`             | `<hw>`             | hardware | absent                          | hardware asked for, hardware delivered     |
| `<hw>`             | `x264enc`          | software | `factory-missing`               | the plugin is not in this image            |
| `<hw>`             | `x264enc`          | software | `property-failure` + `property` | the plugin rejected a declared property    |

`fallback_reason` is a tagged union keyed on `code` and is **absent whenever nothing
fell back** — there is no `{code:"none"}` sentinel. `property-failure` always names
the property, because that is the entire difference between "hardware preview is
broken" and "this image's encoder plugin does not take `rc-mode`".

### Added — `reloadConfigParamsSchema.preview_encode` (optional `"software" | "hardware"`)

The request half, and an **input** only — there is no requested-mode field on any
report. Absent ⇒ unchanged. It rides `reload-config`, never `change-config`: the
preview encoder is fixed when the session graph is built, so `change-config` would
restart a live stream to change a preview setting. **It applies to the next stream
session**, and operator-facing helper text must say exactly that.

### The rule a consumer must not break

`preview_encoder_realized` absent ≠ `mode: "software"` ≠
`preview_hw_capability: false` ≠ `preview_hw_capability` absent. Four readings, four
meanings — unknown / a branch encoding in software / a board with no preview encoder /
a legacy engine that never stated a capability. Defaulting any one into another either
hides a working toggle or offers one the board cannot honour. Pinned by
`absent_is_not_software_and_software_is_not_missing_capability` in the parity suite.

### Scope

Live branch only. The idle preview pipeline stays software; wiring it needs a
release-on-stream-start lease handshake so the idle path cannot hold a board's one
spare encode session when a stream starts. Not in this release.

## [2026.7.5] — 2026-07-31

The single sanctioned publish for the device-platform wave-4 effort. `SCHEMA_VERSION`
`0.10.0` → `0.11.0`, carrying one coherent capability — an operator can finally pick
_which_ mode a dual-format camera runs in — plus two honesty fields that stop the UI
from having to guess at a capture fault. All additive within protocol major
`cerastream-ipc/1` (ADR-0002 §4): every prior export is frozen, `V1_METHODS` stays at
eight, `EVENT_TOPICS` stays at nine, and a consumer that sends none of the new fields
is byte-compatible with 2026.7.4.

### Added — per-device capture modes

- **`captureModeSchema`** / **`captureDeviceSchema.modes`** (optional array) — every
  startable mode family of one device, each carrying its OWN caps ladder.

  A capture device is not necessarily one format family. The DJI Osmo Pocket 3
  exposes H.264 **and** MJPEG on the same `/dev/video1` node — selection is a
  `VIDIOC_S_FMT` pixelformat choice, not a different node. The scalar `kind` can
  only name one family, so a dual-format camera was classified `uvc_h264` by
  precedence and its MJPEG ladder was **visible but impossible to start**.

  The ladders stay separate because merging them lies: on the Osmo, H.264 reaches
  4K at 60/50/48 fps while MJPEG tops out at 30, so a union would advertise 4K60
  MJPEG — a mode the device cannot deliver. `kind` is unchanged and remains the
  highest-precedence family, which is always `modes[0]`.

- **`cerastreamConfigSchema.input_mode`** and **`changeConfigParamsSchema.input_mode`**
  (optional `CaptureDeviceKind`) — the family to capture in, naming a
  `modes[].pipeline_kind`. Absent ⇒ the engine's precedence pick
  (`h265` → `h264` → `mjpeg` → `raw`). This is the only way to reach the
  non-precedence family; a family the device does not expose is a typed
  `cerastream.params.invalid`, never a silent fallback.

  Mid-stream it is a real transaction, not a rebuild: libuvc detaches `uvcvideo`,
  so the `/dev/videoN` node the MJPEG leg needs does not exist until the hold is
  released, and it returns asynchronously and possibly renumbered. The engine runs
  release → re-enumeration barrier → open, and rolls back honestly with
  `reason: mode_barrier_timeout` when the barrier expires.

- **`ENGINE_FEATURES`** gains `input-mode`, so a caller negotiates fail-closed
  rather than having an older engine silently ignore the field.

### Added — capture-fault honesty

- **`runtimeErrorEventSchema.selected`** (`boolean`, optional; absent ⇒ `false`) —
  the degraded input is the operator's OWN selection, so the stream is deliberately
  not going out on the camera they picked and will not move itself; only they can
  choose another input. A degraded _non-selected_ input is merely informational.
  The two notices already read differently, but prose is not a contract — this makes
  the distinction a field a consumer can branch on.

- **`processErrorCodeSchema`** gains `capture_unrecoverable`, with
  **`captureUnrecoverableReasonSchema`** naming why
  (`node_absent_reprobe_disabled`, `reprobe_no_reenumeration`,
  `reprobe_identity_changed`, `reprobe_node_still_absent`, `reprobe_unavailable`).

  Terminal, unlike `capture_video_error`: the device is still on the bus but the
  engine has exhausted recovery, so a UI that keeps showing "reconnecting" is
  lying to the operator. The published client's event union is closed and silently
  drops codes it does not know, so shipping the schema is what lets the engine's
  surfacing reach CeraUI at all.

## [2026.7.4] — 2026-07-28

The single sanctioned publish for the device-quality wave-3 effort, carrying three
additive batches staged in-tree across two efforts: the idle-meter device preference
(first staged 2026-07-25 under an unpublished `0.9.0`), physical device identity
(ADR-0008), and the transactional live config change (Todo 9). `SCHEMA_VERSION`
`0.8.0` → `0.10.0` — the intermediate `0.9.0` was staged in-tree and never reached
the registry, so it publishes here as part of this one bump rather than on its own.
All additive within protocol major `cerastream-ipc/1` (ADR-0002 §4): every prior
export is frozen, `V1_METHODS` stays at eight, and a consumer that never sends the
new fields nor subscribes to the new topic is byte-compatible.

### Added — physical device identity (ADR-0008)

- **`captureDeviceSchema.physical_group_id`** (`string`, optional) — which single
  PHYSICAL device a row belongs to, as `usb:<sysfs-topology-token>` (e.g.
  `usb:5-1`), so a camera and its own audio interface are provably the same piece
  of hardware. Absent on non-USB sources (HDMI-RX, onboard audio, test) and on
  legacy producers.

  **Topology only — never the serial.** Vendors ship placeholder serials identical
  on every unit (a DJI Osmo Pocket 3 reports `123456789ABCDEF`), so a serial-bearing
  key collides across identical devices. An ABSENT group never matches anything,
  not even another absent group: grouping requires `Some(a) === Some(b)`.

  It SUPPLEMENTS `stable_id`, never replaces it. Saved operator selections stay
  keyed on `stable_id`; moving a device to another port changes its group id (which
  is harmless — grouping is a same-moment relation) while cross-port selection
  continuity remains `stable_id`'s job.

- **`captureDeviceSchema.hardware_serial`** (`string`, optional) — the USB serial,
  **diagnostic only**. Carried for support triage; no consumer may match, group or
  select on it.

### Added — transactional live config change (Todo 9)

- **`changeConfigParamsSchema` / `changeConfigResultSchema`** and the
  `client.changeConfig()` method — reconfigure the LIVE session (resolution,
  framerate, codec, pipeline, source) as ONE transaction. Additive and deliberately
  outside `V1_METHODS`, like `get-capabilities` and `switch-audio`.

  Params are a **delta** of `startParamsSchema`: an absent field keeps the live
  value, and an EMPTY delta is refused with `cerastream.params.invalid` (a no-op
  that restarted the pipeline would be the worst possible outcome). `input_id` is
  part of the delta, so a **source change rides this transaction** rather than
  `switch-input`, which switches a pad and cannot renegotiate caps.

  **The promise RESOLVES on failure.** `changeConfig()` resolves for every phase the
  transaction actually reached — including `rollback_failed`. Branch on
  `result.phase`, never on whether the `await` succeeded. It rejects ONLY when the
  transaction never started (not streaming, a concurrent change, an invalid delta),
  so a caller can distinguish "nothing happened" from "something happened and here
  is what".

  **`applied` is never merely PLAYING.** A terminal `applied`/`reverted` is
  published only after the new (or restored) session reached PLAYING **and**
  recorded advancing frames within the gate deadline. The engine's declared
  worst-case transaction bound is **65 000 ms** — size caller-side deadlines from
  that, not from the client's default per-request timeout.

- **`configChangePhaseSchema`** (`applying | applied | reverted | rollback_failed`)
  and **`REASON_TEARDOWN_TIMEOUT`**, the distinct `reason` marking a terminal
  supervisor escalation (the engine could not prove the old session released its
  capture devices, so it refuses to build a second one that would race it).

- **`configChangeEventSchema`** — the additive 9th `EVENT_TOPICS` entry,
  `config-change`. Exactly one `applying` at entry, then exactly ONE terminal phase
  for the same `attempt_id`, which the RPC result also echoes so a caller that
  missed an event can still correlate.

  `streamStateSchema` is UNCHANGED: a config change is a transaction over the live
  stream, not a new stream state.

### Added — idle audio-meter device preference (first staged 2026-07-25)

- **`reloadConfigParamsSchema.audio.meter_device`** (`string | null`, optional) — the
  ALSA capture device the operator selected in the audio-source picker, which the
  engine's ALWAYS-ON idle level meter should prefer. `reload-config` is the carrier
  because it is the only audio-bearing method that works while IDLE (`switch-audio`
  answers `cerastream.state.not_streaming` there), which is exactly when the idle
  meter runs. Echoed verbatim on `reloadConfigResultSchema.applied`.

  **Three wire states, and they are NOT interchangeable:** the key ABSENT leaves the
  engine's current preference untouched (so a delay-only reload never clears it),
  an explicit `null` restores the engine's own delivery-based auto-pick ("Auto" in
  the picker), and a `"hw:CARD=…"` string prefers that card.

  It is a PREFERENCE, not a pin. The engine only moves the named card to the head of
  its candidate list; the delivery-confirmation demotion (a card that holds the ALSA
  handle for 2 s without clocking a sample yields to the next candidate) is unchanged,
  so selecting a powered-off receiver still ends with a working meter rather than a
  permanently dead one. See ADR-0007 §11.

## [2026.7.3] — 2026-07-22

The single sanctioned publish for the device-quality effort, carrying three additive
batches staged in-tree across the effort — Todo 20 (device naming/identity), Todo 21
(the `audio-level` event topic, ADR-0007), and Todo 30 (classified connect-error
codes). All additive within protocol major `cerastream-ipc/1` (ADR-0002 §4); every
prior export stays frozen and every prior consumer stays wire-compatible. This is the
one wire-schema bump: `SCHEMA_VERSION` `0.7.0` → `0.8.0`, in lockstep across the Rust
engine, the TS bindings, and the conformance fixtures. See the per-batch `### Added`
sections below.

## Published in 2026.7.3 — additive `audio-level` event topic (ADR-0007, Todo 21)

Additive-only within protocol major `cerastream-ipc/1` (ADR-0002 §4); pinned
cross-language with the Rust engine and the conformance fixtures. Legacy producers
and all prior consumers stay wire-compatible (a new topic a subscriber that omits it
never receives; every level field is optional).

### Added

- **`audioLevelEventSchema`** (topic `"audio-level"`, the additive 8th `EVENT_TOPICS`
  entry) — the always-on audio level meter (ADR-0007). A real per-channel level from
  the idle `sidecar` or the `streaming` audio leg: `source: { identity?, owner }`,
  `channels`, `rms_db[]`, `peak_db[]` (dBFS, `<= 0`; digital silence is the `floor_db`
  = `-1e6` sentinel). OR an `unavailable: true` + `reason` (`"device_busy" |
  "no_device" | "mode_none" | "handoff"`) marker for a lease handoff gap or a
  degenerate `audio.mode` — never a fabricated silence level. `source.identity` reuses
  Todo 20's `stable_id`. Independent of the preview-scoped `audio-level` WS frame.

## Published in 2026.7.3 — additive `product_name` / `transport` / `stable_id` on `captureDeviceSchema` (Todo 20)

Additive-only within protocol major `cerastream-ipc/1` (ADR-0002 §4); pinned
cross-language with the Rust engine and the conformance fixtures. Legacy producers
and all prior consumers stay wire-compatible (every field is optional + omitted when
absent).

### Added — classified connect-error codes (Todo 30)

- **`CerastreamConnectionError.code`** (`CerastreamConnectErrorCode` ∈
  `absent | refused | unreachable | lost | closed`) + the
  `CERASTREAM_CONNECT_ERROR_CODES` const. Additive: `code` is an optional ctor arg
  (default `"unreachable"`) so existing `new CerastreamConnectionError(msg, cause)`
  sites compile unchanged. Lets CeraUI's start-failure taxonomy distinguish an absent
  socket (engine not up) from a refused/lost/closed connection without string-matching.

### Added

- **`deviceTransportSchema`** (`z.enum(["usb","hdmi","bluetooth","onboard"])`) — how a
  capture device is physically attached. Distinct from `captureDeviceKind`: an
  HDMI-to-USB dongle is `kind: "uvc_h264"` but `transport: "usb"`, while the SoC's
  dedicated HDMI-RX port is `transport: "hdmi"`.
- **`captureDeviceSchema.product_name`** (`z.string().optional()`) — the real product
  name (ALSA card / long card name, or the video display name), de-duplicated with a
  `#N` suffix when two enumerated devices share a raw name (ordered by `stable_id`,
  never by enumeration order). Absent when no name better than the generic
  `display_name` is available; the consumer keeps `display_name` as the fallback.
- **`captureDeviceSchema.transport`** (`deviceTransportSchema.optional()`) — the
  transport tag CeraUI renders beside the product name (`RØDE NT-USB · USB`).
- **`captureDeviceSchema.stable_id`** (`z.string().optional()`) — a reboot-stable
  hardware identity (`usb:<vid>:<pid>[:serial|@port]`, or a `serial:`/`card:`/`port:`
  fallback), distinct from the reorder-fragile `input_id`/`device_path`. A saved
  selection binds to this so a replug/reboot renumber never swaps devices.

## Published in 2026.7.1 — additive `alsa_card_id` on `captureDeviceSchema` + `input_codec` on `activeEncodeSchema`

Additive-only within protocol major `cerastream-ipc/1` (ADR-0002 §4); pinned
cross-language with the Rust engine and the conformance fixtures. Legacy producers
and all `0.4.0` consumers stay wire-compatible (both fields are optional + omitted
when absent).

### Added

- **`captureDeviceSchema.alsa_card_id`** (`z.string().optional()`) — the ALSA card
  id, populated for `media_class: "audio"` devices ONLY. ALSA-provider records
  carry it directly in `alsa.id`; PipeWire Node records resolve their numeric
  `alsa.card` / `api.alsa.pcm.card` through `/proc/asound/cards` because Node
  `alsa.id` is the PCM id, not the parent card id.
  Absent on video devices and on legacy producers. Rides both the `list-devices`
  result and the `device` hotplug event. Distinct from `display_name`, which is
  GStreamer's generic `device.display_name()` and whose accuracy as a card name is
  unverified on ALSA monitors (see `docs/adr/schema.md` §6 provenance note).
- **`activeEncodeSchema.input_codec`** (`z.string().optional()`) — the incoming
  PRE-DECODE codec token of the source feeding the encode (`"h264"`/`"h265"`/
  `"mjpeg"`). Populated for a compressed capture (static input-kind mapping) or a
  network leg (RTMP demuxed pad; SRT captured pre-decode via decodebin's
  `autoplug-continue`, never the raw pad). Absent for a raw capture or before a
  network leg's caps resolve. Distinct from `decoder` (the runtime decode _element_
  name); the two coexist. Rides the `status` event's `active_encode`.

## Published in 2026.6.2 — wire-schema `0.3.0-stub` (shipped as `0.3.0`)

Additive wire-schema MINOR bump (`SCHEMA_VERSION` `0.2.0-stub` → `0.3.0-stub`),
pinned cross-language with the Rust engine and the conformance fixtures. Fully
backward-compatible within protocol major `cerastream-ipc/1` (ADR-0002 §4).

### Added

- **`switch-audio` method** — the audio mirror of `switch-input`:
  `switchAudioParamsSchema` / `SwitchAudioParams` (`audio_input_id`, optional
  `mode`) + `switchAudioResultSchema` / `SwitchAudioResult` (`active_audio_input`,
  `mode`). Drives the live audio `fallbackswitch`. Additive standalone schema kept
  **out** of the frozen eight-method `V1_METHODS` / `requestSchemas` (like
  `get-capabilities`), so the contract-count guard stays at eight.
- **`switch` event `media_class`** — additive optional field (`"video" | "audio"`).
  `switch-audio` sets it to `"audio"`; legacy video-only emitters omit it.
- **Tier-1 error code `cerastream.audio.device_not_found`** (numeric `-32006`) — a
  **distinct** code for an unknown `switch-audio` audio id, never the video
  `cerastream.device.not_found`. The frozen Tier-1 enum grows from eight to nine
  (additive only).

## [2026.6.0-rc.1] — 2026-06-11

Full IPC client implementation (plan Task 31). The frozen v0.1.0-stub schema is
unchanged; this release adds the **runtime client + transport** behind it and the
**npm publish pipeline**. First publish is a release candidate (`next` dist-tag)
pending the CeraUI cutover (Task 32).

### Added

- **Bun-native IPC client** (`client.ts`): `connect()` opens the control UDS, runs
  the mandatory `hello` handshake, and returns a `CerastreamClient` driving all
  eight v1 methods plus a typed event stream. Each request validates its params
  and result against the frozen Zod contract, so TS and the engine agree over the
  same bytes in both directions.
- **NDJSON/UDS transport** (`transport.ts`, internal): newline framing with the
  1 MiB per-line cap (mirrors the Rust `LinesCodecError::MaxLineLengthExceeded`),
  Bun-native sockets, zero node-gyp/native deps.
- **Auto-reconnect** (`ConnectOptions.autoReconnect`): capped exponential backoff,
  re-handshake, and re-subscribe of the active topic union on a dropped socket
  (ADR-0002 §6).
- **Typed event subscriptions** (`subscribeEvents`): per-topic dispatch over the
  discriminated `eventParamsSchema`; `Subscription.close()` is idempotent.
- **Path/exec helpers** (`paths.ts`): `resolveIpcDir` (override → `CERASTREAM_IPC_DIR`
  → default), `controlSocketPath`, `previewSocketPath`, `getCerastreamExec`.
- **Config helpers** (`config.ts`): `writeCerastreamConfig`, `readCerastreamConfig`,
  `serializeCerastreamConfig`, `migrateCerastreamConfig` — the unified config IS the
  `start` params, so stored profile and wire shape cannot drift.
- **Error classes** (`errors.ts`): `CerastreamRpcError` (numeric + string
  `data.code`), `CerastreamConnectionError`, `CerastreamTimeoutError`.
- **npm publish pipeline**: tag-driven `publish-bindings.yml` (build + test + live
  engine + tarball guard + `npm publish --provenance`, with a dry-run fallback) and
  a `bindings-live` CI job that builds the engine and runs the live E2E.

### Changed

- npm package version moved from the `0.1.0-stub` placeholder to CalVer
  `2026.6.0-rc.1` (see "Versioning" above). `SCHEMA_VERSION` is unchanged — it now
  explicitly denotes the cross-language **wire-schema** version, not the package
  release.

### Removed

- The Task 17 stub-honesty test (`tests/stub-honest.test.ts`). Its sole premise —
  every executable function throws `NotImplementedError` — was deleted when the
  transport landed. It is replaced by `tests/client-helpers.test.ts` (real
  path/config behavior + `connect` failing loud with `CerastreamConnectionError`),
  `tests/client-live.test.ts` (live-engine E2E), and
  `tests/transport-reconnect.test.ts` (reconnect/backoff). `NotImplementedError`
  remains an exported symbol (frozen surface).

## [0.1.0-stub] — 2026-06-10

Contract-first **type stub** + IPC schema (plan Task 17). This release is the
public contract every downstream task derives from — the Rust IPC server
(Task 22), the bindings implementation (Task 31), and the CeraUI cutover
(Task 32). The schema is real and frozen; the client/transport is not yet
implemented.

### Added

- **JSON-RPC 2.0 envelope schemas** (`envelope.ts`): request / response / error /
  event + the mandatory `hello` handshake.
- **Unified engine config** (`types.ts`): `cerastreamConfigSchema` — `start`
  params ARE this config, so wire shape and stored profile cannot drift.
- **The eight v1 method schemas** (`messages.ts`): `start`, `stop`,
  `reload-config`, `set-bitrate`, `switch-input`, `list-devices`,
  `subscribe-events`, `preview-session` — each with params + result Zod schemas
  and inferred types, matched byte-for-byte to `schema.md`.
- **The seven event payload schemas** (`events.ts`): `status`, `switch`,
  `device`, `bitrate`, `srt-stats`, `error`, `preview`, plus a discriminated-union
  `eventParamsSchema` and the full `cerastreamEventSchema` envelope.
- **Two-tier error codes** (`errors.ts`): Tier 1 RPC string codes (8) with numeric
  mappings; Tier 2 runtime codes (7) mapping 1:1 onto CeraUI's
  `PROCESS_ERROR_CODES`.
- **Domain types**: stream state, input mode, balancer algorithm, media class,
  preview tier, capture device, SRT stats.
- **Wire/runtime constants** (`constants.ts`): protocol version, socket paths +
  names, IPC dir + env override, 1 MiB line cap, config defaults.
- **Client surface** (`client.ts`): `CerastreamClient` interface (settled method
  surface) + `connect()` factory stub.
- **Path/exec helpers** (`paths.ts`): socket-path + engine-exec resolution stubs.
- **`NotImplementedError`**: thrown by every stub body so callers fail loud.

### Stub honesty

Every executable function (`connect` + the path/exec helpers) throws
`NotImplementedError`. No behavior is implemented — Wave-3 Rust tasks consume the
**schema**, not behavior. Enforced by `tests/stub-honest.test.ts`.

[2026.6.0-rc.1]: #2026.6.0-rc.1--2026-06-11
[0.1.0-stub]: #010-stub--2026-06-10
