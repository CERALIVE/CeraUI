<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## STREAMING RPC PROCEDURES

`streaming.switchInput` uses `session-switch.ts` admission against a fresh engine
`list-switch-targets` result while live. Synthetic session legs bypass discovery,
not admission, and never persist capture config or trigger audio follow. Only an
unsupported query uses the legacy registry path. See
[LIVE-SESSION-SWITCHING](../../../../docs/LIVE-SESSION-SWITCHING.md) for the
`@ceraui/cerastream/session-switch` contract. Targets carry `input_id`, `kind`,
and optional source-mode fields;
membership is authoritative, including explicit `[]` for passthrough/composition.
Non-membership is `SWITCH_FAILED`, not evidence of a physical unplug. The
`session-switch-adapter.test.ts` gate drives the real in-repo `@ceraui/cerastream` UDS client through
the adapter and authenticated procedure: only numeric RPC `-32601` permits
legacy discovery. Other RPC errors, transport failures and malformed replies
leave discovery, capture persistence and pending audio follow untouched.

### Engine-owned encoder ladder [EXISTS]

`@ceraui/cerastream` parses the additive `encoders[]` block before
`capabilities.ts` caches or broadcasts it. The backend performs no codec-table
reconstruction: live and cached snapshots retain the producer-owned
`EncoderCapability[]`, while the minimal cold-start floor omits it so the frontend
uses its explicitly-tested legacy platform fallback. Every consumed nested field
is listed in `producer-schema-drift.test.ts`; `producer-wire-type-shadow.test.ts`
separately rejects local `PlatformCaps`, `VideoSourceCap`, `EncoderCapability`, and
matching schema declarations.

Optional `encoder.default_codec` survives the producer parser and capabilities
projection. The status projection forwards optional `active_encode.route_reason`;
the RPC active-encode schema lives in `status.schema.ts`. Older engine snapshots
remain valid without either field.

The `streaming` router exposes these procedures:

| Procedure | Purpose |
|-----------|---------|
| `start(config)` | Launch a snapshot of saved video settings; accept the existing non-video overrides |
| `stop()` | Stop active stream |
| `setConfig(fields)` | Persist config fields **without** starting the stream (added Task 19) |
| `setBitrate({ max_br })` | Hot-adjust bitrate while streaming |
| `reloadAudioDelay({ delay_ms })` | Hot-apply and persist the engine-confirmed global audio delay |
| `getPipelines()` | List available capture sources, derived from the capability contract (`getCapabilities`) — NOT the `pipeline-sources.ts` tables directly |
| `getAudioCodecs()` | List available audio codecs |
| `getConfig()` | Return current config snapshot |

While live, `setBitrate` publishes and saves only the ceiling acknowledged by
the current engine session. An engine refusal or a `source-fixed` echo returns a
failed result without changing the saved preference. A reply cannot overwrite an
explicit preference saved while it was in flight. A queued `reload-config`
reads the ceiling at dispatch rather than replaying a value from before the
preceding live write settled. An echoed ceiling on reload does not establish
an applied value. The Live slider keeps its pending draft separate from the
shared, server-owned config snapshot.

`setConfig` writes the provided fields onto the running config (same relay/manual mutual-exclusion logic as `updateConfig`, minus DNS/pipeline validation), then calls `saveConfig` and broadcasts a `config` message. Use this for all config-only dialogs that must not start the stream.

Subscription preload selects the server and account, not a Stream ID override.
Start reads the account's current key unless a non-empty override is saved.
Older values in the override field have no origin marker and are left intact.
Managed Start rechecks the catalog owner and selected account before saving
config and again before dispatch to the engine. If the account disappears, is
disabled, or its automatically selected key changes, retry Start with the
current selection. A key-only change does not invalidate an explicit override.

