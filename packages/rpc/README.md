# @ceraui/rpc

Shared browser-safe RPC contracts and Zod schemas for the device backend and
frontend.

<a id="usb-devices"></a>

### USB devices [EXISTS]

`@ceraui/rpc/boards` exports the USB profile types and the board registry.

On December 30, 2026, plug checks identified four USB-A sockets and the
USB-C data socket on both the ROCK 5B+ and Orange Pi 5 Plus. Read upper
and lower facing the sockets with the components up. The ROCK's upper
blue socket showed both halves of one hub on separate controllers. The
Orange Pi's two blue sockets share one USB 3 connection through the onboard
hub. These checks establish positions, not every speed or orientation.

On December 15, 2026, the ROCK recorded a hub on `fc400000.usb` port 1
at 480 Mb/s and a device on `fc000000.usb` port 1 at 5000 Mb/s. On
December 30 at 17:00:44 UTC, a YubiKey in the upper blue socket appeared
on `fc8c0000.usb` port 1 at 12 Mb/s. The internal modem slot remains unmapped.

On the Orange Pi, full-speed devices use separate controllers for the
upper and lower USB 2 sockets. Both blue sockets were observed at 480 and
5000 Mb/s. On USB-C, a YubiKey ran at 12 Mb/s on the USB 2 root and a
Sony FX30 appeared as storage at 5000 Mb/s on the USB 3 root. This does
not establish a camera streaming mode.

For a verified board, default-export one data-only `BoardProfile` from
`src/boards/` and list it in `index.ts`. Use the exact RAUC compatible value,
unique port IDs and non-overlapping paths. Put the stable display path first.
An unqualified board path reserves both sides and cannot overlap a
qualified path. It covers matching port numbers on both roots unless
peer evidence contradicts it. If the same controller and root port number
refer to different companion pairs, set `PortPath.rootSide` to `usb2` or
`usb3` on each affected path, including downstream paths. Otherwise,
leave ambiguous paths generic. A root peer does not prove hub wiring.

Store a JSON array of capture strings in
`apps/backend/src/tests/fixtures/usb-captures/<compatible>.json`.
Use `controller:port` for an unqualified path. Each qualified path needs
its own `controller:usb2:port` or `controller:usb3:port` record. A bare
`controller:port` does not prove either side. Check each socket
before assigning a translated `nameKey`. Set `partial: true` when a socket
can use a path not yet observed. Its confirmed paths still get a name,
but the reader must not report the socket empty. Synthetic test profiles do not
establish hardware mappings.

The strict local snapshot carries a nullable board title and excludes
interface names and streaming link IDs. A device's `path` is its safe canonical
modem path or null, never a raw sysfs path. Root hubs and empty placeholders
have no path. `socketKey`
groups paths, `basicName` labels the group and `side` distinguishes
unpaired paths on a dual-root controller. Never join on display text.
`peerKey` optionally identifies the device at the kernel companion root
port. A shared generic key alone is not proof of pairing. Keep both raw
nodes. `superspeedCapable` is true or false for a valid BOS descriptor
and null when the evidence is unavailable or malformed.

The optional local `usb_events` snapshot carries `live` (udev child running)
and up to 100 rows, newest first. Each socket, change and device kind has
one count and a last time in Unix milliseconds. The `add` and `remove` rows include
`speeds`: up to eight distinct measured rates in Mb/s, newest first.
An empty array means no rate is shown. Hubs have no rate in history. No raw device paths or product names
are part of history. A missing snapshot does not mean an empty history.

`cleanUsbName` in `@ceraui/rpc/schemas` strips control and format
characters and trims whitespace for local product and carrier names.
It does not filter identifier-like text. The 80-code-unit limit applies
to the USB product field. Carriers come from the modem roster, not the
USB snapshot.

### Streaming config edits [EXISTS]

For a temporary resolution or frame rate change, send `apply_now: true`
and echo `status.program_session` in `temporary_output_for`. A null or
missing binding does not authorize an edit. A stale binding cannot change
the saved preset or another stream. Neither directive belongs in `applied`.

