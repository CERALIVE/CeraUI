<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## ONE-SHOT STREAM RESTORATION AFTER ENGINE DEATH [EXISTS]

Failed stop IPC now completes through an optional failure callback. Local sender
and listener cleanup runs on both outcomes, but a failure never publishes a false
idle acknowledgement. Restoration queries through the orchestrator's reconciliation
seam, so authoritative engine idle retires `stop_failed` before new admission.
Its snapshot records the launched composition and never inherits a persisted one, and successful recovery retracts
an earlier recovery-failed notification. Hardware and mutation evidence are in
[`docs/COMPOSITION-LIFECYCLE.md`](../../../../docs/COMPOSITION-LIFECYCLE.md).

`noteConnectionLoss` retires a session whose control connection died (see SESSION
CONTROL CONNECTION above) and, until now, that was the end of it: systemd
restarted `cerastream`, nothing tried again, and wave3 measured **0/6**
stream-level resumptions after a SIGKILL. `modules/streaming/armed-stream-marker.ts`
(the durable state + the PURE gate table) and `modules/streaming/stream-restoration.ts`
(the wiring + the runner) close that, with a deliberately narrow guarantee:
**exactly one restart attempt, scoped to the current boot.**

**The ARMED-STREAM MARKER is `stream.armed.json`**, written at the orchestrator's
`transition("streaming")` outcome gate — the SAME commit point todo 22's
`noteStreamedSourceCommitted` hooks, through a second dep (`onStreamArmed`)
rather than more work inside the first, because the two answer different
questions and each has to be provable alone. It carries the stream-defining
config snapshot plus the current `boot_id`, and nothing else that matters.

- **The snapshot is the RUNNING config, not `config.json`.** A save with no
  `apply_now` persists a restart-requiring field while the live session keeps
  encoding the previous one, so restoring from disk would apply an edit the
  operator explicitly deferred to their next start. `startStream` therefore takes
  an optional `configOverride` (absent for every other caller — byte-identical
  behaviour) and restoration passes the snapshot. Arming reads it from the launch
  pin, the request the launch actually sent to the engine (composition, balancer
  and failover policy included), so a restoration re-arms what it relaunched and
  never a value saved since. The restored ceiling is sent to the engine but
  does not replace a bitrate preference saved for the next manual Start.
  A field the snapshot omits launches unset rather than from `config.json`.
  The one exception is a marker from before the mix was
  recorded, which takes the saved mix and backend (below).
- **It keeps the picture's size.** `locked_size` stands beside `picture_shape`,
  from the Start reply or the applied change that locked it, and the restoration
  sends both, so viewers get the same picture back for widescreen, vertical and
  match the feed. A marker written before the size was kept computes it for
  widescreen and vertical. A matched size cannot be computed and there may be no
  picture to measure, so that marker restores as widescreen, raises
  `notifications.pictureShapeNotMatched` and leaves the saved choice alone.
  `saved_picture_shape` and `saved_resolution` note what was saved when the size
  was locked; a profile restart compares them with what is saved then.
- **It notes a second camera that is missing since the start.** A launch nobody pressed can
  go on with the main camera alone. The snapshot then has no `composition`, and
  `second_camera_left_out` has the layout and the camera's name, until that camera or
  another second one is on air. It is for the warning only
  ([capture events](capture-events.md)): no launch sends it.
- **Its audio is the running audio.** The marker is written once, so a live audio
  change the engine acknowledged is written into it and into the launch pin that a
  later arming reads (`followLiveAudio`): gain, mute and delay of the mix
  (`setAudioMix`), the live delay (`reloadAudioDelay`, only the value the engine
  applied to the running stream) and a switch to or from the
  silence leg (`switchAudio`, restored without audio). A refused change, or an answer
  that arrives for the session before, changes nothing. A save for the next Start
  never reaches it, and a live `reload-config` restates the running delay. After a
  backend restart the adopted stream has no pin, so the marker alone follows its live
  delay and silence; its mix cannot be edited live. For audio-delay admission only,
  the recorded launch audio can be read back when the same boot and the producer's
  reserved Start UUID match the adopted stream. The UUID is separate from the
  diagnostic `session_id` counter and does not change the restore/adopt decision.
