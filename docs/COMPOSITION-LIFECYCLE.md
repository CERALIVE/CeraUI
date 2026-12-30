# Composition lifecycle repair [PARTIAL — candidate verified, unreleased]

## Historical release preparation (September 2026)

CeraUI 2026.9.2 includes merged PRs #362 (composition/lifecycle) and #363
(child-owned E2E backend readiness). The companion binary is released as
cerastream 2026.9.5; its npm binding version remains independently numbered.
The receipts below describe candidates, not qualification of the released
CeraUI package. That package still needs live-disable, kill/restart and
fractional-input allocation checks through CeraUI's real product path.

## Live disable

`streaming.setConfig({composition:null, apply_now:true})` formerly wrote config
and returned without dispatch: composition was absent from `APPLY_NOW_FIELDS`.
The field now joins the existing staged transaction. Null is retained through
the delta and clears persisted composition only after an `applied` result;
refusal/rollback leaves the previous value. Without `apply_now`, save-only
semantics are unchanged.

Today both consumers use the private `@ceraui/cerastream` workspace.

**September 2026 registry history.** The producer correction merged in cerastream #170 before publication of
**`@ceralive/cerastream@2026.9.8`**, registry `gitHead`
`fcb9737d95160fcc96a7fbc638ea5bfd5a23c053`. Both backend and shared RPC consumers
then pinned 2026.9.10/schema 0.20.0, retaining that correction; its publication
receipt is in [raw capture classification](RAW-CAPTURE-CLASSIFICATION.md).
A clean 2026.9.8 registry install compiled an imported
`ChangeConfigParams` with `composition: null` and preserved null/object/omitted
values through the exported schema. The committed binding-contract regression
fails against the former 2026.9.6 pin and passes against 2026.9.8.

The hardware-verified adapter's narrow raw-request path is unchanged, with
producer-owned ordinary params and result validation. No local wire-shape
declaration, package link or vendored tarball is introduced. The npm release
ships the control contract, not the Rust engine binary; engine delivery remains
separate from this consumer merge.
An older engine rejects null before changing its graph; the existing transaction
classification reports that rejection rather than echoing a completed clear.

A crash marker cannot infer composition from encode dimensions. A non-empty
engine switch roster positively proves a clear; a silent or empty roster cannot
distinguish composition, passthrough and an unknown graph, so reconciliation
defers. Object-valued composition changes likewise remain deferred when the
engine cannot report their complete settings. Idle retains the previous config.

## Engine death

The original failure is a chain, not a slow systemd restart:

1. The session poll proves the control connection dead and retires that client.
2. The independent stop dial fails while systemd is still restarting the engine.
3. The adapter logged the failure but never called `onStopped`; `stopGeneration`
   remained pending, including sender/listener cleanup.
4. The outer 12-second deadline entered `stop_failed`, retaining streaming status.
5. Restoration queried engine idle directly, without reconciling the orchestrator.
   It therefore kept seeing a busy lifecycle and eventually gave up.

`stop` now has an optional failure callback. Both outcomes clean up local
resources; only acknowledged success publishes idle. The error reaches the
orchestrator immediately instead of waiting for its safety deadline. Restoration
uses `reconcileStreamSession`, which adopts authoritative idle before admission
and preserves unknown/in-flight states. It remains one-shot, with no new retry
or widened deadline.

The restoration snapshot records the composition the stream launched with and
follows a live disable; it never takes the persisted one. Its merge with
persisted config previously reintroduced an omitted value. The launch merge
now preserves the snapshot's absence, so a stream disabled live returns to
switching, without changing ordinary starts. A restored layout the engine refuses
(its secondary unplugged meanwhile) falls back to the primary input alone within
the same attempt, so recording the layout never costs the primary. A successful recovery also retracts an earlier persistent
`stream_recovery_failed` band.

## Verification

Failing-first and mutation-proven regressions:
`composition-live-disable.test.ts`, `cerastream-stop-ack.test.ts`,
`engine-loss-lifecycle.test.ts`, and the restoration/ordinary-start controls in
`preview-config-replay.test.ts`. They exercise the actual procedure, bridge,
adapter, session cleanup and production restoration reconciliation. Removing
dispatch, failure completion, reconciliation, snapshot scoping or notification
retraction independently causes an assertion failure.

