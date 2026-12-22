<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## STREAMING ENGINE SEAM [EXISTS]

`stream-session-orchestrator.ts` is the sole owner of public start/stop state.
UI, autostart, remote control, and set-profile restarts enter the same synchronous
admission boundary; only one launch can move `idle → starting`, and stop during
start cancels that generation before a later launch can be admitted. The legacy
`is_streaming` flag changes only after the awaited engine start confirms success.
The cancellable generation exists before the awaited D8 check. A Stop during
admission fences the later answer before OTA marking or launch; cancellation,
refusal and throws release the lifecycle lease. Every Stop caller reports its
intent before joining or parking cleanup. Operator intent requests marker disarm
and immediately revokes pending commitment and delayed arming authority;
engine-loss/reconfigure intent retains it. Cancellation settlement waits for the
parked Stop, rather than racing the engine mutex. Current subscription events
remain eligible to release the latch until the deferred Stop runs. Successful
marker removal prevents restoration across a fresh factory; marker I/O/corruption
is a separate recovery limitation. Joining operator cause is preserved
for cancelled launches and parked release. Restoration reads its marker after the
awaited runtime observation, not from a pre-await intent snapshot.
`operator-stop-intent.ts` provides a process-local monotonic intent token, not
engine evidence. Every operator Stop invalidates it even when joining cleanup.
Default restoration preparation checks it after imports, validation and IP
preparation; stale settlement publishes no recovered/failed outcome. Internal
Start checks the token after recovery/reconciliation waits, at commitment, and
through the final predicate given to both delayed bookkeeping/arming hooks.
Intent is cancellation authority, not evidence that the physical stream stopped.
The profile reconnect flight captures that intent before its machine Stop await
and checks it before submitting replacement Start; a joining operator cancels
the restart, not just the old session's marker.
The OTA sentinel follows physical liveness: retain through parked,
failed or unknown stops and clear only on confirmed idle/cleanup. Reconciliation
sets/clears that sentinel on authoritative streaming/idle and retains it on unknown.
Host regression coverage does not qualify image activation on either board.
At boot and after an engine reconnect, `reconcileRuntimeState()` subscribes to the
engine's actual status and adopts an engine-held session. Only concordant
`streaming` or `idle` status is authoritative. A successful subscription that sees
no event for 2.5 seconds remains UNKNOWN. The recovery socket requests a
snapshot only when its own capability read advertises `status-snapshot`.
Without it, an idle engine may remain silent. Query failure (including status
mode conflict), transitional state and contradictory fields also remain
`reconciling`. An explicit
operator Stop uses a fresh connection even without a locally owned session; only
its acknowledged idle reply clears protection. Reconciliation never Stops an
unknown engine automatically. Late events from a completed probe are fenced;
an adopted subscription instead follows current client/session identity and keeps
receiving subsequent status even when its original probe epoch expires. The additive
`status.stream_lifecycle` field exposes `idle | starting | streaming | stopping |
stop_failed | reconciling`; `is_streaming` remains backward compatible.
State-only composition seeds that projection from the owner before hydration:
retained protection is `reconciling`; absent/unprotected boot is `idle`. It does
not broadcast or wait for an engine query before server bind. The first safe
transition still broadcasts, including a same-state reconciliation.

