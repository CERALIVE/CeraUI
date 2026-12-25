<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## A LIVE NODE PATH IS NOT PROOF OF THE OPERATOR'S DEVICE [EXISTS]

The rule above refuses to resolve a node path several remembered devices answer
to. It only ever runs when the persisted id is NO LONGER LIVE, because
`resolveSourceIdentity` opened with a short-circuit:

```ts
if (sources.some((s) => s.id === sourceId)) return sourceId;
```

"Still live" and "still the same camera" are different questions, and the kernel
recycles `/dev/videoN`, so they come apart the moment two USB cameras are dropped
and restored in the opposite order. Measured on a Rock 5B+ with a RØDE
HDMI-to-USB-C and a DJI Osmo Pocket 3 (W4A4-F5, 2026-07-31 20:44–20:45Z, on a
binary that already carried the fixes above): the operator selected the RØDE at
`/dev/video2`, both cameras were re-authorized in the opposite order, the RØDE
landed on `/dev/video4` and the **Osmo took `/dev/video2`**. `config` was
untouched — `source: "/dev/video2"`, `pipeline: "usb_mjpeg"` — while
`/dev/video2` was now a `libuvch264` device, and a preview on the operator's own
configured source delivered **69 frames / 2 210 312 bytes with zero errors and
zero typed transitions**. The RØDE at its new node returned 47 frames / 97 741
bytes in the same minute: a 22× payload gap between two live cameras, with the
system routing the operator's selection to the one they did not choose.

Nothing could recover it after the fact. The identity layer worked perfectly —
both `stable_id`s survived and both `last_seen_devices` rows migrated — but
`config.source` persisted a node path with NO identity anchor, and after the fold
that path had several remembered claimants, so `unambiguousStableId` correctly
refused rather than guessed. The evidence has to be captured at SELECTION time.

**`config.source_stable_id` is that anchor** (additive-optional,
`helpers/config-schemas.ts`). It is written by `noteSourceSelectionWrite(sourceId)`
— so every site that advances the F10a token also records the identity, and the
two can never disagree — from `resolveSelectionAnchor(sourceId, sources)`, the
live capture row's `stableId`. A pick that names no single physical device writes
`undefined`, which CLEARS the previous anchor; leaving it would let a retired
camera govern a selection it has nothing to do with.

`resolveSourceIdentityDetailed` then verifies the live row before trusting it, and
reports the one outcome a bare id cannot express:

| Live row at the persisted path | Resolution |
|---|---|
| no anchor / not a capture row | the id, unchanged (pre-anchor behaviour, byte-identical) |
| `stableId` === the anchor | the id, unchanged |
| a DIFFERENT `stableId` or none, anchored device live elsewhere | **migrate** to the anchored device's current node |
| no `stableId`, anchored device gone | the id, unchanged, when the row can be that device: the same model on the same USB port, as far as known (`canBeCamera`). Otherwise `takenOver` |
| a DIFFERENT `stableId`, anchored device gone | `takenOver` → `SOURCE_TAKEN_OVER_ERROR` |

- **It is suppression-only in the same sense #263 is.** A legacy config and a coarse
  source resolve exactly as they did before the field existed, and so does a row
  without an identity that nothing speaks against. Only evidence of a DIFFERENT
  device changes anything.
- **The anchor OUTRANKS `unambiguousStableId` when the path is dead**, because it
  is the operator's own word rather than a retroactive inference — and it is the
  only thing that still works once a recycled path has several claimants.
- **A freshly stated pick carries no anchor.** `configuredSelectionAnchor(id)`
  answers `undefined` unless `id` IS `config.source`; the operator is choosing
  from the list in front of them, so the row they tapped is what they mean
  whatever it was called before. `streaming.setConfig` therefore passes NO anchor
  and writes a fresh one; only the START path (resolving the PERSISTED selection)
  and the reconciler pass one.