Omitting `relay_protocol` from `streaming.setConfig` leaves the relay protocol
unchanged. The `applied` reply also omits it unless applied. Full config and
Start still default to `srtla`.

### Swapping a waiting layout [PARTIAL]

While a layout waits for its main camera, `status.layout_switch` names each source that has
Switch, and whether it can be pressed now. False means that the device is still checking which
camera it is: `streaming.switchInput` refuses it. A camera that it cannot name is left out:
show no Switch for it. The camera on air is there only if its Switch swaps the pair. Null or
missing means that no layout waits. See
[live session switching](../../docs/LIVE-SESSION-SWITCHING.md#swapping-a-waiting-layout-partial).

### Live audio status [EXISTS]

`StatusMessage`, `StatusUpdate` and `StatusResponse` share `active_audio`.
Use `StatusResponse['active_audio']` from `@ceraui/rpc/schemas`. The primary
`source` and each admitted input's `source` are launch-time `AudioSource`
rows or `null` when unproven. Do not look them up in today's `audio_sources`.
`inputs` carries `AudioInputSetting` rows with that extra `source`, or `null`
for no mix. Send only public picker rows and acknowledged settings.

`{ source: null, inputs: null }` can describe a confirmed device-less launch.
The field itself set to `null` withdraws proof. Omission on a full snapshot
means unconfirmed, while omission on a same-stream partial update keeps the
previous value. Auto reason, mix and off flags remain separate.

Send `active_audio.embedded_primary_id` (`rtmp` or `srt`) only when the
confirmed mix uses that embedded input as Main. Otherwise omit it, never
send `null`. Replace `active_audio` as a whole. A new object without the ID
does not carry forward an earlier role.

The schema checks the gateway ID. The UI must also check that the primary
`source` is `null` and the ID matches exactly one admitted input whose
`source` is `null`. Neither input order nor a saved preference proves Main.

### Removing an excluded audio input [EXISTS]

In full status, patches and reconnect responses, each `audio_mix_excluded`
row (`unplugged` or `other_source`) may carry a `removal_revision`. Treat it
as opaque: 1 to 128 ASCII letters, digits, `_` or `-`.

For Remove, send the displayed row's `id` and revision together:
`streaming.setAudioMix({ id: 'Pocket', include: false, removal_revision: 'r1' })`.
Do not include `track`, `gain_db`, `mute` or `delay_ms`. The device checks
that the revision still matches the excluded row. Never retry a stale Remove
with a newer revision or without one. Legacy rows and ordinary controls,
including switch-off, still work without a revision but have no stale-row guard.

### Device events

Device events have two entry points:

- `@ceraui/rpc/schemas` exports the lenient `deviceEventSchema`, `EVENT_PUSH`,
  list/boot/push schemas, and `LOW_DISK_THRESHOLD_BYTES`. Boot-time frontend code
  uses this entry point.
- `@ceraui/rpc/events` exports `EVENT_REGISTRY`, `EventCode`, `EventParams<C>`,
  and the shared stop/recovery/uplink taxonomies. Import it only from backend
  producers or the lazily opened event timeline.

Each registry entry owns its family, strict flat params, severity and coalescing
subject. Text params are bounded to 1024 characters, including string array
elements. Update notice kinds become snake_case codes and retain their `id` for
deduplication. Modem rejection params carry the existing rejection's `error`
token, not its nested object. Reconfiguration outcomes name the destination
lifecycle state: `streaming`, `idle`, or `reconciling`.

New boot selectors and typed boot params use 32 lowercase hexadecimal characters
(journal form). The wire record deliberately accepts arbitrary boot-id strings
and future codes; unknown families and severities become `device` and `info`.
Consumers parse each pushed record independently. Boot records preserve their own
version context, separately from the flat `device_started` event params.

`appContract.events` exposes `list`, `boots`, and `clear`. This package defines
the contract only; event storage, emission and UI integration are separate work.

From the repository root, run `bun run --filter @ceraui/rpc check`,
`bun run --filter @ceraui/rpc test`, and `bunx biome check packages/rpc`.