OPi baseline: librga R1 `1.10.5+ceralive.1` ELF
`07b6b6c466c6bddbcf7006e5b678d68de372b44686e6eb8ea3fcf00ce1cb6b74`,
plugin `1.14.4+ceralive.6`, engine `2026.9.4`, installed CeraUI
`2026.9.1-20260906T194131.f3c52d5`. Both failures reproduced before edits.
No package installation, reboot or slot write was used.

Final functional candidate: CeraUI ELF
`95fb43788c9a04364e67510db0eba24cc876d8b743341dba4c9390624f80f0ff`,
engine ELF `a00566a5c10a51ce03f56d6f8cc8e483307da00c28dbc0dd837fe4d33b4a0a5c`;
released plugin/librga, kernel `7.2.0-ceralive-rk3588` and libmpp `1.5.0-1`
unchanged. The engine additionally fixes a pre-videorate allocation-cadence
refusal that blocked the ordinary switching graph after the lifecycle repair.

- **Live disable PASS:** 07:06:07.646→07:06:09.645 UTC, `applied`, independently
  decoded inset present before and absent after, populated capture/synthetic
  switch roster. An ordinary switching start supplies a separate positive control.
- **Kill/recovery PASS:** SIGKILL at 07:10:28, systemd `NRestarts` 0→1,
  one restoration completed at 07:10:40.230 with runner elapsed 11.590 seconds.
  The engine reports switching targets and independent decode shows primary-only
  output. Browser reports LIVE / Healthy. A subsequent start completed normally
  at 07:12:40.508, not `START_IN_PROGRESS`.
- **Notification caveat:** an earlier failed candidate's persistent recovery
  band remained beside that healthy browser state. Its retraction fix and final
  stop-log wording correction are host-tested additions after the above binary;
  neither is misrepresented as present in its hardware receipt.

## The second camera keeps its identity [PARTIAL — host-tested, no board]

`secondary_input_id` is a `/dev/video` number, and a camera that is unplugged
and returns often gets another one. The saved composition therefore also holds
`secondary_stable_id`, the hardware identity of the camera that was chosen
(`savedCompositionSchema`). The rules are the main source's
([contract](../apps/backend/docs/agents/a-live-node-path-is-not-proof-of-the-operator-s-device.md));
the identity sits inside the composition, so the staged Apply, the launch record
and the restoration marker carry it with no field of their own.

- `setConfig` sets it when a second camera is named, from the camera that has
  that number then (`identifySecondCamera`). A layout-only edit keeps it. A page
  cannot send it, and no engine request carries it.