The launch transaction owns rollback and phase deadlines. Rollback completion is
not idle proof: internal failure liveness is confirmed only before Start dispatch
or after the matching rollback Stop acknowledges idle. A timely Start refusal
known to precede `Starting` releases attempt-owned resources without sending
Stop: `already_streaming`, `audio.device_not_found`, and `params.invalid` only
when the request proves a dispatch rejection or a layout/rectangle shape
rejection on the audited engine schema. Typed
codes take precedence over the numeric fallback; neither bare `params.invalid`
nor video `device.not_found` proves the engine never claimed the request.
The original failure class/code is preserved. The owner invokes the same
bounded read-only reconciliation as at engine reconnect, with a fresh
subscription after launch rollback. Current concordant live is adopted and
current concordant idle clears protection. Silence, stale evidence and
inconsistent status cannot clear it or admit a replacement Start. An operator
Stop supersedes the observer. With `attempt-scoped-start` advertised on the
non-reconnecting launch socket, the transaction prepares one ID and submits it
on that same socket. The phase and outer launch deadlines share that
transaction's rollback. Ambiguous outcomes use `cancel-start` on a separate
handshaked socket, never global Stop. A Cancel receipt, `not_owner`, and
`start_cancelled` do not establish device-wide Idle; settle from the same
fenced read-only observation. Capacity refusal is typed and not retried.
An older schema known to predate scoped Start, or a successful capabilities
reply without the token, uses legacy Start. A failed or malformed reply
refuses Start rather than guessing. Before Start dispatch, the deadline can
only roll back launch-local resources; it cannot send device-wide Stop.
After a legacy Start has actually been dispatched, an ambiguous reply or
deadline can trigger a global Stop on the original non-reconnecting socket.
On a fresh legacy socket, automatic rollback requires a known engine instance
ID matching the launch socket's ID. If either ID is missing or they differ,
keep protection and reconcile without sending Stop. Matching IDs identify
the engine, not the stream. Scoped Start instead
cancels only its attempt, including on the outer deadline; `not_owner` does
not authorize another cleanup. Neither fallback is used to retire a lost
session control connection.
Boot recovery cannot displace a current runtime observer. Once that observer
loses its owner or operator-intent fence, a newer observation may proceed.
Connect/subscribe acquisitions and Start submission recheck launch
ownership. The retry runner starts the next connect attempt only after confirmed
rollback, caps attempts and elapsed
time, and exposes a cancellable timer to the same generation. Reporting suppresses
transient toasts only during existing update/restart/boot windows; terminal
failures are never suppressed and carry keyed 10-locale copy plus journal guidance.

After B3 integration, disruptive consumers must use `streamLiveness()` from the leaf `stream-liveness.ts`, not the
legacy `getIsStreaming()` boolean, for disruptive/update admission. It returns
`streaming | idle | unknown`; failed sentinel writes are unconfirmed, never latched
as protection, and retry on the next current streaming status as well as protection calls. Production initializes UNKNOWN
when the `/run` sentinel is present or unreadable. A fresh boot with positively absent
sentinel, an open launch guard and no surviving/adopted session admits Start and does not block package/OTA
admission. This empty baseline is not a claim that a silent engine reported idle.
An in-flight probe temporarily gates admission; its silent completion cannot create
standing protection on that empty baseline. Confirmed cleanup restores the same
baseline at any generation: engine-death restoration can relaunch after a silent
reconnect rather than wait for an idle heartbeat the pinned engine never sends.
Once a launch, adoption or uncertain
rollback requires protection, only positive current idle evidence releases it.
The remover reports clearance to the owner. Failed clearance retains UNKNOWN and
retries on the next acknowledged operator Stop or current idle status; leaf idle
also requires current sentinel absence. No Start may bypass that leaf veto.
Operator-cancelled admitted starts carry settled launch liveness and the cancelling
Stop's acknowledgement/cause. A settled pre-dispatch/acknowledged-rollback launch
plus acknowledged cancellation needs no blind second Stop. Uncertain settlement
retains protection; only an explicit operator cause permits unknown-engine Stop.
Read-only probes have a separate token and advance client epoch only on adoption,
so an unused probe cannot make a launched session deaf to later idle status. The
temporary subscription does not route lifecycle status: settlement uses the
newest accepted frame, not the first frame that wakes the probe. Confirmed
Idle retires ended-stream telemetry without routing a temporary status event.
Cached runtime evidence has the producing subscription's client/epoch predicate;
it is separate from display telemetry and invalidated at new Start, acquisition
and Start acknowledgement. Old-session idle and pre-Start replay cannot release
new-session protection. Missing current evidence stays UNKNOWN.
Queued bitrate/reload failures retain their submitting client identity; an old
connection rejection cannot retire a newly adopted subscription.
The orchestrator binds its live reader after initialization; the leaf imports no
runtime orchestrator dependency, so system/update consumers cannot create a cycle.
The existing update-refusal catalogs describe an active or unconfirmed stream and
the Stop confirmation path. Reboot removes the `/run` tmpfs sentinel; it does not
make a later silent IPC subscription an affirmative idle snapshot.
The Start taxonomy has no honest existing engine-state-unconfirmed member. With
wire changes forbidden, unknown still returns `busy`/`START_IN_PROGRESS`; a truthful
typed refusal and rendered Stop availability are owner/integration decisions, not
closed by this core correction. Production-path host tests cover these transitions;
cross-connection Stop versus in-flight Start and real media remain unqualified.

