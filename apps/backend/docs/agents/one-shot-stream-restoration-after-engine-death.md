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
- **The engine session id is DIAGNOSTIC ONLY and can never be a gate.** Four
  facts, each re-verified against current code rather than inherited: the
  adoption seam answers `"streaming" | "idle" | "unknown"` and nothing else
  (`streaming-backend.ts` `EngineRuntimeState`); `CerastreamBackend.start()`
  parses the engine's `StartResult` for its `state` alone and drops the
  `session_id` it really does carry (`grep session_id` across the backend hits
  test fixtures only); the engine's `Event::Status` carries no session identity
  (only the unrelated `Event::Preview` does); and the engine's ids are
  process-local counters (`format!("cs-{}", inner.counter)`), so a restarted
  engine re-issues `cs-1` for a DIFFERENT session — comparing them would be worse
  than not comparing them.

**ADOPTION WINS FIRST, FOR A STREAM THIS PROCESS SENDS.** The runtime-state check
runs ahead of every marker gate: if the engine reports ANY streaming session, no
second one is ever launched beside it. With a live sender the session is adopted via
the existing `reconcile()` path and restoration does not happen. A marker survives a
backend restart exactly as it survives an engine death, and only the engine can say
which occurred. Asking about the marker first is how a device ends up with two
sessions.

**A STREAM NOBODY SENDS IS ENDED, THEN JUDGED.** `srtla_send` is a child of the
backend and dies with it, on a restart as on a crash, while the engine keeps encoding
into a port nobody listens on. Adopting that session showed "streaming" with no video
until the operator pressed Stop and Start. The runner therefore asks
`getStreamingProcesses()` and, with no sender, first lets a config change cut short be
judged against the running encode, then ends the session with the `sender_loss` stop
cause and judges the marker like after an engine death. A change still undecided after
its own 15 s bound keeps the previous settings. Losing only the engine's control
connection retires the sender too, so it takes the same path, and
`judgeAdoptedStream()` covers an engine that answers only after a run settled: every
adoption is judged, whichever observer made it.

- The session is ended BEFORE the recovery barrier: a Stop needs no modem, and until
  then the page shows a stream nobody sends. Health reads `dead` meanwhile
  (`processExited` is true from boot and once the engine connection is lost, never for
  an operator Stop's own sweep), it is sent with the adopted status, and the page shows
  **Not streaming** and the red health word instead of **Live**; Stop stays available.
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
- A session the engine will not end is reported as a failed recovery, never joined.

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
pair, and the orchestrator commit/stop seams.