- `locateSecondCamera` answers with the camera's number now. Every Start (at the
  press, and again in `startStream` for every origin) and every live layout-only
  edit goes through it. A launch nobody pressed asks the engine for its camera list
  first, and a pressed one does when the engine has not confirmed the cameras
  ([contract](../apps/backend/docs/agents/a-live-node-path-is-not-proof-of-the-operator-s-device.md#every-launch-looks-its-cameras-up-again-partial--host-tested-no-board)).
  The source refresh also writes the new number into the saved composition, in place,
  so `composition_revision` stands and an edit already under way is not refused as
  stale.
- **One camera is not written to both places.** When the second camera becomes the main one, by
  Switch, in the source picker or by an applied live change, the main one from before gets the
  second place, as in the engine. Its number and identity go over as they were saved, also
  without an identity. Any other camera replaces only the main one. `noteSourceSelectionWrite`
  writes it by `layoutWithMain`, and the record of the running stream follows by the same rule.
- **Only a camera that is known to have the second place moves the pair.** It has the saved
  identity or, while an identity is missing, the saved number. Any other camera replaces only the
  main one. A layout saved by a release up to 2026.12.2 has no identity for its second camera, so
  its number tells it. When that number is not listed, another number can be that camera or not,
  and the pick is saved all the same.
- **The pair stays** when the second camera is picked and no camera can take its place: the main
  source is a test pattern or a network source, none is chosen, or the main camera was saved by a
  number alone that the picked one has now. A pick is refused as `composition_same_camera`, and
  Switch changes only what is on air and answers with `source_saved: false`. It answers the same
  for an input that CeraUI does not know, and the page says that the saved choice has not changed.
  The layout is not turned off by itself, except on an engine without layouts, which cannot run it.
- **A layout alone cannot name the main camera.** It is refused as `composition_same_camera` when
  both have the same identity, or the same number and no identity. While only one of them has an
  identity nothing tells, and it is saved.
- **A save with a camera and a layout is judged once,** as the pair it leaves, before anything is
  written or sent. A refusal changes nothing. One camera named for both places is refused, as the
  engine does. The second camera picked together with another opacity or position is saved for the
  next Start. Applied to the stream it is refused, because the engine changes the places only for a
  pick alone. If the saved cameras have changed by the time the engine answers, nothing is saved and
  the answer is `composition_stale`.
- **The limit.** The second camera is picked under a new number, and its identity is not known at
  that moment, because none was saved with it or no list has named it yet. Both places are then the
  same camera, and the next Start is refused until another camera is picked for one of them.
- **Another camera is never sent in its place.** When the camera is away and
  another one has its number, a pressed Start is refused as
  `secondary-unavailable` and a live layout-only edit as `source_taken_over`,
  with nothing sent. A launch nobody pressed (autostart, a profile restart, a
  restoration) runs the main camera alone. The saved choice stays, and the layout
  card shows the camera that has the number as a choice, not as the one selected.
- **A second camera that is away with its number free** is left to the engine, which
  refuses it. Nobody is there to press Start again after an autostart, a profile
  restart or a restoration, so these go on with the main camera alone, but only after
  that refusal. Not being listed is no reason to leave a camera out: the engine lists
  one some time after it was closed or plugged in, and waits for it at a Start.
- **A number the engine does not list can already be another camera's.** Its USB port
  tells (`usbPortOfNumber`), and then it is not sent.
- Such a launch raises "Camera X lost" once the main camera is live
  (`noteSecondCameraLeftOut`), also when a restoration drops a second camera the
  engine refused. The stream's record has it, so the warning outlasts a restart of CeraUI.
  The camera does not rejoin that stream when it returns. It is never left unsaid: when
  nothing is remembered under the camera's identity, the name is that of any with its serial
  (`lastName`), or else its number.
- **Two cameras can report one identity**, as two of a model with one serial do.
  The main source and the second camera tell such twins apart by the USB port, and
  are never moved onto the other one
  ([contract](../apps/backend/docs/agents/a-live-node-path-is-not-proof-of-the-operator-s-device.md#two-cameras-with-one-identity-partial--host-tested-no-board)).
- A layout saved by an older CeraUI has no identity. Its first confirmed Start
  that somebody tapped saves the one it showed (`noteStreamedSecondCamera`). A
  launch nobody pressed does not: another camera may have the number by then. If
  the main camera has it, or nobody, the main camera runs alone. The notice then
  names the camera that had the number, or the number itself when it can have been
  one of several.

Proof: `second-camera-renumber.test.ts` (real saves, Starts, live edits, hotplug,
a profile restart and a restoration against a socket engine that knows only the
cameras plugged in) and `CompositionCard.live.test.ts`. A live edit after a renumber also needs an
engine that moves its own layout to the new number.

## Free placement [PARTIAL — host-tested, no board]

The second input can sit anywhere in the frame: `composition.layout: 'custom'`
with `composition.rect` (fractions of the output frame, producer schema
`compositionRectSchema`). The rectangle travels with the rest of the
composition through `setConfig`, the apply-now transaction and Start, unchanged.

- `streaming.setConfig` also takes `composition_rect`, a placement: the
  backend writes `layout: 'custom'` and that rectangle onto the composition it
  has saved at that moment (`resolveCompositionWrite`, in the synchronous
  stretch before the first config mutation), so the sender never overwrites
  the second input or the opacity with a stale copy. A custom write without a
  rectangle keeps the saved one; a preset drops it.
- `streaming.setConfig` also takes `composition_patch`, one or more of
  `layout`, `secondary_input_id` and `alpha`, merged the same way onto the
  saved composition. The layout card sends every one-field change this way, so
  a tab with an older view never overwrites another tab's newer change; only
  turning composition on (the whole `composition`) or off (`null`) is
  absolute. A patch to `custom` keeps a saved custom rectangle, else takes the
  saved preset's rectangle (`presetRect`, shared with the frontend from
  `@ceraui/rpc/schemas`); a patch to a preset drops the rectangle.
- In the browser, composition writes, Start and Stop share a tab-local lane
  (`compositionWrites`). An ordinary live Stop waits for the in-flight write's
  reply, then for queued edits to save without applying live. If the write
  reaches the 30-second RPC timeout, Stop goes first. Queued edits get one save-only
  attempt on the same link. A refusal says the layout was not saved; a lost
  reply says it may not have been saved. There is no automatic retry. Start
  waits for the save attempt, not for it to succeed. Later queued transitions
  cannot send ahead of Stop. Other writes ask for `apply_now` based on the
  session at send time.
- **Required exception for an [automatic Start wait](START-LIFECYCLE.md#dispatch-checks-and-automatic-waits-exists-host-tested).**
  Only the Stop for a current automatic wait must send `streaming.stop` on
  the press, even with a layout save in flight. The save's reply, failure or
  timeout must not send it again. The browser must reject a stale press once
  it sees the wait end or a live stream take over.
  Keep the idle edit safeguards: cancel older queued transitions, invalidate
  stale edit callbacks and hold queued edits until both the save and Stop
  settle. Those edits remain save-only, with the same link and revision checks.
- A layout intent keeps the saved composition revision it was made against,
  even if a newer snapshot arrives before dispatch. The device accepts that
  revision or the exact preceding write from the same editing lane. An
  intervening change to the protected fields invalidates both, so even a lost
  first reply cannot make another tab's newer layout disappear. A geometry-only
  edit still merges onto a newer opacity, but such a save cannot vouch for a
  queued edit that needs the whole layout, so that edit is refused. The precondition travels in the
  socket envelope without changing the layout RPC payload. A stale write uses the existing
  not-saved notice. The device also checks the revision a staged Apply was
  derived from, including after a preparation wait and before writing the
  saved half of an acknowledged live change. The running snapshot still
  records what the engine actually applied.
- Before anything is written, a rectangle or a custom layout is refused with
  `composition_geometry_unsupported` when the engine does not advertise
  `composition-geometry`, and with `composition_rect_invalid` when it comes
  with a preset (also a preset named explicitly beside `composition_rect`, in
  `composition` or `composition_patch`), is missing, has nothing to place, or
  does not fit the frame (`compositionRectFits`: the engine's own rule, every
  side at least `COMPOSITION_RECT_MIN`). A placement or a patch while the
  device has no composition is refused with `composition_off`.
  `composition_unsupported` keeps its meaning.
- Live, the composed composition is staged as one apply-now change and kept
  only once the engine reports it applied; a refusal leaves the running
  composition saved.
- Live, a layout-only change (a preset, `custom`, the opacity or a placement;
  no second input named) is merged onto the composition the running stream
  was launched with, kept current by every applied live change, and
  separately onto the saved composition. The engine and the restoration
  record get the running result; `config.json` gets the saved one (the staged
  `saved_composition`). So a second input saved for the next start never
  reaches the running stream this way, and the running one never overwrites
  the saved one. The running stream is checked before the saved composition:
  with no inset running, the change is refused as `composition_off`. A stream
  with no launch record (one this process adopted after CeraUI restarted while
  it ran, as the `streaming-active` mock scenario boots) runs an inset nobody
  here knows, so the change is refused as `composition_running_unknown` before
  anything is written, also when another client has cleared the saved
  composition; the card and the
  designer tell the operator to stop and start the stream. Naming a second
  input, a whole composition, `null` and every idle change are unchanged.
- Under mocks, Start records the launch as a real start does, and a
  layout-only live change goes to `changeMockComposition`, so the mock stack
  applies it; other live changes still go to the engine client.

Proof: `composition-geometry.test.ts`, `composition-interleaving.test.ts`
(two clients with stale views, seeded and timer-free, idle and live with
Starts and Stops between the writes, against a reference model after every
step, and while live the engine runs exactly what is saved),
`composition-live-camera.test.ts`, `mock-start-composition.test.ts`,
`mock-composition-live.test.ts`,
`compositionWrites.test.ts`, `compositionSurfaces.test.ts`,
`CompositionCard.live.test.ts`, `LayoutDesigner.test.ts`,
`layoutRect.test.ts` and `apps/frontend/tests/e2e/layout-designer.spec.ts`. Owed on a board: a live
rectangle change through the RK3588 compositor, checked in a decoded output.

Initial candidate failures and harness errors are retained in private bundle
**opi-lifecycle-20260917**, not discarded. No new video-rate claim uses
`frames_emitted`. Installed hashes, config and engine state were restored;
browser idle, B booted/good, A good, budgets 3/3. No release, pin bump, merge
or plan-checkbox change is implied.