- **A pick the list cannot name yet gets its identity from the next one that can**
  (`identifyPick`, `completePicks`): the engine did not answer, or had not listed the
  camera. This covers the source, also by a live switch, and the second camera of a
  layout. It holds only for picks since CeraUI started, and it ends when the camera is
  unplugged, because another one can have the number after that. A camera that the engine
  uses is gone from CeraUI's own scan too, for example when its preview opens. So the pick
  remembers which USB device had the number (`LatePick`). While that is plugged in, any
  later answer of the engine may name the camera, but only with a row for that USB device
  (`identityOfPick`). The number can be another one by then, when the kernel has it on that
  USB device too: the list can still have the camera that was in that port before.
  When the USB device is not known, only the answer to that scan may (`publishHotplug`). A
  selection saved earlier without an identity stays without one. If the camera is on
  air already, the running stream's record gets the identity as well
  (`identifyLiveCamera`), so a restoration does not open what has its number by then. A
  launch that is under way when the list comes has no record yet. It takes the identity
  from the pick when it makes one (`withLateIdentities`), not from the saved choice: that
  can be another camera for the next stream by then. The camera streamed last gets it too,
  during the launch or the stream. Without it the source list has no Lost row for that
  camera once another one has its number.
- **Until it has a name, a picked camera never means another one on its number**
  (`isPickElsewhere`), as long as it is plugged in. A Start, also one that nobody tapped,
  asks the engine for up to 2 s and then uses the new number, or is refused as
  `source_taken_over`. A preview is refused right away: the next list names the camera.
  Once it is unplugged, no list can name it any more. The choice then gets an identity that
  no camera has (`unplugged:<number>`, `completePicks`), so it is away for good, also after a
  restart of CeraUI. A Start is refused until the operator picks a camera, that one or
  another. Only for a camera that the engine had not listed. One that it lists without an
  identity goes by its number, and so does one whose USB device is not known.
- **The page shows a camera as chosen by its identity too** (`isChosenSource` in the
  frontend's `effective-source.ts`, from `source_stable_id` in the config message). The
  Start above says to pick the camera you want. If the number alone marked the new one as
  chosen, a tap on it would send nothing and a format for it would be refused. A row that
  the engine has not named yet, and a choice without an identity, still go by the number.
- **`SOURCE_TAKEN_OVER_ERROR` is distinct from `SOURCE_LOST_ERROR`** — the path
  resolves fine, it just no longer names the operator's camera. Keyed operator
  copy: `live.startFailed.source_taken_over` (10 locales).
- **Preview refuses instead of opening the inheritor.** `resolvePreviewInputId`
  answers `null` on a takeover and the proxy replies with the typed
  `{"type":"preview-error","reason":"source-unavailable"}` frame CeraUI already
  bands. When the kernel speaks against the engine's last list (`hasMoved`,
  `isNumberTaken`), the start waits while the engine is asked, up to 2 s
  (`confirmPreviewCamera`), and is refused if that does not settle it. The same goes for a
  number that only CeraUI's own scan has, on another USB port than the chosen camera's
  (`isOnOtherPort`): the scan cannot tell two cameras of one model. Once the engine lists
  the chosen one, under whatever number, the preview opens there. It is not refused
  right away: the page does not dial again by itself for a camera that was never lost.
  Some USB devices are never in the engine's list, because it cannot read their formats.
  When one of them has the number, the engine's list stands after those 2 s, as at a Start:
  it has answered every question and still has the camera there.
  The "resolves, never rejects" contract is otherwise unchanged — a true
  unplug still passes through so the ENGINE authors the reason.
- **The periodic signal recheck reconciles too**, and that is load-bearing rather
  than tidy. The hotplug refresh fires on a device-SET change, and on the board it
  fired at 20:49:00.661 with only the INHERITOR enumerated — correctly refusing to
  migrate, since there was nowhere honest to migrate to — while the anchored
  camera re-enumerated seconds later and no further set change ever fired. The
  right camera sat in the very same list for the rest of the session with
  `config.source` still naming the wrong one. `broadcastSourcesIfChanged` is the
  only periodic re-poke, so reconciling there bounds that self-heal to one
  `VIDEO_SIGNAL_RECHECK_INTERVAL_MS`.