On a stream with audio, Audio Settings sends only `reloadAudioDelay`. The
procedure admits one delay write at a time and checks that the same live
session still owns the receipt. After reattaching to a legacy peer, a cached
streaming snapshot can establish ownership but cannot authorize a delay
write. The current socket must report a non-snapshot producing status. A
locally confirmed Start still qualifies unless later status contradicts it.
A scoped engine must confirm `live: "applied"` with
`applied.audio.delay_ms_signed`; a legacy peer must return `applied.audio.delay_ms`.
Only a confirmed in-range value is atomically saved to `config.delay` and
broadcast. Other tabs and reconnect snapshots read that saved value. An
unconfirmed or refused write does not save; legacy negative requests are
refused unsent, and the operator must stop and save the setting for the next
Start. `SAVE_FAILED` means the engine applied the delay, but the previous saved
value was kept. On a known No Audio launch or an unconfirmed running audio
mode, `reloadAudioDelay` refuses before sending anything to the engine.
Adoption uses the engine's reported audio mode or the same-boot marker for
the exact Start UUID, never the saved input. The dialog instead labels and performs a
delay-only `setConfig` save for the next Start with audio. That save does not
follow the running delay into the restoration marker.

Save video settings before calling `start`. A Start never writes a configured
video tuple back. It resolves the saved source with its saved identity anchor
and validates the launch snapshot after admission. A later save or discovery
migration persists for the next Start. Ordinary Start and autostart read the
current bitrate when submitting to the engine adapter. Restoration submits the
recorded bitrate instead. Neither dispatch writes that bitrate back to saved
settings. A legacy saved pipeline without a source still works.
The only video write at Start is the first-start convenience: a device with no
saved routing can remember its sole camera after fresh discovery confirms the
same camera, the probe is still authoritative, and neither the launch nor the
blank selection has been superseded. Bootstrap, hotplug and signal rechecks
share the video discovery order. A late answer cannot replace a newer device
view or authorize a selection at a recycled input ID. A plug or unplug that
Start's camera probe overtakes still reaches the Source list, even when that
probe fails.

Only a confirmed launch updates the last-streamed source. It records the
routed input and stable identity carried by that attempt, including on
restoration, without changing the camera saved for the next Start.

Stop still interrupts a settings change. If a client calls Start while its
verdict is outstanding, it receives `busy` / `change_settling` and must ask
again. A queued automatic restoration checks its marker again after admission.

### Cleared settings and out-of-date pages [EXISTS]

Every `config` broadcast goes through `broadcastConfig` (`rpc/config-broadcast.ts`), never `broadcastMsg("config", ...)` (`tests/config-broadcast-guard.test.ts` fails on one): after a write that cleared keys clients were sent, it follows the unchanged `config` frame with `config_clear { keys }` (the login snapshot counts as sent). Every `saveConfig` is followed by a check (`modules/config-save-listeners.ts`): a key clients hold that the device no longer has is published in the same tick, also when the disk write fails and when the writer broadcasts nothing. A writer that SETS a value tabs show still calls `broadcastConfig` itself, synchronously after its save. Every clearable setting and writer is a row in `tests/config-clear-sites.test.ts`; a new one adds a row. `GET_CONFIG_KEYS` (`@ceraui/rpc`) equals the keys `getConfig` returns; the frontend's reconnect hydrate depends on it (`tests/config-clear.test.ts`). `start`, `setConfig`, `setSourceVisibility`, `setAudioMix`, `switchInput`, `switchAudio` and `reloadAudioDelay` are gated by the page's build: a UI socket whose page named another build than `/opt/ceralive/build-id` (or none) is refused before its input is read, so before any change or engine call, and sent the notice "This page is out of date. Reload to continue." (key `notifications.uiOutOfDate`; `msg` is the English an older bundle without the key shows). A refused `start` resolves with its own `{ success: false, is_streaming, error: "UI_OUT_OF_DATE" }` (`uiBuildStartMiddleware`), because a page reads a thrown Start as a lost reply and shows nothing; every other call throws (`uiBuildMiddleware`), because the audio pick answers a resolved `success: false` with a second, silent try. Both shapes are pinned on the page from before the check and on today's, each against the real device, in the frontend's `src/tests/harness/refused-live-writes.test.ts`. A page that signs in to a backend of its own build, or to one with no identity, has an earlier backend's notice withdrawn (`syncOutOfDateNotice`). `stop` and `setBitrate` stay open, so a stale page can always end or lower a running stream. The device-control channel and reads are never gated, nor is anything on a backend with no identity (`tests/ui-build-admission.test.ts`; `tests/ui-build-wiring.test.ts` boots the shipped entrypoint).

### Composition placement [EXISTS]