### Prepare fence and launch evidence [EXISTS; host tested]

An engine that advertises `prepare-start-fence` also returns a one-use
`prepare_handle` with its capabilities. CeraUI records that handle and the engine
instance before sending Prepare, so a lost reply can still be settled with
`fence-prepare`. A handle belongs to the socket that issued it. A fence offer
without scoped Start or without a usable handle refuses Start; it never falls back to
the unscoped request. A fence receipt proves that the reservation is retired, not that the
device is idle. Peers without the feature keep their existing scoped or unscoped
traffic. Release rules for each kind of peer are in
[START-LIFECYCLE](../../../../docs/START-LIFECYCLE.md#launch-record-and-restart-hold-exists-host-tested).

### Lifecycle-authority Stop [PARTIAL]

When the engine advertises `lifecycle-authority` (bindings `2026.12.0`, schema
`0.30.0`), `authority-stop.ts` settles Stop. Start binds the stream identity; Stop
sends one targeted Stop with its cause, and a person's press joining a profile or
loss Stop upgrades it with one `operator` write. Authority is sticky for the
admitted flight: a reconnect to a peer without the feature never falls back to
bare-Idle rules. That first failure (`authority_lost`, after the local sweep) keeps
protection, drops the binding and reconciles, so the next press uses the
replacement peer's own Stop. The backend remembers whether its peer speaks the
feature (Start, every runtime probe, a refused legacy Stop; forgotten on
control-socket loss). A Stop's facts are fixed at its press, before any await:
its cause (a person's press upgrades every admitted Stop at once, even one still
waiting on loss retirement), whether its peer spoke the feature, and the bound
stream it may target. Park decisions, the backstop, restart grants and the
caller's wait read that record, never the latest capability or binding, and a
parked Stop is released on it, never re-admitted. A Stop admitted with no target
only observes: another live stream is adopted through reconcile, and only a
fresh press may stop it. No untargeted Stop goes out without the carrying
socket's own negotiation: for manual Stop, an engine whose hello has no
instance ID (0.26) gets the same hello and Stop. Other engines answer
capabilities first. An engine that advertises the feature gets no untargeted
write (`authority_negotiated`), keeps protection
and is learned through reconcile. A runtime probe never adopts over
a Stop that is settling. The target's own Idle is not release proof. Vacancy needs the
engine's admission read with a real launch fence; the local sweep runs after it,
and admission is read again before Idle commits. While the same target stays live
(a profile Stop behind camera recovery) the wait is the engine's worst-case
transition bound; once it ends, a separate 25 s bound covers release and sweep,
and a sweep past it publishes nothing late. A Stop answered while its sweep still
runs (a lost peer, another stream, a deadline) keeps protection: reconcile, the
passive observer, an Idle frame and Start wait until that sweep ends, so learning
a replacement engine never clears protection while the old sender may hold its
port. Right after a CeraUI restart, before startup reconcile binds a live stream
on such an engine, a press has no target and writes nothing; a second press after
adoption stops it (an old engine still stops on the first). Another stream
confirmed live is adopted through `stopping -> reconciling`. Adopting a different
native stream retires the previous run's clock, capture transition and parked
requests before the new subscription publishes status. A legacy Apply display
that loses its owner sends `config-change` with the matching attempt and phase
`retired`; this withdraws progress without claiming a transaction result.
An upgrade socket may
send Stop only while its own flight is current. Engine-ended streams and failed Applies
get one passive observer; a parked Stop is released first, and an Apply terminal
is never release proof. `streaming.stop` answers within `STOP_DEADLINE_MS`; a
release still running answers `stopping`. A person's Stop is never parked behind
a camera recovery (the engine cuts it in); a parked machine Stop shares its
answer, never a restart. A person's or profile Stop naming the stream also cuts
into an apply-now change; that change goes out on its own connection naming
`stream_id` and `attempt_id`, with the change deadline as its request bound,
and rechecks the attempt before it writes. Until that change is committed or
abandoned, a Start waits and a save of its fields is refused. A lost socket's local retirement holds a Stop back at
most `LOSS_HANDOFF_BOUND_MS`. Status carries `stop_authority: true` beside the
lifecycle (a lifecycle frame without it means none); a browser Stop that saw it
never resends by itself for its whole life, even after a rollback clears it. An
older open tab keeps its one automatic resend: an accepted limit (owner,
2026-12-07). Peers without the feature keep the manual untargeted Stop
and the browser watchdog unchanged.

For an automatic profile Stop on a live legacy stream, capture the original
run before parking. Before sending Stop, require two known, matching engine
instance IDs and no contrary evidence about that run. A probe cannot grant
permission. If permission is missing or revoked, do not submit Stop. Keep
the sender protected and return `profile_restart_unconfirmed` without a restart.
This does not change targeted Stop, Start rollback or owned sender loss.

CeraUI uses `@ceraui/cerastream` (schema `0.34.0`). Coverage is
limited to host tests against a fake engine; hardware remains unqualified.

### Engine status snapshot [EXISTS]

Cerastream bindings `2026.11.4` (schema `0.26.0`) expose opt-in hydration.
The first status subscription fixes the socket mode, so reconciliation uses
a fresh socket and handles the latest delivered status, including a live
transition following the snapshot in the same read. Legacy producers use the
same observer without an opt-in flag. No status still means unknown.
If boot reconciliation sees a transition before CeraUI adopts a session,
the periodic control check retries reconciliation even without a session-loss
record. Reachability alone does not settle it; the same ownership-fenced
observer must obtain a decisive snapshot from the current engine.

The `StreamingBackend` interface (`modules/streaming/streaming-backend.ts`) has
**one** implementation behind the seam (the legacy ceracoder engine is fully
retired):

- `CerastreamBackend` (`cerastream-backend.ts`, Task 32) — the Rust `cerastream`:
  every op is a structured JSON-RPC call over the control socket via the
  `@ceraui/cerastream` workspace client. Config
  is the unified config serialized by the binding + pushed over IPC (no INI);
  errors arrive as **structured** Tier-2 events mapped onto Task-7's code table by
  `cerastream-error-mapping.ts` (zero stderr regex on this path); telemetry /
  device / status events are bridged into the existing `status` broadcast, and the
  engine telemetry snapshot is surfaced through the optional `getTelemetry()`
  hook. cerastream is systemd-owned (ADR-0005) — CeraUI connects, never spawns, so
  `start`/`stop` drive the pipeline over IPC. Additive cerastream-only RPC
  passthroughs (`switchInput`, `listDevices`) live on the concrete class, off the
  frozen seam. All effectful collaborators are injected (`CerastreamBackendDeps`)
  so the contract suite drives a real backend against an in-memory fake client.

**Engine selection** is the `engine` flag in `setup.json` (`"cerastream"` only,
schema in `helpers/config-schemas.ts`; a persisted legacy value is coerced to
`"cerastream"` at parse time with one warning — boot never crashes on it). Every
streaming call site still routes through `getStreamingBackend()`
(`streaming-engine.ts`) so a future engine can slot in behind the same seam.

The client lives in `packages/cerastream` and builds without a sibling checkout.
`tests/cerastream-bindings-skew.test.ts` guards the exact imported surface against
drift on a version bump.

Contract coverage: `tests/streaming-backend-contract.test.ts` runs the
structural contract over the production singleton + the cerastream behavioural
contract, error-mapping, status-bridge, passthroughs, engine-crash, and engine
selection.