- **An unmatched camera microphone stays unmatched.** The private `auto_audio`
  record keeps the camera decision and any ambiguous candidates. With no
  match, the marker carries the valid `Auto` pick for admission, but dispatch
  omits the primary device again. A later match cannot add a microphone to
  a silent stream or to its recorded mix. Explicit `No audio` still uses
  `mode: "none"`. A verified microphone keeps its physical identity and
  follows its proven address. An acknowledged live switch clears the old
  Auto decision. Older markers without the field retain their prior meaning.
- **A restoration is a Start like the others.** `restoredStartAudio` builds its
  snapshot from the marker, `validateConfig` and `startStream` take it, and the launch
  runs inside `whileInFlight`: an absent microphone is waited for, a re-enumerated one
  is addressed by its new id, and the Bluetooth microphones are listed for the
  recorded backend. The real probe looks for a known stable-identity successor on
  each wake; the engine adapter reads the selected IDs again after subscription
  and any scoped Start preparation, immediately before sending Start. The snapshot
  still owns backend, codec, delay and applied mix values; discovery never
  substitutes an unrelated saved pick. A marker from before the mix was recorded
  leaves the mix and the backend to the saved ones.
- **It follows network changes like a Start.** The launch registers the same
  `followNetworkChanges` listener as `session.start`, so an adapter that appears
  later is published and the sender reloaded. A refused launch or a retired
  session removes it.
- **Only fields the engine proves it applied follow it** (per cerastream source):
  `set-bitrate`, the ceiling unless `source-fixed`; `reload-config` with no live
  target, the ceiling only when `bitrate_control` is `encoder`, the failover policy
  and the unsigned delay `delay_ms` (it echoes balancer, SRT latency and
   `delay_ms_signed` without applying them, and `applies` speaks only for the audio
   backend). A delay write requires the current negotiated session and a
   settled local lifecycle. A confirmed Start or ordinary adoption identifies
   the session but does not prove its current graph is playing. For an authority
   peer, each write opens a fresh connection to the bound engine instance,
   requests an authority snapshot, and requires the bound stream to be playing
   with no capture transition or Stop accepted. A provisional rebuild has no
   playback proof. The read and scoped write share the connection; a newer
   lifecycle edge or a lost connection invalidates its proof. For confirmed
   legacy sessions, the Start acknowledgement or concordant streaming status
   supplies the legacy evidence, unless current status contradicts it. Legacy
   writes send only `delay_ms` and refuse a negative value unsent. A `live_only` write to the
  stream bound under lifecycle authority (its `stream_id`), only the
  `delay_ms_signed` of a `live: "applied"` reply, and nothing at all without a bound
  stream; `set-audio-mix`, the per-input
  values it wrote; `switch-audio`, the leg it rebound; `switch-input`, the active
  input (the pipeline stays as launched); `change-config` `applied` and a proven
  reconciliation, exactly the delta sent (`changeConfigDelta`). Every other field
  stays as launched. A reply counts only for the launch it answers
  (`launchedStreamToken`: a launch or a Stop moves it, a follow never) on the same
  engine client; a live delay's also needs the same bound stream. Apply-now, reconciliation and the switch write the marker BEFORE
  `config.json`; a crash between leaves `config.inflight.json` for apply-now,
  whose reconciliation writes both again. Limit: if the backend dies between an
  acknowledgement and the marker write, the marker keeps the previous acknowledged
  value; closing that needs an acknowledgement journal per live writer.
- **It asks a camera only for what that camera can do.** A live switch changes the camera
  alone, so the recorded pipeline, format and size are the ones for the camera before, and
  the engine refuses a Start that its camera cannot do. `preset_camera` names the camera
  they were chosen for. It is written at the first switch and removed by an Apply that names
  a camera or a format, which is the engine's own rule (`mode_owner`). For any other camera
  the restoration takes its default format and the closest size it has (`fitToCamera` in
  `streamloop/launch-config.ts`), never a format saved for the next Start, and names it as
  the new `preset_camera`. After a switch there and back everything is sent as launched, as
  far as the camera still can: an Apply can have set a size that only the other one has, and
  a camera can come back with other formats. Then it gets the closest size, and its default
  format when it has lost the one of the launch. A switch clears the orientation in the
  record, so `preset_camera` keeps that as well. What was launched is also sent for a
  camera that has the number of a lost one, when it can do it, while the engine does not
  say what the camera can do, and for HDMI, which the engine opens in its signal whatever
  size is asked. `locked_size` stays in every case, so viewers get the same picture size.
