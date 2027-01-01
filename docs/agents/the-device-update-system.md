<!-- Relocated from AGENTS.md when merging main into update-system-overhaul -->

## THE DEVICE UPDATE SYSTEM [EXISTS; capable-image paths PARTIAL]

The update orchestrator, `apps/backend/src/modules/system/update-orchestrator/`,
tracks package discovery/install, OS staging/activation and slot mirroring for
its own path, alongside legacy package-update RPCs and a periodic loop; D8
supplies stream-start admission against its tracked phase. The implementation reference is
[`docs/DEVICE-UPDATES.md`](../DEVICE-UPDATES.md); the backend's load-bearing
rules are in [`apps/backend/AGENTS.md`](../../apps/backend/AGENTS.md) → THE UPDATE
ORCHESTRATOR. The feature notes, stated at the level a CeraUI change needs:

- **[EXISTS] Orchestrator.** `reduceOrchestrator` and `runtime.ts`; state and
  persistence reference: [`docs/DEVICE-UPDATES.md`](../DEVICE-UPDATES.md).
- **[EXISTS] D8 admission.** Detailed table:
  [`docs/DEVICE-UPDATES.md`](../DEVICE-UPDATES.md#d8-stream-admission).
  See "D8 stream/update admission: what it does NOT cover" under Known gaps below.
- **[EXISTS] Schedule and idle.** 6 h package / 12 h OS checks with jitter and a
  24 h-capped backoff, gated by `packagesAuto` / `systemAuto`. Scheduled installs
  wait for idle (`getIdleStatus()`: 30 minutes without stream, preview, start
  lease, remote command or UI heartbeat, inside the configured window). Remote
  presence is a five-minute command-recency heuristic, not true presence.
- **[EXISTS] Settings, capabilities and RPCs.** `system.getUpdateSettings`,
  `setUpdateSettings`, `getUpdateCapabilities`, `checkUpdatesNow`,
  `installUpdatesNow`, `allowCellularOnce`, `getUpdateDetails`. Launch limits:
  D8 Known gaps (f) below.
  The channel selects system images only, defaulting to beta. Packages always
  use stable APT. `update-image-channel.json` holds the image choice while the
  original six-key settings file keeps `channel: "stable"` for older CeraUI
  after rollback. Its private `allowSystemDownloadsOverCellular` field supplies
  download consent; a missing field means false regardless of the old check-only
  preference. Legacy files migrate once; explicit consent and Stable image choices
  survive restarts and v2026.11.1 rollback because its writer leaves the sidecar alone.
  OS manifest checks always run over cellular. The system cellular switch
  permits bundle/kernel downloads; otherwise an exact one-time approval is
  required. Candidate approval is computed at use, never persisted from the switch.
  Queued OS/kernel downloads re-read consent at dispatch; a successful switch
  revocation invalidates captured permission across preparation awaits. Read
  errors refuse download, while exact-candidate one-job approval remains valid.
  Deferred package checks cannot starve OS checks in the idle scheduler.
  A first image offer waiting for cellular download approval also permits due
  package checks. The image candidate and pending approval survive package work;
  OS staging still requires approval and discovery re-admits the held offer.
  Optional details fields expose check deferrals, consecutive failures and an
  unpublished image channel; older backends may omit all three observations.
  See [Settings](../DEVICE-UPDATES.md#settings) and the
  [durable placement map](../CONFIG_PERSISTENCE.md#durable-device-config).
- **[EXISTS] Updates dialog and global surfaces.** Settings → Software Updates
  shows Packages, System image, Kernel, Slots, Automation, Over cellular and Update
  connection, gated by `updateCapabilityView()`; a legacy image states the limit
  instead of hiding it. `UpdateOrchestratorBadge` shows a busy update app-wide;
  `live/UpdateRefusalBand` warns before Go Live (live push first, typed refusal
  as fallback).
  The Kernel section requires capable mode plus `kernel-apt-stage`; mocked RPC
  browser proof and the EN/es-419 label handoff are in the
  [kernel UI contract](../DEVICE-UPDATES.md#kernel-update-dialog-exists----browser-tested).
- **[EXISTS] Recovery.** Quarantine of exact failed candidates
  (`quarantine.json`), restart of stale services after one quiet minute with a
  protected-unit list, and keyed update notifications. Contract:
  [`docs/UPDATE-RECOVERY.md`](../UPDATE-RECOVERY.md).
- **[EXISTS] Package progress.** APT gets no telemetry descriptor, so reading
  progress can never stall or fail it: the phase and number come from the
  unit's own stdout transcript (the plan, `Get:`/`Fetched`, dpkg's
  `Unpacking`/`Setting up`), capped at 99, and only a successful result shows
  100%. A running transaction's phase and number never move back in the
  overlay, across a backend restart included (Settings holds within one
  continuous run of frames and follows the device's state after the restart's
  gap); a number that cannot be confirmed live (unreadable transcript, dropped
  connection) is not shown. See
  [Package update progress](../DEVICE-UPDATES.md#package-update-progress).
- **[EXISTS; host-tested] Outcome after a restart.** A tab that missed an
  install's result asks the device, read-only, whether the exact instances
  that install's own frames carried (`updating.targets`: name, architecture,
  version before) are installed and configured (`system.updateOutcome`); a
  frame with another `updating.run` is a new run; the read-back success says
  **Packages installed**, never **Successfully Updated**; the fixed-name
  unit's exit is only an unattributed hint, never **Update Failed**; unit
  handling stays main's.
- **[EXISTS; host-tested] Download-hold notice.** Genuine D8 package/OS
  interruption captures an opaque attempt before awaits and publishes through a
  detached macrotask and separate strict ledger. Committed intents rehydrate and
  retain acknowledgement; pre-ledger backend death can lose that informational
  notice without losing the safe offer transition. Hold wording in all ten
  locales does not prove media launch or physical network quiescence. See
  [`durability and scheduling limits`](../DEVICE-UPDATES.md#download-hold-notice-exists-host-tested-board-qualification-owed);
  installed both-board proof is still owed.
- **[PARTIAL] APT all-package scope.** Origin-filtered, exact `name=version`
  installs under one flock. Active only on an image declaring `apt-all-packages`;
  legacy images (`features: []`) keep the exact-name
  15-package roster. The repaired package-policy join and flock-wrapped systemd
  identity were exercised on bench-enabled Rock 5B+ and Orange Pi 5+ boards;
  packages installed, but both installs ended in sticky
  `failed / commit_unit_absent_on_resume`. The legacy completion exit ran before
  the orchestrator persisted `COMMIT_SUCCEEDED`. On this branch a capable,
  orchestrator-owned completion now persists `restarting-services` before exit;
  the fixed build has **not** been re-proven on a board. See
  [`docs/DEVICE-UPDATES.md`](../DEVICE-UPDATES.md) for the ordering and the
  unchanged fail-closed resume rule.
- **[PARTIAL] Signed OS agent.** CMS-verified channel manifests, RAUC staging,
  authenticated discovery distinct from strict installation admission: an
  unexpired current pointer (at any serial watermark), or a non-quarantined
  consumed pointer positively older than booted at exactly the stored serial,
  succeeds with no candidate and normal check cadence. Discovery never advances
  the serial watermark; newer replayed targets still refuse. Trusted-current
  discovery clears only obsolete equality/replay OS-check refusal notices.
  Staging revalidates through strict admission. These discovery regressions are
  hermetically tested, not hardware-qualified. The agent also handles
  deferred activation, post-boot verification by that boot's healthcheck
  verdict (a new slot failing before `mark-good` stays `os-verifying` until the
  bootloader falls back, which is then quarantined as a rollback; a slot marked
  good whose healthy record cannot be written waits in `os-verifying`
  indefinitely, blocking checks, installs and the mirror but not streams). Needs `apt-all-packages` +
  `rauc-verity-streaming` and the release-only `/etc/ceralive/os-release-version`
  stamp. The leaf's RFC2253 issuer is pinned to the production RAUC intermediate
  (`CN=CeraLive RAUC Intermediate CA,O=CeraLive`) or the persistent bench RAUC
  intermediate (`CN=CeraLive RAUC Bench Intermediate CA,O=CeraLive`); root-direct
  and other intermediate signatures are refused after CMS verification.
  Channel lookup maps only exact physical RAUC compatibles:
  `ceralive-rock-5b-plus` → `rock-5b-plus`, `ceralive-orangepi5-plus` →
  `orange-pi-5-plus`. The signed pointer still has to state that product board
  and the unmodified physical compatible exactly; the bundle is installed only
  after RAUC validates its own compatible. The Orange Pi drill pointer still
  needs the separate image-publisher repair and a newly installed CeraUI binary
  before OS staging can resume; this source fix is not board validation.
- **[PARTIAL] Lagged slot mirror.** `slotSyncGate()` with eight typed refusals,
  then the image's `ceralive-slot-sync.service`. Needs `slot-sync`.
- **[PARTIAL] Update transport.** `selectUpdateTransport()` plus
  `updatePinController` (UID-scoped route, 15-minute failover hold). The OS agent
  and, on an image declaring `transport-uidrange`, every package transaction
  (refresh, discovery and install) use it; other images keep the unbound apt
  reachability preflight. Pinned APT is fixture-tested, not board-proven.
  DNS is not pinned. A verified-TLS 404/410 on the expected OS channel signature
  proves the uplink while the pinned manifest fetch reports no publication; it
  cannot become a captive-portal or `no-transport` verdict. The corrected build
  is not yet board-proven. See [`docs/DEVICE-UPDATES.md`](../DEVICE-UPDATES.md).

OS staging now detects pinned-path loss independently of RAUC progress and
refreshes transport selection only after positive writer recovery and pin
teardown, within one three-pair budget. A PID-1 guardian retains the shared
flock through CLI failure, recovery and backend death. Receipt/serial writes
and `OS_STAGED` publication share a synchronous attempt fence under that lock;
startup reconciliation keeps uncertain ownership closed without delaying the
control server. These are hermetic implementation claims, not a device drill.
Publication retains the active attempt until producer release settles; a matching
unsafe release failure remains terminal even after `OS_STAGED`, with the receipt
retained and activation refused. Invalid present recovery metadata preserves the
original file and a terminal startup outcome, never first-boot idle. Manual unsafe
confirmation requires a settled attempt, matching failure reason, one of the two
typed unsafe OS outcomes and positive proof; rejection retains the unresolved notice.
RAUC's bootloader-selected `boot_primary` is retained separately from slot state:
unknown, ambiguous, target-selected or changed activation identity refuses admission,
recovery and final settlement. An inactive slot alone is not a writable target.
Admission rechecks the live producer after reading job files; queued startup
reconciliation cannot adopt that exact attempt while its producer is running.
Preparation-only and acknowledged-release orphans settle only under a separate
short-lived reconciliation flock with fresh writer/resource/activation proof.
Live guardians keep ownership; unknown or foreign state keeps admission closed.
Absent orphan units are recognized by the exact parsed `LoadState=not-found`
property, not by whole-output equality. A previously owned NBD device retains
its tracked identity while configured, even if its creator PID is reused.
Shared admission observation refuses after 10 seconds; that deadline neither
releases a writer nor proves retirement. Late observations cannot change the
expired caller's verdict or clear a replacement probe.
See [bounded failover](../DEVICE-UPDATES.md#bounded-os-staging-failover-partial--hermetic-proof-hardware-drill-owed)
and [lock recovery](../UPDATE-RECOVERY.md#os-staging-lock-and-startup-reconciliation).

A private durable unlaunched-settlement witness now has a state-side consumer.
Future attempts retain optional persistence-only `osStageRecovery.attemptId`;
startup, ticks and manual admission require its exact candidate/attempt plus a
current-boot witness and fresh readiness. Interrupted attempts count once;
already-counted unsafe records keep their count and become operator-only.
Legacy D8 records without that identity remain unsafe. Guard/state integration
is implemented and fixture-tested; board qualification is owed. Settlement and
new-attempt admission share the control lease, compare authoritative recovery
identity and retain admission closure until settlement is durably persisted.
Runtime control-lease acquisition is unconditional: device detection and
development/mock environment settings cannot select a held no-op. Hermetic
tests inject `acquireTestOsStageControl` through the existing dependency port.
Startup is single-flight and hydrates missing recovery notices without replay
remove/show churn; see
[witness settlement](../UPDATE-RECOVERY.md#unlaunched-settlement-witness-partial).

Known gaps, recorded rather than smoothed over:

- **Nothing dispatches `RESET`.** A root-only packaged maintenance tool can
  adjudicate only `failed`/`commit_unit_absent_on_resume` on the current slot,
  after an inactive/effectively masked backend and durable plan-bearing receipt.
  A failed OS stage is not sticky by default: typed `automatic`/`operator`
  failures return to `os-available` under a bounded retry budget, and an
  `unsafe` one (or an older build's exact `rauc_install_failed`) leaves
  `failed` only on positive OS evidence that the RAUC recovery adapter must
  supply through the guarded job's positive quiescence proof. Every other sticky failure still has no product clearance path. The
  tool's root/systemd/APT end-to-end board proof is owed; see
  `docs/UPDATE-RECOVERY.md`.
- **D8 stream/update admission: what it does NOT cover.** This is the one
  canonical statement of D8's limits; the other D8 descriptions point here. D8's
  guarantee (`admitAndPrepareStreamStart`,
  `update-orchestrator/runtime.ts`) covers a package unit the
  orchestrator launched itself, whose systemd unit already exists, without the
  deferral in (b), and is tracking in `downloading`. Before the package-unit
  stop it does a forced-fresh wire read and the commit-stage probe; on a wire
  `installing`/`success` or a positive probe it refuses with
  `update_in_progress` and stops nothing (the probe fails closed, e.g. on an
  unreadable process list for a running unit, or a throw). The remaining
  exposure of that unit is the check-then-stop gap (capable image,
  two-stage unit) or the gap before the dpkg spawn (non-capable image,
  single-stage unit). The cases below are outside that guarantee; they are
  launch/admission integration gaps, not fixed by the probe.
  (a) The Packages section requires a current-link capability answer and, for
  capable images, a received orchestrator phase. Unknown/failed/in-flight reads
  disable the trigger and confirmation and direct surface calls dispatch nothing;
  close/link loss revokes authority, old replies cannot restore it, and a failed
  read uses the existing details Retry. The display declaration stays during a
  re-read, separately from install permission; settings/details do not delay the
  capability answer's authority. Capable + `apt-all-packages` + phase
  `available`/`awaiting-idle` uses package-scoped `system.installUpdatesNow`, with
  tracked feedback and the installed notice when backend admission accepts.
  Explicit legacy mode, capable + every other **known** phase (including `idle`,
  `os-available`, `failed`, `quarantined` and busy phases), or capable without
  the APT feature retains `system.startUpdate` exactly as on base. This is the
  documented D478 residual, not governed installation: those calls lack the
  orchestrator's admission/cellular gate and tracked completion/quarantine
  ownership. `system.checkForUpdates` is unchanged and dispatches nothing to the
  orchestrator. Its Check → offer → Update flow in `idle` still uses legacy,
  including with `packagesAuto=false`; it does not wait for orchestrator discovery
  or become a permanent scoped `not_available` refusal. Routing Packages Check
  through the orchestrator is an out-of-scope follow-up. A scoped refusal never
  falls back to legacy. An older backend
  already exposing the orchestrator instead ignores the unknown scoped input
  and runs it unscoped, equivalent to Install now. A stale newer cached tab
  against that backend is a mixed-version window: reload so the device serves
  its matching frontend. If a scoped refusal follows the call's own transition
  to `awaiting-idle` and leaves that phase, the scheduler installs packages at
  the next eligible idle, non-streaming window even with `packagesAuto=false`,
  subject to normal capability, admission and cellular gates. This is intended
  **install when idle** behavior; the operator can retry Update when not
  streaming or let the scheduled install run. No cancellation control is claimed.
  Details: [Operator actions](../DEVICE-UPDATES.md#operator-actions). Only
  `downloading` triggers the package stop. The separate `isUpdating()` check
  in `streamloop/session.ts` can still refuse a launch after `softUpdateStatus`
  is set (`engine_restarting` / `stream_start_suppressed_update`, retriable).

  (b) Deferred launch. During `apt-get update` or discovery, `startSoftwareUpdate()`
  can schedule a three-second retry and return `{started:true}` without setting
  `softUpdateStatus`. The RPC can report success before any unit exists.
  `isUpdating()` cannot see that timer. The orchestrator can already dispatch
  `INSTALL_UNIT_STARTED`; D8 can request a stop for an absent unit and move
  the phase to `available` without cancelling the timer. On expiry, pending
  package success prevents the retry. A tracked timer also checks that its
  attempt still owns `downloading` and has permission to proceed before
  re-entering `startSoftwareUpdate()`. A revoked attempt starts no refresh.
  Only the current owner can return its phase to `available` on refusal.
  Legacy timers have no tracked owner. Both paths check confirmed idle again.
  These checks are not a lease over work already started.

  (c) If idle is unconfirmed or updates are disabled on entry to
  `prepareSoftwareUpdate()`, `clearUnlaunchedUpdate()` clears `softUpdateStatus`
  and sends `updating: null` with `update_state`. Stream cancellation before
  unit launch also releases the legacy latch. This does not change orchestrator
  transitions or prove a completed install.

  (d) Adoption race. `startSoftwareUpdate()` has no orchestrator-phase guard.
  Only a successful capable-image commit uses `onCommitSucceeded`. The next
  tick can be up to `IDLE_TICK_MS` (60 seconds) away because `installUpdatesNow()`
  does not reschedule it. If a legacy launch follows an unsuccessful tracked
  install before that tick, `pollPackageInstallProgress()` can adopt its wire
  state in `downloading`. D8 can then try to stop that unit under the same
  fresh-read and probe limits. In `committing`, a legacy launch can clear
  `lastUpdateFailure`. A download or deferred discovery does not move the
  phase back; Start remains refused with `update_in_progress`. The tick may
  attribute legacy success to the tracked commit (`COMMIT_SUCCEEDED`) or
  quarantine its own pending plan with the legacy reason (`COMMIT_FAILED`).

  (e) Image capability, not the RPC, selects `runDetachedAptAll` or
  `runDetachedAptUpgrade` in `prepareSoftwareUpdate()`.

  (f) Package launch requires **confirmed stream idle**. The production
  `isStreamLive` dependency in `update-orchestrator/runtime.ts` returns
  `!isStreamConfirmedIdle()`. Both `installUpdatesNow()` and
  `maybeStartPackageInstall()` refuse when that is true. In
  `stream-liveness-source.ts`, a false live flag alone is insufficient:
  reconciliation must be complete, the published lifecycle must be idle,
  and the stream owner must report idle. Starting or unknown is not idle.
  `startSoftwareUpdate()` also checks confirmed idle, including on re-entry
  from the timer. `prepareSoftwareUpdate()` checks it before awaiting work
  and again after preflight, before stamping shutdown and dispatching.
  Scheduled installs additionally await `getIdleStatus()` through `isIdle`;
  a held stream-start lease counts as activity. Manual Install now bypasses
  that schedule wait, **not** stream protection. No observation holds a lock
  across check and launch. D8 runs at Start admission, not continuously;
  it cannot guarantee interruption of a later launch. See (c) and (g).

  (g) Pre-unit window. Even without a timer, `downloading` can precede
  completion of the update callback and preparation. A probe may see no unit.
  Requesting a stop and moving to `available` does not by itself cancel that
  callback. If later checks permit, it can create an untracked unit.

  (h) Admission is not launch. A stop request is not proof of cancellation.
  `isUpdating()` can still suppress Start while the monitor settles, including
  `apt-get clean`. This timing is inferred, not separately tested. A failed
  stop or (g) can exhaust bounded retries. `admittedStart()` runs D8 before
  `request.launch`. In `os-staging`, `admitAndPrepareStreamStart()` requests
  termination and restart of `rauc.service` through `killAndRestartRaucForStream`
  and propagates submission errors. An invalid launch (for example, missing
  SRTLA address) can thus interrupt staging before `params` or `spawn-sender`
  validation returns `start_invalid`. Cancelling all pending launches, fencing
  the pre-unit window atomically and reconciling D8 with the later `isUpdating()`
  guard are suggestions, not implemented guarantees.
- **A manual OS install outlives the RPC that started it (separate from the D8
  list above).** For an OS candidate, `installUpdatesNow()`
  (`update-orchestrator/runtime.ts` l.413-426) awaits `maybeStartOsStage(true)`,
  which awaits the whole `rauc install` through `deps.stageOs` /
  `stageOsBundle()` (`runtime.ts` l.963-967, `os-agent.ts` l.359) before
  `system.installUpdatesNow` (`rpc/procedures/system.procedure.ts` l.260-270)
  answers. The frontend has no per-procedure override for it
  (`PROCEDURE_TIMEOUT_MS`, `apps/frontend/src/lib/rpc/client.ts` l.560-562), so
  the 30 s default of `RPCClient.call` (`RPC_CALL_TIMEOUT_MS`,
  `lib/rpc/rpc-timeouts.ts`) rejects with `Request timeout` while the stage
  keeps running server-side and succeeds. The Updates dialog no longer calls
  that a refusal (review 49-C, C-M1; round 2 M1): a lost reply and an error the
  handler raised (`INTERNAL_ERROR`, `VALIDATION_ERROR`) are uncertain, the action
  stays busy until its awaited chain settles, and "Outcome not confirmed" shows
  until a pushed phase or a details read sent after the request settles it
  (`update-action-outcome.ts`). Only a `{ success: false }` answer, the
  pre-effect `UPDATE_ORCHESTRATOR_INITIALIZING` envelope or a request never
  sent renders "Not started"
  (`apps/frontend/docs/agents/an-update-action-outcome-is-decided-by-evidence.md`).
  The backend still answers only after the stage. On the Rock bench the uninterrupted adaptive stage of the
  1.4 GB bundle took 101 s. The awaiting semantics are pinned by `os-agent-runtime.test.ts`:
  "manual install bypasses idle, stages once and arms without immediate
  activation" (expects `os-staged` when the call returns) and "a stage failure
  never becomes staged or armed" (expects `{started:false}` for a failed stage),
  plus the two interrupted-stage tests that `await install`. Proposed remedy,
  an owner decision and NOT implemented: answer `{started:true}` as soon as
  `OS_STAGING_STARTED` is dispatched and run the stage in the background, as
  the package path already does, reporting its outcome through the phase and
  the `os-staged` / `refused` notifications.
- **Historical pre-fix receipt: a stream start during `os-staging` could be refused while RAUC could not be
  restarted (observed once, Rock bench, task-45d D1).** D8 moves the phase to
  `os-available`, then `killAndRestartRaucForStream()`
  (`update-orchestrator/stream-abort.ts` l.42-61) SIGTERMs `rauc.service` and
  awaits `systemctl restart rauc.service` under `SYSTEMD_COMMAND_TIMEOUT_MS`
  (10 s, l.21). On the Rock the kill landed while RAUC's installer thread was
  reading the bundle through `nbd0`; `rauc-nbd` died and that thread stayed in
  uninterruptible sleep until the kernel's NBD dead-connection timeout, so the
  restart outlived the 10 s limit and `spawnWithTimeout` threw
  `SpawnTimeoutError` ("Spawn timed out: systemctl restart rauc.service",
  `helpers/spawn-policy.ts` l.1048-1054). The throw leaves
  `admitAndPrepareStreamStart()` (`update-orchestrator/runtime.ts` l.534-545,
  abort fence released in its `finally`) and `admittedStart()`
  (`streaming/stream-session-orchestrator.ts` l.459-475, before any launch),
  and the RPC adapter answers it as `INTERNAL_ERROR` (`rpc/adapter.ts`
  l.168-176). The operator sees the stream start refused with an internal
  error, and RAUC (status, staging, slot reads) was unusable for 5 min 14 s
  until the NBD timeout reaped the old process; a retry once `rauc.service` is
  active again succeeds. The phase and failure reason were correct
  (`os-available`, no failure), and the target slot was left `bad`/pending with
  no leftover NBD, dm or mount state. n=1: an earlier kill at 46 % restarted
  promptly. The current source queues restart with `--no-block` and propagates
  only submission errors at D8; it no longer waits for daemon recovery there.
  New OS work requires the interrupted job to settle and positive writer
  readiness, not a queue acknowledgement or `active` alone. This fix has not
  been re-drilled on hardware; it does not change the later launch-validation
  limits described in (h).
- **G1: a restart of the healthcheck kills a running slot mirror (observed
  once, Orange Pi 5+ bench, 2026-09-30).** `ceralive-slot-sync.service` has
  `Requires=`/`After=ceralive-healthcheck.service` (image-building-pipeline
  `mkosi/runtime/ceralive-slot-sync.service` l.10-11 at `36d8131`), so a stop
  or restart of the healthcheck propagates to a RUNNING mirror. The healthcheck
  itself only `Wants=ceralive.service` (`ceralive-healthcheck.service` l.13,
  since image `808446d`); what restarts it is the hostname reconcile, whose
  identity-consumer restart names both `ceralive.service` and
  `ceralive-healthcheck.service` (`mkosi/customize/postinst.d/hostname.sh`
  l.71-77, l.378-379). On the bench an Avahi `published=ceralive-2` conflict
  made `ceralive-hostname-reconcile` restart them shortly after boot, about
  20 s into the rsync: the mirror got SIGTERM, exited 143 and left the target slot
  `bad`, then systemd re-ran the unit, which completed. The orchestrator stayed
  clean only by timing: the old backend was stopping and never read the killed
  run's `failed` record. Had the new backend polled before the re-run, the
  documented rules would have read `failed` with exit 143 (`lock.ts` l.69-70
  and l.86-90; `processExitCode`, `software-update-service-state.ts` l.59-62)
  and persisted `failed / slot-sync failed (exit 143)`
  (`failSlotSyncFromUnit`, `update-orchestrator/runtime.ts` l.950-970), which
  is sticky. A plain stop of the healthcheck mid-mirror would leave the other
  slot `bad` with no re-run. Remedies, an OWNER DECISION and NOT implemented:
  in the image, order the mirror after the healthcheck with `Wants=` or
  ordering only instead of `Requires=` (or drop the healthcheck from the
  reconcile's restart list); in CeraUI, treat exit 143 as an interrupted run
  and probe again, with a bound, before persisting a verdict.
- **Credential-date limits.** Independent public-certificate observation now
  produces durable 90/30/7-day and expired notices and the optional details RPC
  block. The Updates dialog renders that block's verdict and date, omitting the
  row for older backends; browser time affects only its approximate day phrase,
  not the device verdict. The observer never reads the private key or establishes key matching, chain trust,
  revocation or mTLS acceptance. It runs independently of automation/live/recovery
  gates. The separate transport-rejection band is probe evidence, not date truth.
  Both-board installed/runtime qualification remains owed; see DEVICE-UPDATES.
- **Board evidence is narrow.** The capable APT candidate/installation above was
  verified on a bench-enabled board, not a released capable image. OS staging,
  slot mirroring and UID-pinned transport are still not qualified by that run.
