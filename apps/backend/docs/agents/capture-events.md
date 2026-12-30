# Capture events [EXISTS]

`src/modules/streaming/lifecycle-indicators.ts` records active video and audio
loss from the existing streaming verdict. Seeing the same missing ID again
records `capture_source_detected` (info). For the active source, the warning
asks the operator to check the picture. Empty scans never prove detection.
Switching away clears the active warning silently, not the missing ID.
A source is the camera, not its number (`videoPresence` in `devices.ts`): it is
detected again under any number, and another camera that takes its number neither
hides the loss nor counts as detected. That holds after the operator has switched
to another camera too, and when the lost one gets its USB port added to its
identity meanwhile, because its twin was met. The selected source can also be in
another USB port, which gives some cameras another identity (`isSameCamera`). One without
a serial counts there on its own number only, where the engine takes it back. One that
shares its serial with another camera counts under any number, because the engine goes by
the serial. When that other one is the second camera of the layout, one camera never counts
as both: the only one plugged in that can be the second is the second, and the main one is
still lost, except on the main one's own number. A stream that started without its second
camera has only the main one, and so has one whose layout is saved for the next stream. The
choice does not move along, so the next Start needs a new
one. When a device without an identity has its number, nothing says which camera that is
(`activeSourceUnknown`): no loss is reported, and none ends. That is always so in the local
scan, which CeraUI uses when the engine leaves a list unanswered. Nor does that scan prove a loss of a camera that
the engine takes from the kernel (`releasesV4l2Node`): it has no video node while in
use. Which kind of camera that is goes by its identity too, because another camera can
have had its number. A source saved without an identity goes by its number.
The old `capture_source_recovered` code is for reading history only.
Stopping a stream clears event state without claiming recovery. Video events
omit the optional name because this boundary has device IDs rather than
operator names.

The device list does not prove pictures. Since cerastream #373, a camera
lost during a stream returns to `live_inputs` only after a picture reaches
that input. Passthrough and cameras still warming after a Start or rebuild
are listed without that proof. `frames_emitted` counts output, including
black standby.

`src/modules/streaming/capture-resilience.ts` turns the engine's
`degraded_inputs` into the "Camera X lost" warning and the `capture_input_lost`
event. That list is not a list of losses: at Start the engine probes every input
and lists each one it could not open, such as an HDMI input with nothing plugged
in (`no_signal`), for the whole stream. So:

- An input that had been in `live_inputs` earlier in this stream is lost. That
  includes a backup camera the operator did not select.
- What the operator selected also counts when it never was live: the source
  (`selected_video_input`, else `source`), whose loss CeraUI can miss by restarting
  mid-stream, and the second camera of a composition, which can have no picture from
  the start. The saved identity says which camera that is (`unnamedCamera`), because
  another one can have its number after such a restart. If that camera is live under
  another number, nobody is reported. When CeraUI does not know the name of the lost
  source or of the camera on air, the warning has no name (`captureLost`). In a stream
  that started without its second camera, that camera does not count, and neither does
  another one for having its number. One that the operator has put on air in its place
  since does count, by its saved identity.
- The layout is the one that runs (`layoutOnAir`). A layout can be saved for the next
  stream only, during a stream of one camera or of another layout. So the record of the
  launch says which second camera this stream has (`runningSize`): the launch pin, or
  `stream.armed.json` after a restart of CeraUI. Live changes follow both. The saved layout
  counts when it has the same second camera, because its number follows the camera, or when
  there is no record.
- Any other input that never was live gives no warning and no event.
- The warning uses the name the camera had while live, or when first reported lost.
  Unplugging a USB camera removes it from the source list, before or after the
  engine reports the loss, and another camera can take its device path.
- Another camera can go on air on the number of a lost one. The engine then waits for
  the lost one by its identity. Or, when it did not have the other camera before, it
  gives it the place, forgets the lost one and reports no loss any more. The warning
  stays all the same while the engine waits. That of the layout's second camera
  (by the saved identity) stays until the list has it on a live number or the layout on air
  has another one. Plugging it in alone does not end the warning, because
  the engine does not put a camera it has forgotten back on air.