- **A marker that cannot be kept true is retired.** A failed marker write (arming,
  a follow, the attempt stamp, the shutdown stamp) clears it rather than leaving an
  older stream to restore. Clearing deletes the file; an undeletable one is emptied
  in place, which reads as no marker after any restart; if that fails too, this
  process never restores it and logs an error. So an operator Stop is not restored
  by a same-boot backend restart unless the filesystem refuses both.
- **A refused layout never loses the primary.** If the engine refuses the restored
  layout (`secondary-unavailable`, `composition-unsupported`), the same single
  attempt launches the primary input alone, and the re-armed marker records that.
  Covered by `tests/no-audio-start.test.ts` through the real marker, writers,
  runner and launch; the schedule model is in the restore-marker evidence.
- **It is schema-parsed on WRITE, not only on read.** The snapshot is built by
  copying from the runtime config, which also holds `password_hash`, `ssh_pass`
  and `remote_key`; Zod strips everything outside the declared shape so a future
  copy-loop mistake cannot put a credential on disk. Do NOT "simplify" the
  write-path `parse()` away — it is the credential barrier, and a test asserts it.
- **The legacy `session_id` is diagnostic, not proof of ownership.** On adoption,
  `CerastreamBackend` reports the instance from `hello.instance_id` when present.
  It reads `stream_id` from status, falling back to `attempt_id` if available.
  Only a `stream_id` with lifecycle authority binds a targeted Stop on adoption.

**Adoption comes before relaunch.** When the engine is streaming and
`getStreamingProcesses()` reports a local sender, the runner keeps the adopted
stream instead of starting another.

**A missing local handle does not prove sender loss.** `srtla_send` can survive
a backend restart. If the runner sees an adopted stream but no local sender,
it checks ownership before and after judging any pending config change. The
orchestrator checks the launch evidence below before allowing a `sender_loss`
Stop. The runner needs an idle engine before it can restore from the marker.

- For a pending change without a receipt, reconciliation polls within a 15 s
  budget. An undecided change keeps its marker for the next reconnect.
- The runner can request this Stop before modem recovery finishes, including
  when `judgeAdoptedStream()` reports a late adoption. The local `processExited`
  flag starts true at boot. A `dead` health reading is not proof that the old
  sender exited. Operator Stop stays available.
- A stream that was live starts again with the snapshot it ran with, through the
  ordinary launch, so link changes and telemetry work as after any Start. A managed
  stream gets its receiver pair only if the control channel is already back; otherwise
  it returns over IPv4 at once, like autostart, and takes IPv6 links at its next Start.
- The relaunch waits inside the 10 s undecided window for a network link, or for the
  receiver's own network when its address is local, since a backend that just started
  may not have seen its links yet. A restoration after an engine death does not wait:
  its process already knows them.
- No marker, which is what an operator Stop leaves, means it stays stopped. That
  includes a press the engine's quarantine refuses. An admitted Start from the page or
  from remote control clears it too, even when that Start fails: the stream before must
  not go live in place of the one the person chose.
- If `sender_loss` is refused, the runner returns `adopted` without stamping
  the marker or reporting a failed recovery.
- **No local sender is not enough on its own.** With the launch guard installed, the
  automatic Stop also needs a committed launch record that matches the observed
  session and proof that its sender is gone. With no record, the upgrade check must
  have passed instead. Either way the boot must be verified, and the stream must keep
  the same identity and owner while the pending change is judged. A marker from another boot
  or attempt also forbids it. When a different stream appears, that stream is
  adopted and left alone.