Board proof (same board, same crossed-renumber drill, before and after the fix,
2026-07-31 20:44–20:58Z): pre-fix, the operator's selection silently became the
Osmo and previewed 69 frames / 2.21 MB of it. Post-fix, the same drill migrated
`config.source` `/dev/video5` → `/dev/video2` by anchor the moment the RØDE
re-appeared, and a preview on `config.source` returned **48 frames / 99 848
bytes** — the RØDE's signature, within 2% of its pre-fix control. The fixed binary
also corrected, on its first boot, the wrong pairing the pre-fix drill had left on
disk. Genuine same-identity renumbers still migrated throughout.

Coverage: `tests/source-cross-device-renumber.test.ts` (the anchor written through
the REAL `setConfig` procedure and cleared by an unidentified pick, the crossed
renumber routing the anchored camera, the typed takeover, the reconciler's
persisted migration, the periodic-recheck self-heal, both preview arms, and the
four regression controls: a genuine same-identity renumber, an anchorless legacy
config, an anchored path still held by its own device, and a live row with no
`stableId`).

## EVERY LAUNCH LOOKS ITS CAMERAS UP AGAIN [PARTIAL — host-tested, no board]

A tapped Start resolved the main camera at the press. Every other launch sent the
number it had: a restoration the one from its marker, autostart and a profile restart
the saved one. After a renumber another camera went on air and was reported as the
chosen one, or the launch failed.

- **`resolveLaunchSource` in `startStream` covers every origin.** It gives the launch
  the number the main camera has now (`locateMainCamera`, the rules above). The launch
  record and the next marker carry it. A tapped Start goes through it too, because
  cameras can trade numbers between the press and the launch.
- **A launch nobody tapped asks the engine for its camera list first.** Autostart can
  come before the first list and a restoration before the next one, and while the
  engine is away CeraUI's own scan sees the new numbers but no identities. A list that
  a newer scan overtook is asked for again. Without an answer the launch fails as
  `engine_unavailable`, which the start retry repeats; a restoration asks on for the
  2 s below and then goes by the last known list. Only a launch without a layout, whose
  source was saved without an identity, does not ask, unless another camera has the number
  of that pick (`isPickElsewhere`).
- **A tapped Start asks too, unless the engine has confirmed the chosen cameras**
  (`confirmChosenCameras`, at the press and again at the launch): its last list names
  them under their saved numbers, no stream has ended since, and the kernel does not say
  otherwise. That is the usual case and costs a look at `/sys`. A hotplug
  can show CeraUI's own scan first, which knows a number and a name. An HDMI input
  there has no identity, and a second camera of one model gets the identity the first
  one had under that number (`withKnownEngineMetadata`). `engineLists` takes only rows
  with a signal, which nothing but an engine answer carries. The settings are taken
  before the engine is asked, so one saved meanwhile is for the next Start. The engine can
  leave the question at the press unanswered and be back at the launch. So the press keeps
  the saved identity when the scan's row has none, and the launch asks which camera it is.
- **A chosen camera that the engine does not list yet is asked for again, up to 2 s**
  (`askForCameras`, every launch). After a Stop or a replug the engine
  lists a libuvc camera only once its discovery has it back, and it tells an idle CeraUI
  nothing. It is asked again while CeraUI has a device under the saved number or with
  the name of a chosen camera that the engine does not list. `getEngineDeviceCache` has
  those, the source list does not: a new number has no kind yet. Other devices do not
  count, because the scan also sees decoders, which the engine never lists.
  The engine waits as long at a Start (`LISTING_WAIT` in cerastream), but takes whatever
  has the number. The 2 s are measured, so an engine that answers slowly does not make
  the wait longer than that and its last answer. A restoration does not wait for that
  answer either (`answeredBy`): it has one attempt, and a question the engine never
  answers would use it up.