- The engine does not always report the loss of the layout's second camera under a number
  that CeraUI knows: both cameras can drop out at once and the main one come back on its
  number, a new one can get its place before the loss was reported, or CeraUI can have
  restarted meanwhile. So it is lost too when a list asked for after the last change on air
  does not have it (`goneSecondCamera`). After a restart of CeraUI the layout tells which
  camera it is. Nor does a list have it when the only one that can be the second is
  on the main one's number: that is the main one, unless its own warning is on screen.
  One that is plugged in again by then, but not on air, is lost while the engine waits for
  it by its identity, or when the record of the launch has it in the layout. The engine
  names both cameras of a layout, on air or not, until another one gets the place of one.
  It does not put that one back on air. Without a record and without the engine's word, the
  operator can also have saved the camera for the next stream only, and nothing is reported.
  During a live change the record does not count: the engine reports the new layout before
  it answers the change, and the record has the old one until then.
- The identity of a camera without a serial, or with a twin, has its USB port in it. In
  another port it is still the same camera (`isSameCamera`), unless the two were ever
  plugged in at the same time (`last_seen_devices[].pluggedInWith`). Once it is on air
  there, the stream remembers it by the new identity (`followToPort`). It is one camera
  only: the one that had its number, which is where the engine puts it, or else another
  one that is off air. Two of one model cannot be told apart when they were never plugged
  in together. When they were, one in a port that is new to CeraUI can be either of them.
  With both in the layout and only one plugged in, the other one is lost for certain, and
  which one that is goes by the number. A saved choice does not move with it: after a new
  Start the camera has to be chosen again. The main camera has the notice of
  `lifecycle-indicators.ts`, which stays until that camera is back.
- The warning is replaced when another camera takes over the stream, so it always
  names the one in use. That is `active_encode.active_input`. The order of `live_inputs`
  says nothing about it, and `capture.active_source` is absent when the stream has no set
  size.
- A stream that started by itself without its layout's second camera, which is
  away, gives the same warning from its first status frame
  (`noteSecondCameraLeftOut`). The engine never had that camera, so there is no
  `capture_input_lost` event. The name is the one it was last plugged in with;
  without a saved identity there is no name, and no warning. The warning ends for good
  when that camera is on air (`isLeftOutOnAir`), as the main picture or not. That is told
  by its identity: two of one model can have the same name. In another USB port it counts
  once the layout has it there. The list can be from before another camera got its number.
  So the warning is only hidden until a list asked for after the number went on air has the
  camera there (`isListedSinceLive`). After that it is a camera like any other, and a later
  loss gives a warning and an event. The warning also ends for good when a layout with
  another second camera goes on air: the missing one is for the next stream if it is saved
  again. Nor is there a warning while the saved layout has another second camera or is
  turned off (`missingSecondCamera`). The record of the stream
  has the missing camera too (`second_camera_left_out`), so the warning is there again after
  a restart of CeraUI, or when an engine failure has restored the stream without it.

One loss has one notice. `noteCaptureStatus` decides it from the full status of the engine:
what is on air, what is missing and whether viewers see black. A is the chosen camera, B
the backup or the second camera of the layout, C one that nobody chose:

| State | Notices | Band in Live |
| --- | --- | --- |
| A is on air | none | none |
| Black, whatever is missing | black; after ten minutes the same one says so | black |
| A is lost, B or C on air | A lost, with the camera on air | passthrough or quality, when the engine reports it |
| A layout without A | A lost, with the camera on air | the layout |
| A layout without B | B lost, with A on air | none |
| A layout without both, C on air | A lost and B lost, with C on air | the layout |
| A is lost and a name is unknown | "A camera was lost" | as above |
| C has A's place for good | the source notice of `lifecycle-indicators.ts`, until A is plugged in | none |
| A is back, encoded until passthrough resumes | none | none |

Every page has the same list: `replay` carries all standing notices, each by its name, so it
replaces what a page has and drops what has ended. After a restart of CeraUI a page that
stayed open still has the notices of the last run, which the new one never raised and cannot
take down by name. So with its first full status `noteCaptureStatus` says that it knows the
cameras (`settleNotifications`), and each page drops what an earlier run said about them.
Until then the old notice stays. `src/tests/capture-notice-states.test.ts` runs the table for
an open page, one that reconnects, one that is reloaded, a second tab and one from before a
restart.

There is one exception: after a restart of CeraUI, a lost second camera whose name nobody
knows has no notice. Its number alone could be another camera's by now.