- A failed process read leaves the stream protected. The periodic session check
  looks again, and the marker is not spent. A temporary launch hold or raised
  recovery barrier likewise restarts the 10 s undecided window. See
  [the restart hold](../../../../docs/START-LIFECYCLE.md#launch-record-and-restart-hold-exists-host-tested).
- An operator Stop interrupts every wait in the run. While the run is eligible and
  waiting, status reports `automatic_start_pending: true`.

**Restoration fires only when ALL of these hold**, and each is independently
blocking (one test per condition, each proven load-bearing by neutering it):
marker present ∧ engine authoritatively IDLE ∧ `marker.bootId === current boot_id`
∧ not cleared by an operator stop ∧ no planned-shutdown stamp ∧ no prior attempt.

**STOP-CAUSE PLUMBING.** The engine-loss path calls the SAME
`stopStreamSession()` as an operator Stop, so the stop now carries an explicit
`StreamStopCause` and the orchestrator reports it from the INTENT, ahead of the
outcome (an operator who pressed Stop meant it whether or not the engine
answered, and a stop parked behind a config-change transaction must not leave the
marker armed for the minute it waits). `operator` CLEARS the marker;
`engine_loss`, `reconfigure` and `sender_loss` PRESERVE it. A parked stop replays its own
recorded cause on release.

**`boot_id` fails CLOSED.** An unreadable `/proc/sys/kernel/random/boot_id` is
treated exactly like a mismatch, and a start that cannot read one arms nothing at
all. Failing closed costs a restoration; failing open auto-restarts a stream
across a power cycle, which is a separate product decision and out of scope.

**The planned-shutdown flag is stamped ONTO the marker**, not kept as a
standalone file, so it can never outlive what it suppresses: no armed stream
means nothing to write, and the next armed stream starts from a clean marker. A
separate flag needs its own clearing rule, and getting that wrong disables
restoration permanently and silently. The update continuation writes it only
AFTER direct cache cleanup and space admission succeed, immediately BEFORE the
detached transaction launch; `startSoftwareUpdate()` stays synchronous and writes
no marker. A preflight refusal preserves the marker and atomically publishes
`updating: null` with `update_preflight_failed`. The `system.reboot`/`system.poweroff`
procedures retain their existing stamp timing. The update case is the real one: an
apt update restarts `ceralive` WITHOUT changing the boot id, so a stream armed
before an engine crash earlier in the same boot would otherwise be restored by
the post-update backend.

**`unknown` triggers NEITHER, with a declared sub-deadline.** The engine answers
`unknown` both while it is down and while a probe is transitional, so the runner
polls at `RESTORATION_POLL_MS` (1 s) for up to `RESTORATION_UNKNOWN_DEADLINE_MS`
(10 s). Resolving to `idle` proceeds to eligibility, resolving to `streaming`
adopts, and expiry writes a terminal `stream_recovery_failed{runtime_state_unknown}`
that does NOT re-arm on a later restart. A busy LIFECYCLE (a config-change
transaction settling, a stop finishing) waits the same way rather than racing it.

**ONE-SHOT IS THE FEATURE.** Each marker gets ONE attempt, and both outcomes write a
terminal attempted-state onto it. There is no retry and no backoff; a device that
cannot restore publishes the reason. A restored stream
is a new commitment that arms a fresh marker, so the next restart or engine death
gets its own attempt. Typed events `stream_restored` / `stream_restore_failed`;
notifications `stream_recovered` / `stream_recovery_failed` (keyed operator copy in
all 10 locales; the machine-readable `reason` rides `params` and is never
interpolated into operator text).

**DECLARED RESTORATION BOUND: 30 s** (`RESTORATION_BOUND_MS`) from the reconnect
event, RECORDED per attempt (`elapsedMs` + `withinBound`) rather than enforced as
a second deadline — the launch already owns its own bounded retry machinery, and
racing a competing timer against it would report a healthy-but-slow start as a
failure.

**FOUR TRIGGERS, ONE SELF-SERIALISING RUN**: every adoption (`onStreamAdopted`), the engine-loss retirement
(`cerastream-backend.ts`, after revoking and retiring the local session; the
post-loss availability loop can observe unresolved lifecycle but does not run
restoration), backend boot (`main.ts`, immediately AFTER `reconcileStreamSession()`
so adoption has already happened), and the engine-reconnect BOOT heal. A second
caller JOINS the in-flight run.

**It does NOT move todo 22's `last_streamed_source` slot.** Restoration re-runs
the configuration that was already live, and `noteStreamedSourceCommitted` is
idempotent on the same source — so the slot is untouched by construction rather
than by a special case. Restoration deliberately goes through the ordinary commit
hook so that stays true.

**The two markers coexist and neither reads the other.** `config.inflight.json`
(apply-now transaction) and `stream.armed.json` (a stream was live) are different
files with different lifetimes; an engine that died mid-transaction legitimately
leaves both, and each is judged on its own.

Coverage: `tests/stream-restoration.test.ts` — the pure gate table with one case
per independently-blocking condition, the adopt/restore/neither discrimination
table driven through the REAL runner against REAL on-disk markers, the stop-cause
table, one-attempt-only in both outcome directions, planned-shutdown suppression,
boot_id mismatch, the credential-barrier assertion, the two-marker coexistence
pair, and the orchestrator commit/stop seams. Restart ownership and successor
protection are in `tests/stream-restart-ownership.test.ts`,
`tests/stream-restart-dispatch.test.ts` and `tests/stream-restart-replay.test.ts`.