- **A list from before the last stream ended does not count** (`noteCamerasClosed`, at
  every end of a run, as soon as an engine failure is noticed, and before a failed
  attempt is repeated). After a failure the reconnect takes in the restarted engine's
  first list before the run ends, and that list can still miss the cameras. The engine opens a libuvc
  camera without its number, and at the close it gets the first one that is free. So two
  cameras of a layout can trade numbers, or a camera plugged in meanwhile has one of
  them. During the stream the engine goes on listing each under the number it had first.
  The next Start asks and waits, up to the same 2 s, for the chosen cameras the stream
  had (`isComingBack`), also when it lists something under each saved number already.
  Only one Start waits for a camera that does not come back.
- **A listed number counts only as long as the kernel agrees** (`hasMoved`). CeraUI reads
  the list 200 ms after a camera has its node back, and the engine takes the camera back
  after 250 ms at the earliest. The next look is up to 5 s away. From cerastream #421 on
  the list has a camera that a stream or a preview has just closed under the number it had
  until then, and after that the number means the camera that took it. So when the USB port
  of a chosen camera has a `/dev/video` number that is not the listed one, or no device any
  more, the engine is asked, up to the same 2 s. After that its list counts.
  - No number at the port is no contradiction: the engine has the camera open, for a
    preview for example, or closed it a moment ago. Its list is right then, and nothing is
    asked. Nor is the number of another input that the engine lists at that port.
  - Another USB device under the listed number is one (`isNumberTaken`). The engine opens
    a camera without its number, so the next one plugged in can get it. v2026.12.0 then
    takes the number as the new camera. From #421 on it still means the open one, until the
    engine has closed that and not got it back for 3 s. So the engine is asked, at the press
    and at the launch. Its new list counts at once when it knows the new camera where the
    kernel has it, under whatever name. The number can be that camera's second node.
  - The camera can get its number between the lookup and the Start. `assertCamerasStay`
    looks once more right before the Start is sent and refuses it as `source-changed`. The
    start retry then looks the cameras up again.
- **A Start never swaps the chosen camera.** While it is away and another one has its
  number, the launch fails as `capture_source_unavailable` and nothing is sent. So does
  a Start whose camera the engine does not list. A profile restart does
  not: its stream has just closed the camera, and after a Stop the engine lists a
  libuvc camera again only once discovery has it back.
- **Until the engine lists a number, only the kernel tells who has it.** A launch that
  sends such a number first compares the USB port it is on with the saved one
  (`usbPortOfNumber`). Another port means another camera. The name is not compared,
  because the kernel's and the engine's can differ for one camera.