`setConfig({ composition_rect })` places the second input: the backend writes
`layout: 'custom'` and the rectangle onto its own saved composition in the
synchronous pre-mutation stretch (`resolveCompositionWrite` in
`modules/streaming/composition.ts`), and a custom `composition` without a
`rect` keeps the saved one. `setConfig({ composition_patch })` merges one or
more of `layout`, `secondary_input_id` and `alpha` onto the saved composition
the same way (a patch to `custom` takes the saved preset's rectangle).
Refusals, before any write: `composition_unsupported`,
`composition_geometry_unsupported`, `composition_rect_invalid` (also for a
rectangle beside an explicit preset layout), `composition_off` (a placement
or patch with no saved composition) and, live with `apply_now`,
`composition_running_unknown` (a placement or a patch naming no second input,
on a stream this process adopted instead of launching, checked before the
saved composition, so also when none is saved). With `apply_now`, the
composed composition is the staged change;
[composition lifecycle](../../../../docs/COMPOSITION-LIFECYCLE.md).

### Format settings [EXISTS]

`setConfig` validates optional `balancer` with `balancerAlgorithmSchema` from
`@ceraui/cerastream/types` (`adaptive`, `fixed`, `aimd`). It persists the value,
echoes it in `applied`, and includes it in config broadcasts and `getConfig`.
Unknown algorithms fail input validation before persistence. Remote
`streaming.setConfig` dispatches to this same procedure.

`video_codec: null` clears the saved codec; omission leaves the saved selection
alone. Disk and config messages retain an optional, non-null codec. The next
start therefore omits engine `codec` after a clear. Balancer saves and codec
clears make no engine call while streaming, including a clear with `apply_now`.
Explicit non-null codec choices retain the existing apply-now transaction.
`video_passthrough` remains accepted and stored, and also takes `on`: the
operator turned on sending the camera's own stream, whose bitrate the camera
sets (owner decision, 2026-12-14). Start and Apply send `on` only when the engine
lists `video-passthrough-on` in `get-capabilities.features`; otherwise a saved
`on` starts as `auto`. `off` is forwarded unchanged and anything else, a legacy
`force` included, starts as `auto`, which every engine re-encodes, so nothing
changes for a device until the operator turns it on, whichever package updates
first. A CeraUI that predates `on` drops it on load and falls back to the `auto`
default. Loading saved settings does not rewrite values, and runtime defaults are
unchanged. Coverage: `streaming-format-settings.test.ts`,
`on-air-baseline.test.ts` and `cerastream-start-assembly.test.ts`.

`picture_shape` (`widescreen`, `vertical`, `match-feed`) is saved for every
engine and has no runtime default; absent reads as widescreen. A Start decides
from the `get-capabilities` of the connection that starts it, never the cache:
an engine listing `picture-shape` gets the shape on every Start, widescreen
included, because only then does the engine lock the size. Any other engine
starts as before; a saved shape other than widescreen stays saved and one
keyed notice (`notifications.pictureShapeUnsupported`) says so. Restoration,
autostart and a profile restart take the same path, and the armed snapshot
carries the shape. A live change is an apply-now field: it is refused with
`picture_shape_unsupported` before anything is saved or stopped unless the
running stream's own connection listed the token. Every reader decides from the
shape the stream runs, `effectivePictureShape` in `@ceraui/rpc`: widescreen on
an engine without the token or beside a two-camera composition, the saved
choice otherwise. Start sends that shape to an engine that takes one; when it
is not the saved choice, the choice stays saved and one keyed notice says why
(`notifications.pictureShapeUnsupported`, or
`notifications.pictureShapeNeedsOneCamera` beside two cameras). The save guard
judges a live change by the running stream's own connection and any other save
by the engine's last capabilities. Where the engine takes the shape it refuses,
with `picture_shape_needs_one_camera`, an explicit shape the layout cannot run
and a layout that would turn a running shape other than widescreen into
widescreen. Editing a layout that already runs widescreen (position, opacity,
size, a camera swap) and any save on an engine without the token go through.
The mock engine reports the same running shape. A refused live shape change
saves nothing, the bitrate included. Coverage: `picture-shape.test.ts`,
`dev-capability-profile.test.ts`.

`match-feed` takes the shape of the picture that comes in, so the engine has to
measure one before it can lock a size. It waits up to 5 s for that picture, and
`PICTURE_MEASURE_ALLOWANCE_MS` adds those 5 s to everything that would end the
request sooner. For a Start: the launch phase, the client's request and the
attempt limit of the retry run, which the launch moves itself through
`currentLaunchLimit()`. For a live change: its connection, the orchestrator's
deadline and the budget of a Stop parked behind it. The allowance travels with the
request. The shared tables, the 60 s retry budget and every Start or change that
measures nothing keep their limits, and a Start that sends `locked_size` measures
nothing.

**The locked size belongs to one stream.** The Start reply and the reply or
receipt of the same change attempt are its only sources; a status message names no
attempt and is never read for it. An operator's Start and autostart never send
`locked_size`. A restoration always does when the marker has one, and a profile
restart does when it ended a stream that ran and nothing it depends on was changed
since (`keepRunningSize`). That check compares the saved shape and resolution
noted when the size was locked with what is saved now, never with what runs: after
autostart fell back to widescreen those two differ although nobody changed
anything. A second camera added or removed since also counts as a change.

**No picture.** The engine's `no-picture-to-match` is its own failure class,
`no_picture_to_match`, and is not retried. An operator's Start stops there.
Autostart has nobody to ask, so it starts once more as widescreen, with a full
limit of its own, raises `notifications.pictureShapeNotMatched` and leaves the
saved choice alone; a Stop pressed meanwhile wins. Coverage: `match-feed.test.ts`,
`mock-match-feed.test.ts`.

`source_orientation` (`landscape`, `portrait`) is how the selected USB camera
captures, separate from the picture shape. `setConfig` saves it at once (`null`
clears it, absent keeps it) and refuses an operator's write while a stream runs
with `source_orientation_streaming`; other saves go through. It is scoped like
`input_mode`: selecting another camera, a live switch to another camera and a
source-changing Apply clear it (the Apply only on `applied`, through its staged
candidate; it is never sent in `change-config`), while a replug of the same
camera keeps it. A live switch back in the same stream restores both
(`choiceAfterSwitch`). A Portrait the governing format cannot open is refused with
`source_orientation_unavailable`, and so is a format pick that would strand it
where the engine lists `source-orientation`; elsewhere the stale choice is
dropped. The sources build clears a saved orientation the present camera's
format can no longer open, never one for a camera that is away. One rule decides
what runs, `orientationsOffered` in `@ceraui/rpc`: the saved choice, only
to an engine whose own connection lists the token and only for a camera whose
governing format offers both orientations. Its answer is yes, no or unknown, and
unknown is never a no: after an engine crash the kernel scan replaces the camera
list with rows that have no formats, or none at all, so the same rule then judges
the engine's own `list-devices` answer (`readCameraFormats`), read on the
connection the Start already holds. Start, autostart and restoration (the
armed snapshot carries it) send it; the idle preview proxy adds it, with the
format and the requested resolution and frame rate, to the start frame of that
camera after a live capability read. Without the token, or with the camera's
formats still unknown (the engine would refuse the whole Start), both keep the
choice saved, omit it and raise one keyed notice
(`notifications.sourceOrientationUnsupported`). A refused Start
(`source-orientation-unavailable`) is `start_invalid` with code
`source_orientation_unavailable`: not retried, never as another shape. Coverage:
`source-orientation.test.ts`.

For an explicit orientation on a capable engine and a format offering both
orientations, `orientedOutputCaps` checks the output against the platform and
pipeline. Discovery does not clamp it to a camera mode. The engine picks a
capture within those ceilings or refuses to open it. For example, Landscape
1080p30 can use 720p30 capture even when the camera offers 1080p only at 60 fps.
Discovery preserves the output even when the engine lacks the token. If the
camera loses the chosen orientation, discovery drops it but remembers the
camera, format and output in `oriented_output` so another scan or reboot cannot
clamp that target. Even without a selection anchor, the record follows a
proven node migration and checks the observed stable ID to exclude a different
camera reusing that node. An explicit orientation edit removes this record. Without
either a saved orientation or a matching record, discovery uses the device ladder.
Coverage: `picture-choices-matrix.test.ts` and `EncoderDialog.axes.test.ts`.

### Audio inputs [EXISTS]

`setConfig({ audio_inputs })` stores picker ids, tracks, gain in dB, mute and
per-input delay in milliseconds. An omitted field leaves the saved set alone.
Null clears it; exactly the primary input at 0 dB, unmuted, 0 ms and Track 1
also clears it. Loading config performs no migration and never rewrites `asrc`.
An omitted per-input mute means false, matching the producer's default. Loading
fills that value in memory without rewriting the file; an explicit true at
otherwise default primary settings remains an explicit muted mix.
Membership and track changes apply at the next start, including with `apply_now`.

The save gate runs before any mutation against `audio_mix` and the selectable
audio source list. Its errors are `audio_mix_unsupported`, `audio_input_unknown`,
`audio_inputs_empty`, `audio_input_duplicate`, `audio_inputs_too_many`,
`audio_tracks_invalid`, `audio_tracks_gap`, `audio_gain_range` and
`audio_delay_range`. Tracks must be distinct integers from 1 to the advertised
maximum, and their union must be 1 through k. Gain includes both advertised
endpoints. Delay is an integer from zero through the advertised maximum.
Non-numeric/non-finite values fail RPC input parsing.

Start builds `effectiveAudioInputs` from the saved mix, with an available
primary added if needed. `projectLaunchAudioInputs` omits unavailable legs
only if it omits no primary leg from that mix and the surviving legs cover
every assigned track. Otherwise Start keeps the routing for normal admission
or refuses an input that cannot be safely resolved. The engine adapter puts the primary
first, maps the projected IDs to engine selectors, and sends producer-owned
`audio.inputs` instead of `audio.device`. Projection does not save implicit
or displaced legs. Launch, config delivery, exclusions and edits use the
same unique selector-to-picker mapping. Reading or starting a saved mix
does not migrate the file. Once uniquely resolved, a saved row keeps its
public key for display and Remove while unplugged, including after Stop.
A roster change that changes the public key also updates config on open
tabs. A remembered key cannot claim an occupied key, authorize a live edit
or select hardware for another launch. Edits preserve unavailable selectors
on disk. Remove must identify one member or it fails without saving.
Each excluded input carries an opaque `removal_revision`. Remove sends
`{id, include: false, removal_revision}` from that row. The revision stays
with the saved member across status updates, Stop and edits to other rows.
An observed return, changed exclusion, replacement (even an equal full
save), removal and re-add, or backend restart invalidates it. A mismatch
returns `audio_input_stale` without saving. Never retry without the revision.
The revision is not a credential and is never saved or sent to the engine.
Ordinary switch-off and legacy clients still send `{id, include: false}`.
That form acts on the current choice and cannot protect a queued old Remove.
The usual page build and authentication checks apply to both forms.

Live value edits target inputs admitted to the running session;
idle edits target the effective saved mix for the next start.

`setConfig({ asrc, audio_pick: true })` is the picker's explicit pick.
`pickedAudioInputs` adds the picked device to the current saved mix. When the
available mix is full, the pick replaces the previous main or, if that input
is not in the available mix, the first available entry. Accepted picks
preserve the relative order of all surviving inputs and save the selection
and mix in one synchronous write. A pick that would exceed the saved slot
limit is refused; without `audio_pick` an `asrc` save changes no membership.
Idle edits from the Live strips arrive as per-input deltas on
`setAudioMix`: values, or `include` / `track` for membership and tracks, which
`changedAudioInputs` composes on the current saved mix (refusing to turn the
available main input out with `audio_input_primary`) and saves for the next
start. An unavailable leg can be removed explicitly, but otherwise keeps its
saved slot when the server admits new members. A value-only delta can keep an
existing track gap after Remove; it cannot introduce a new gap. For a network
source, its source id (`rtmp` or `srt`) denotes
the embedded input and becomes engine `embedded`. Without saved inputs or the
capability, start serialization stays on the existing path. The engine start,
the persisted engine config and the mock start read one decision,
`launchAudioPlan(config, { audioOff })`: `asrc: "No audio"` (or `audioOff: true`,
a stream started without audio) sends `audio.mode: "none"` with no `inputs` and
no `device` whatever mix is saved, and the saved mix stays on disk for the
next pick; `Pipeline default` with a saved mix still sends that mix.
Only the operator's own pick counts: Auto's launch copy can also read
"No audio" (`no-capture-audio`), so `startStream` passes `audioOff: false` there
and a saved mix is still sent. A Start uses the audio configuration carried by the
Start request; saves made while it is in flight apply to the next Start only.
`acceptStartAudio` (`start-audio.ts`) freezes it once where the Start is requested,
before anything it waits for: the Start RPC, autostart, the set-profile restart. A
restoration takes it from the armed marker (`restoredStartAudio`). `startStream` has
no default for it, so no caller launches without one.
Validation, the codec gate, the probe, the engine request, every retry and the armed
marker read that snapshot (`asrc`, `audio_inputs`, `acodec`, `delay` and
`audio_backend`), never the saved config.
An omitted `audio_inputs` on Start uses the saved mix. An explicit `null`
clears the mix for that Start and for the saved setup, unless a newer save
owns the field. Clearing the mix does not select "No audio".
So a "No audio" Start stays without audio, and a Start pressed with a microphone
is judged on that microphone: if it does not answer, the Start is refused with
`audio_source_probe_failed` even when "No audio" was saved meanwhile. Two reads stay
live on purpose: a card that re-enumerated, as the main input or in the mix, is
addressed by its new id, and Auto is resolved against the launched source at launch. The Start's own write
(`StartAudio.unsaved`) leaves out every field saved since the press, even when that
save repeats the saved value: `setConfig` and `setAudioMix` call
`noteAudioSaved`, the Start's own write does not. Until a Start is done the
Bluetooth microphones stay listed for its backend, and `startStream` lists them again
when another backend was saved before the launch. The compatibility
export `startParamsWithAudioModeSchema` aliases `startParamsSchema` from
`@ceraui/cerastream`, preserving its additive audio fields.

`audio_mix_active` describes the admitted running session, independently of
next-start saves. Status snapshots, updates and initial hydration carry it;
Stop, engine idle or connection loss withdraw it. Only an active mix refuses
`switchAudio` with `audio_mix_active`. A legacy session retains live source
switching even after a mix is saved.

**Confirmed audio [EXISTS, host tested].** `active_audio` is independent
of saved `asrc`, saved `audio_inputs` and the replaceable `audio_sources`
inventory. The backend captures the picker rows at dispatch and publishes
them only for the confirmed session. `source` is the primary row or null.
`inputs` is the ordered admitted mix or null. Each leg carries the picker
ID, tracks, gain, mute, delay and its own row or null. A live edit publishes
the acknowledged values, not the requested ones. No engine selectors,
diagnostic detail or raw adapter objects belong in this projection.
For a legacy mix with a device selector, Start uses the unique picker row
that resolves to that exact engine address. It checks the row's identity
again at dispatch. Live controls use the frozen public ID, not the selector.
If a leg cannot be mapped uniquely, the mix remains active but the backend
withholds the snapshot and live controls rather than guessing.

The minimal login frame omits it. Full hydration, the status RPC, legacy
status, engine updates and stream edges use the same projection. An absent
field on a full replacement is unknown; on a patch it is unchanged.
Outer null retracts proof, including on Stop, loss, unrelated adoption or
an unproven switch. A confirmed device-less launch has both members null;
use the separate off and Auto flags to distinguish intentional off from
unresolved Auto. Restoration publishes the new confirmed request, not a
guess from the current roster. In mock mode only an admitted fixture
session supplies proof. A refused request or a streaming flag alone cannot.

Status snapshots, the start and stop updates and the first post-sign-in status also carry
`audio_off_active`: whether the running session was launched without audio by the
operator's choice, whatever pick is saved now. The early frame does not depend
on modem inventory. Other partial frames leave it out; the client retains the
fact only while it still describes the current stream on the current socket.
It is omitted for a stream this process adopted instead of launching.

`streaming.setAudioMix({ id, gain_db?, mute?, delay_ms? })` uses that session's
admitted input identity. A live mix sends one producer `setAudioMix` request,
returns the applied state and saves its values while the stream ownership
epoch still matches. Stop invalidates it without waiting for a new Start. If
the operation lost ownership,
the successful engine reply saves nothing and the RPC reports
`stream_ended_before_audio_saved`.
The reply is authoritative even when its gain differs from the request; partial
live updates retain the admitted gain, mute and delay unless the engine changes
them. Reloading saved settings and the next Start retain those applied values, and
an engine restart brings the running mix back with them (`followLiveAudio`, also
after a pending clear of the mix; see
[the restoration contract](one-shot-stream-restoration-after-engine-death.md)).
Pending membership and track
edits remain pending; updating an input removed from next-start settings does
not re-enable it. A live acknowledgement still updates the running mix and
its recovery marker. Only the currently applied values can be saved for the
same device and membership. Track edits and changes to other members compose
with those values, including when a picker makes the implicit main explicit.
Removing then re-adding a member starts a new choice. A full mix save, even
one repeating the same values, supersedes all pending live saves. Live
acknowledgements do not supersede sibling edits.
Idle or on a legacy session, the procedure only saves an
already-enabled input (or the default primary), returning
`applies_next_start: true`. Unknown inputs and invalid values leave disk and
the engine untouched. Native RPC refusals retain their complete numeric code,
message and data, including capture causes, under `engine_error`.

Per-input meter entries keep their measured values and map engine `input_id`
back to picker ids. Live mix meters follow the admitted stream even if a
deferred audio pick changes; idle meter selection is unchanged. Coverage:
`audio-inputs.test.ts` drives the in-repo `@ceraui/cerastream` UDS client, persistence and RPC;
`mock-audio-contract.test.ts` pins native error serialization. The mixer UI is
the Audio card's strips ([live screen contract](../../../../docs/agents/live-screen.md#the-audio-cards-mixer-exists));
the layout designer is [composition placement](#composition-placement-exists). No hardware qualification or
release documentation claim follows from these host checks.

`start` input is PARTIAL by contract. `updateConfig` projects the saved runtime
config through `streamingConfigInputSchema`, overlays the caller's stated fields,
then validates the effective whole. Thus `{}` means “start exactly what is saved” —
required by both the public RPC and `device.setProfile`'s direct reconnect path —
while a partial call changes only its defined fields; an explicit `undefined` is
not a clear. A stated manual endpoint clears both saved managed-relay fields
(`relay_server` and `relay_account`), while a stated managed server clears the
saved manual address and port. Naming another destination also drops the saved
slot (`selected_ingest_endpoint`); repeating the saved one keeps it. A
`relay_streamid_override` is never saved by a Start, so it bypasses the slot for
that Start only. The schema projection is the
credential boundary: never replace it with `{...getConfig()}`, which would put
non-stream fields such as device credentials on the applied-start object. `acodec`
remains optional: when neither the request nor persisted config states one,
validation leaves it absent so cerastream applies its engine default; an explicitly
stated codec is still checked against the supported codec registry. Keep the merge
below the RPC layer so every start origin receives identical behavior.

The SRTLA and RIST endpoint resolvers reject a selected managed-relay account
that is missing or disabled before choosing a stream ID. An explicit stream ID
override does not bypass that check. Save, Validate, Start and autostart trim
manual hosts and reject schemes, paths, queries, user information and embedded
whitespace before DNS. A refusal never quotes the address or erases a saved
profile. This does not change which address family Start uses.
Debug traces for `relay.validate`, `streaming.setConfig` and `streaming.start`
redact the original address and stream ID fields even on rejection. Ports
remain visible.

Save and Start record `detectionMethod: "manual"` when selecting a standalone
endpoint or normalizing a saved address. A Start that only inherits an unchanged
endpoint neither adds a marker nor converts it to a relay. A subscription
refresh cannot claim a marked manual destination, even when the
trimmed host, port and stored key all match. An explicit relay or ingest slot
takes precedence over the manual marker. Legacy unclassified profiles can
still migrate on an exact server and enabled account match. Subscription
preload leaves an existing manual endpoint intact.

`relay.validate` sends one REG2 with a fresh random 256-byte group ID. Only
REG_NGP or REG_ERR, bare or zero-padded, confirms a receiver. Other replies
give `unexpected_reply`, a closed port gives `refused` and silence gives
`timeout`. Neither stream ID nor the legacy passphrase is tested or sent.

A profile push saves its settings even when an operator Stop is pending. Only
the push that owns and settles its own reconfigure Stop may restart, and only
while its original operator intent and stream generation still hold at Start
admission. Retries of the same command share one application and acknowledgement.