- The engine reports what it cannot run right now in `capture.suspension`: the layout,
  passthrough or the set rate. That is no loss of its own and has no notice, only the band
  (`deriveCaptureBands`). It says nothing about which camera is on air: with both cameras of
  a layout missing it still reports the main one as absent while C covers. So the band names
  no camera. Nor does it promise a return: when C gets A's number, the engine gives it A's
  place, and A does not come back by itself. Once the operator has [swapped a waiting
  layout](../../../../docs/LIVE-SESSION-SWITCHING.md#swapping-a-waiting-layout-partial), its
  main camera is on air and the engine reports no suspension, so there is no band.
- The quality band names the size and frame rate that viewers get, as the summary strip above
  it does (`outputMode`). That is not always the size of the camera on air: the engine keeps
  a smaller or a differently shaped picture as it is.
- The source notice comes from the camera list, for the same loss. It is down while a
  notice here covers that loss (`noteSourceLossTold`). When the engine no longer reports the
  loss and A is still away, the next list raises it.
- After a passthrough loss the engine first encodes the returned camera, for about three
  seconds, or until Stop when passthrough fails to resume three times. That camera is the
  picked one, by `active_encode.active_input`, not a backup, so there is no band.
  `capture.state` cannot tell: an empty HDMI input keeps it at `degraded`.

Every notice of this module is taken down when the session reaches `idle`
(`stream-session-production.ts`). That covers Stop, a failed Start and an engine
that ended the stream. It is not done at the Stop press, because a status frame
still on its way would raise the notice again. A Stop the engine has not confirmed
keeps it.

It records a return at a positive `live_inputs` observation, and retains the
product name shown at loss until that same camera is live again. A lost camera is
remembered by its identity (`lostCameras`), because the second camera of a layout
can come back under the number of the first: that is no return of the first one,
and a camera that comes back under a free number is one. The list can have a camera
without its identity: the row of the pulled main camera has none, and CeraUI's own scan
cannot tell a camera with a twin. Such a row never replaces the known camera of that
name, and one that CeraUI has not seen live, for example after its own restart, gets its
identity from `last_seen_devices` (`cameraToRemember`). A camera that is live under
another number is not the one lost under its old one. While the source list
does not say which camera has the number, nothing is recorded. The list can also be
older than the change, and the engine lists a pulled camera for some seconds. So the
list counts (`isBack`) when CeraUI asked for it after the number went live
(`cameraLists`), or when it has the camera as plugged in again and the engine no
longer waits for it. A camera that comes back without a new list, such as an HDMI
input whose signal returns, is therefore recorded with the next list and status, up to
about 7 seconds later. A camera without an identity goes by its number. Replacing a
per-input notice with standby, a missing catalog or a partial status frame leaves
the loss unresolved and deduplicated. Device paths, persisted IDs and serials never
enter event params.
The registry's `activeCamera` field is a boolean:
a lost input never carries the stream, so loss events say `false`, while return
events state whether that camera is now the active input. Notification params
retain their existing active camera display name.

Standby entry and exit use the existing standby timestamp and clock to record
elapsed seconds, clamped to zero after clock changes or a future timestamp.
Partial capture frames do not imply recovery. Stream-stop cleanup emits no
input-return or standby-exit event. No probe, timer, capture identity, black
standby action or rejoin behavior is added or changed.

On standby for a network input the engine sends `network_auto_resume` (schema
0.33.0), and that decides the wording here and in the Live banner:

- `true` (SRT): the engine rebuilds the input until its publisher returns. The
  notice is `notifications.networkInputReturns`, and after ten minutes
  `notifications.networkInputReturnsLong`.
- `false` (an ended RTMP ingest): the notice is
  `notifications.networkInputStandby` (press Stop Stream, then Start Stream), also
  after ten minutes.
- Absent: the standby is about cameras, or the engine is older. An older engine
  never reopens a network input, so a configured network source
  (`isNetworkSourceSelected` in `@ceraui/rpc/schemas`; config persists only applied
  selections) keeps the restart notice.

Standby entry records `input: "network"` for both, and the health reason names no
lost camera. A notice whose wording no longer applies is taken down and raised again,
because the sender may drop a second text for a name already shown. Any non-standby
frame retracts it as before.

Both producers resolve `emitEvent` through their existing dependency seams;
omitting that dependency uses the real emitter. Its subject coalescing still
applies: a quick recovery is delivered by the trailing record. Tests in
`src/tests/events-capture-emits.test.ts` cover producer edges and this wiring.
`src/tests/events-capture-transitions.test.ts` composes standby, catalog loss,
empty scans, source switching and flapping through recording and real stores.
Board latency, CPU cost and physical camera rejoin remain unmeasured.