- **A second camera is left out of a launch nobody tapped only once the engine has
  refused it**, or when another camera has its number, see
  [Composition lifecycle](../../../../docs/COMPOSITION-LIFECYCLE.md#the-second-camera-keeps-its-identity-partial--host-tested-no-board).
- **Every launch names its camera.** The engine opens the first one it lists when a
  Start names none. `reconcileSelectedInput` clears `selected_video_input` when the
  first device check of a stream misses the camera, and the source stays. A camera that
  dropped out just after Start and is back under another number by that check is not
  missed: the engine lists it, and the source list moves the number next. So
  `locateMainCamera` sets the number from the source, also for a camera that was saved
  without an identity: `last_seen_devices` knows that a source was a camera.
- **An automatic start waits for the camera first**, up to 60 s, because it can come up
  after CeraUI. `mainCameraListed` takes only a row with the saved identity: a hotplug
  can show the number before the engine says which camera has it. See
  [Start lifecycle](../../../../docs/START-LIFECYCLE.md).
- **A restoration waits like that and is never refused.** An engine that failed has closed
  the cameras too, so they can have traded numbers. After the 2 s it goes on with what is
  there: its stream was live, so the camera that has the number may take over. It names
  that number also when an older CeraUI started the stream without one, or the engine would
  open the first camera it has. The saved choice does not change. It does not wait for a camera the engine no longer listed during
  the stream. When CeraUI started again as well, it does not know that and waits for each
  camera in the marker (`expectBack`).
- **A profile change does not stop a stream whose chosen source is away**
  (`runsWithoutItsSource`), because it could not start again: see
  [Start lifecycle](../../../../docs/START-LIFECYCLE.md).

Coverage: `tests/second-camera-renumber.test.ts`.

## TWO CAMERAS WITH ONE IDENTITY [PARTIAL — host-tested, no board]

The engine builds `stable_id` from the USB serial, and some models report one
serial for every unit (every DJI Osmo Pocket 3 does). The identity alone then named
whichever twin was plugged in: with the chosen camera away, `config.source` moved
onto its twin and stayed there.

- **`tellTwinsApart` gives each its own identity**, where CeraUI takes in the device
  list: once two devices with one `stable_id` are listed together on two different USB
  ports, each is named `<stable_id>@<port>`. Every rule above, the Lost row, the saved
  format and orientation and the second camera of a layout then work unchanged.
- **Never save `physical_group_id`.** Its `usb:5-1` starts with a bus number, and the
  kernel hands those out in the order the USB controllers start. On an Orange Pi 5
  Plus two of them traded places between two boots, so the saved name moved to the
  other camera. `usbPort` in `camera-identity.ts` turns it into the controller's
  address and the ports behind it (`fc880000.usb-1`), read from where
  `/sys/bus/usb/devices/5-1` points. It leaves out `xhci-hcd.9.auto`, whose number
  changes too. Comparing two rows of one list by `physical_group_id` is fine.
- **A saved port is never replaced by none** (`foldIdentity`). The engine lists a
  camera for some seconds after it was pulled from a stream, when the kernel has no
  port for it any more, and CeraUI's own scan never knows ports. Without the saved one
  a twin seen later could be taken for the chosen camera. Nor by the port of one of two
  rows with one identity (`recordObservedDevices`): the engine can list the twin first.
  In a listed row `deviceStableId` goes on with the port last read under the same engine
  name.
- One camera listed under its old and its new number has one port, so it is not
  taken for two.
- `twin_cameras` in `config.json` keeps this for good, with the port of the camera that
  everything saved is about. That is the port where it was last chosen or on air as a
  chosen one, not the one where the identity was seen last: the twin can have been
  plugged in alone since then. `last_seen_devices[].chosenPort` has it as soon as the
  identity is seen on another port. A pick (`identifyPick`) or the camera on air there
  (`noteCaptureStatus`) ends that, but not a twin that only stands in for the main camera
  while the second one is missing. `renameSavedTwins` brings the saved
  identities up to date, and `resolveSourceIdentityDetailed` reads an older one, in a
  running stream's launch record for example, through `currentStableId`.
- A row of such a model without a port has no identity. Two rows with one identity
  that are not known to share a port are not chosen between. Both last until the
  next answer of the engine.
- A libuvc camera gets a new number every time it is closed. That is why a twin is
  followed on its port instead of being held to the number it was chosen by, which
  would lose the selection after every preview.
- **What cannot be told:** a twin CeraUI never saw together with the chosen camera
  looks like that camera, and so does one plugged into the USB port of the chosen
  camera. Both are used. So when the chosen one was moved to another port, was not chosen
  or on air there, and its twin is plugged into the first port, the twin is the chosen one.
  On air there counts only after some seconds, once CeraUI has a status report of the stream
  and a camera list from after it. A shorter Start, or only a preview there, does not count.
  Choosing the camera again settles it. A camera that has a twin and moves to another USB
  port has to be chosen again.

Coverage: `tests/second-camera-renumber.test.ts` (saves, Starts, live edits,
previews, a restart, reboots with other bus numbers, hotplug and a restoration, for
both cameras of a layout) and `tests/usb-port.test.ts` (places recorded on boards).

The second camera of a layout follows the same rules, with its anchor inside the
saved composition: [Composition lifecycle](../../../../docs/COMPOSITION-LIFECYCLE.md#the-second-camera-keeps-its-identity-partial--host-tested-no-board).

