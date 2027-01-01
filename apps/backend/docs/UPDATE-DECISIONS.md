# Update decisions and recovery

[Backend overview](../README.md#rpc-architecture) · [Procedures](DEVICE-RPC.md)

For Start and Stop follow the [session lifecycle](../../../docs/START-LIFECYCLE.md) and [projection rules](agents/lifecycle-projection-hard-rules.md). For updates read [D8 admission](../../../docs/DEVICE-UPDATES.md#d8-stream-admission) and [recovery rules](agents/update-orchestrator-hard-rules.md) before changing the RPCs.

## Startup and exclusive ownership

Tick and startup diagnostics [EXISTS; host-tested] use the shared synchronous
safe-reporting boundary: a throwing logger cannot stop the next tick, startup
retry or terminal adjudication. A failed tick still logs before scheduling once;
recovered-notice logging cannot strand startup. Diagnostic faults add no state
transition or admission change. Installed-board proof is not claimed.

Singleton acquisition reads kernel status real/effective UID before exact argv,
executable identity and the held-fd grant. A running deleted-flock wrapper still
counts across a package upgrade; other granted executable identities fail unproven.
Restricted-proc reads follow an explicit fail-closed policy. The path monitor's
2 s cadence is not a termination deadline, and separate proc reads have no
pidfd/start-time fence. Full contract: [singleton recovery](../../../docs/UPDATE-RECOVERY.md).

## Retry and reconciliation

Update startup awaits the retained physical-reconciliation completion off the
control-server boot path. One startup flight retries transient acquisition and
durability failures six times, with 250/500/1000/2000/4000 ms waits; transient
exhaustion keeps the retryable mutation gate closed while one unreferenced timer
retries every 30 seconds until success. Operator calls do not rearm it.
Authoritative safety refusals and invalid recovery metadata remain closed without
automatic repair. See [startup recovery](../../../docs/UPDATE-RECOVERY.md).

One detached bootstrap orders orchestrator adjudication before standalone APT
recovery and periodic checks, without blocking unrelated boot work. Transient
exhaustion parks the handoff until a later startup succeeds; invalid metadata or
terminal safety refusal skips legacy cleanup so it cannot consume plan evidence.

It logs an error and flags `update-orchestrator-maintenance` on `/api/health`, but
does not observe an untracked unit or initialize the bootstrap's hourly refresh.
Stream-stop/coordinator callers may still resume discovery, and legacy Check/Install
RPCs remain callable.

Preserve unit/state evidence and arrange local repair before
restarting; a wider legacy admission gate remains an OWNER DECISION in the recovery
contract, not behavior this bootstrap enforces.

## Persisting outcomes before restart

Recovered tracked commits and downloads use an explicit persist-before-exit handshake, not
microtask ordering. Both already-finished and initially-running units await valid
startup and authoritative durable success under CONTROL before deliberate exit.
A failure withholds exit and leaves the process alive/degraded; standalone unit
recovery keeps its legacy restart/reboot behavior. Host proofs do not qualify
systemd restart or power loss on a board.

Owned package wire `success` is published before restart permission is checked;
it does not prove the new backend is running. If success persistence fails, new
packages remain installed with the old backend alive. The error log and latched
`update-orchestrator-maintenance` health flag report this maintenance condition.

An explicit pending-success fence blocks new scheduler/discovery/install/OS-stage/
mirror/cleanup/stale-restart submissions and legacy callers while the existing tick
retries authoritative success under CONTROL. Admitted legacy continuations recheck
at shared command/preflight ports and the post-read channel-write boundary; their
refusal releases in-flight latches.

Already-submitted effects are not cancelled.
Manual readiness requires validated startup and independent OS/package durability;
D8 rechecks pending success after publishing recovery and around its awaited
probe/stop boundaries. A pending package tick services the independent snapshot
and intent/witness recovery owners before its package retry; startup-tail snapshot
failure and package completion are host-tested in both observation orders without
opening unfinished startup or discarding the original withheld exit.

A renamed-but-unacknowledged success must be re-persisted; readable equality alone
cannot clear the fence. Five consecutive disk mismatches, or an unrelated persisted
phase, escalate to local maintenance once per completion, with same-signature retry
logs limited to once per minute.

Durable success clears the fence
and restores normal restart authority; no operator clear API is added.
Repair storage/ownership while alive and preserve agent/plan/unit/output evidence.
Avoid Check as well as Install: an accepted legacy Check clears `lastUpdateSucceeded`
outside the pending fence, so wire success is not immutable maintenance evidence.

Terminal startup refusal alone still leaves legacy RPC/periodic callers active.
Restart only after a positive safe baseline; an early restart or power loss can
lose consumed outcome evidence. See the owner-decision inventory in the recovery
contract above.

## Interrupted OS operations

Interrupted OS settlement, generic confirmation and legacy migration preserve
exact-snapshot durability intent after I/O failure. The tick replays it under
CONTROL without repeating the event or failed-round count; manual mutations are
retryably closed meanwhile, and authoritative disk drift remains fail-closed.

Initial OS-attempt publication is inside its cleanup lifetime. A pre-effect write
failure restores the pre-state, clears the attempt token, and durably rolls back
even a renamed staging record; pending rollback uses the same snapshot replay.
The strict private `os-attempt-intent.json` additionally makes that authority
restart-recoverable: `publishing` precedes agent publication, and `launching`
precedes producer creation under CONTROL.

Only exact publishing authority plus
fresh physical no-producer proof restores the baseline without a round or unsafe
notice. Launching/missing-intent staging retains existing uncertainty policy.
Invalid authority is preserved with mutations closed.
D8 also preserves unreadable intent/job authority and returns the existing
retryable initializing refusal when recovery or guardian observation cannot
establish evidence.

Only a valid matching launched job permits its existing
producer cancellation; repaired evidence is re-probed on a retried start.
The `os-attempt-intent-stream-{evidence,producer}.test.ts` suites exercise actual
session admission and the real adapter over disposable loopback WebSockets.

Valid stale launching authority over an absent/superseding attempt is retired
under fresh CONTROL-protected ownership absence, never restored. Retirement
failures are logged and retain a separate cleanup-pending admission latch without
replacing the stage outcome or escaping its tick; repair includes parent fsync
even when unlink already succeeded.

Snapshot persistence remains independent.
See the
[intent recovery table](../../../docs/UPDATE-RECOVERY.md#durable-os-attempt-intent-partial--host-crash-point-proof-board-power-loss-proof-owed).

Persisted `checking` is an interrupted discovery, not a live transaction. Startup
returns it to idle with both discovery clocks due while retaining all history and
recovery metadata. All other phases keep their existing owners; see the complete
[restart table](../../../docs/UPDATE-STARTUP-PHASES.md).

## Software update admission

The credential-expiry reader [EXISTS] reads only the active public APT client
certificate, using the same package-before-legacy pair selection as add-on TLS.
It accepts PEM/DER, bounds and anchors no-follow regular-file reads, checks
trusted ownership/ancestry, and refuses incoherent packaged `not-after` metadata.

Only a local digest and UTC expiry leave the reader; errors become closed codes.
It never opens the private key. Date observation is not key-match, chain,
revocation or server-acceptance proof. An isolated tick/startup observer produces
90/30/7-day and expired notices through a dedicated durable intent/acknowledgement
journal, even while live, automation is off or recovery gates updates.

Undismissed
notices retain their identity across backward-clock boots; details stays
unavailable below the recorded/process clock floor. Schema 2 reads old schema-1
history without resetting it, and unchanged active ticks do not rewrite it.
Reader/ledger faults emit only a closed reason once per fault-state change.

Pair
existence uses the TLS consumer's symlink-following probe; selected public reads
remain no-follow. Details RPC reads its cached public projection only. Device
clock dates are not synchronized-time or edge-rejection evidence. Host durability
proof is fresh-process reload after injected faults, not power loss.

See [device updates](../../../docs/DEVICE-UPDATES.md)
and the [journal contract](CREDENTIAL-NOTICES.md). Both-board proof is owed.

## Download notices

Genuine D8 interruptions now schedule an informational download-hold notice on a
detached macrotask, after the unchanged package/OS interruption path. Its private
versioned ledger, acknowledgement-before-dismissal callback and startup/tick
observer are independent of `agent.json` and update admission.

Intent is committed
before publication; notice-write failure falls back to an in-memory notice, while
unknown reads defer without replacing evidence. The accepted pre-commit crash-loss
window and bounded-worker/host-latency limits are explicit in
[`DEVICE-UPDATES.md`](../../../docs/DEVICE-UPDATES.md#download-hold-notice-exists-host-tested-board-qualification-owed).
This is cancel-and-retry, not proof that a stream launched or all traffic stopped.

The notice is informational. Restart-safe dedup, rehydration and acknowledgement
are guaranteed for every intent that reached the ledger. If the backend dies in
the window after the transition and before the ledger commit, that one notice is
lost; the update itself is already safely back in the offer state and is
re-offered by the normal rules. This is an accepted, documented best-effort window
(`V-DLP-PRECOMMIT-LOSS`), **not exactly-once delivery**.

The strict ledger holds at most 4096 records. At capacity, only withdrawn history
is compacted into the new intent's single atomic write; active notices and durable
acknowledgements remain protected. If it cannot make room, the worker reports
`ledger-full` once and drops the pending fact after best-effort in-memory
publication.

A readable baseline permits at most one intent write attempt per
interruption, without failed-write retries on later ticks. Each queue action
starts on a separate macrotask turn; synchronous filesystem calls can still occupy
the shared event loop after admission returns. This is not a stream-launch latency
SLA or board qualification.

The accepted [download-hold tombstone residual](../../../docs/DEVICE-UPDATES.md#download-hold-notice-exists-host-tested-board-qualification-owed) describes the rare overlapping-admission and exact-capacity sequence that can repeat a truthful notice until the next accepted relaunch retires it.

## Capabilities and idle checks

An unreadable or ambiguous present capability declaration is an unknown regime,
not a legacy image. Package refresh/discovery and manual/automatic installs refuse
with the existing typed reason and retain the file until a valid later read.
Owned systemd identity alone is not completion: missing/malformed terminal exit
properties keep the observer running without success or cleanup.

Duplicate
board/build/slot identity declarations likewise refuse. Host proof and recovery
limits: [capability and terminal evidence](../../../docs/UPDATE-RECOVERY.md#capability-regime-and-terminal-package-evidence).

Scheduled installs require readable idle authority. A present invalid `idle.json`
keeps `awaiting-idle` and yields the existing `activity-unknown` blocker; it is
not replaced or cached as a default. Genuine absence retains the boot-time idle
baseline. Slot-mirror metadata accepts both a regular `/etc/os-release` and its
standard exact link to `/usr/lib/os-release`, without relaxing generic authority
reads. These boundaries are host-tested, not installed-board qualification.

## Package selection

On images declaring `apt-all-packages`, APT discovery simulates an upgrade,
refuses removal plans or held first-party packages, and admits only candidates
from the permitted Debian Trixie suites or apt.ceralive.tv. Commit installs the
discovered packages by exact version inside one detached flock-protected service;
the backend can restart without releasing the lock.

Stable APT sources remain
enabled when beta is selected. Older images keep the original 15-name path.
At the time of this bench work no capable image had been released. The candidate-origin fix was
bench-tested with the capability enabled on a Rock 5B+: it identified and
installed `ceralive-apt-credentials` 1.0.0→1.0.1 through authenticated update
RPCs.

On 2026-09-28 the Rock 5B+ completed apt at 18:06:04Z, yet the backend
still reported `installing` / `committing` 84+ minutes later until a restart.
The detached-unit identity checker rejected systemd's real flock-wrapped
`ExecStart` rendering (`flock wrapper does not match`), repeatedly blocking
observation of the successful exit.

The repaired identity check was exercised on
both benches; both installs then reached the next bug: the backend exited before
the orchestrator persisted `COMMIT_SUCCEEDED`, and resumed to sticky
`failed / commit_unit_absent_on_resume` with the pending plan intact.

The capable,
orchestrator-owned path now persists `restarting-services` before its deliberate
exit; legacy images retain their old restart/reboot behaviour, and a genuinely
uncertain commit still fails closed. Those installs do not prove the corrected build.
See [`DEVICE-UPDATES.md`](../../../docs/DEVICE-UPDATES.md).

## Simulation and provenance

APT simulation parsing [EXISTS; host-tested] now accepts the real temporary-break
lists (including apt's final space) and repeated reverse-dependency notes without
adding those names to the install set. Discovery and pinned preflight share the
row parser; malformed rows, broken configure and every removal/purge still refuse.

The unchanged 2026-10-22 Orange Pi nginx capture is the primary regression.
Refusal journal records include reason, closed stage/substep and redacted detail
bounded to 300 characters; full sanitized fingerprints still deduplicate repeats.
Legacy package-list headings also accept CRLF.

This is parser/journal host proof,
not installed-board update qualification. Install rechecks also accept apt-get's
weak-dependency/list prose without granting those names install authority.
Discovery and detached argv checking use one code-unit comparator; APT children
force the C locale.

Discovery and pinned parse failures have distinct dedupe
steps, and hold-command failures retain simulation provenance. First-party-held
policy refusals instead carry `stage=held-policy`, with reason and step unchanged.
This remains host proof. Successful fallback-solver `Solving dependencies...` progress also
remains context in both paths; malformed rows after progress still refuse.

The locale child regression additionally proves inherited environment preservation.
The pinned grammar negatives compare against their valid `context=1` companion,
so a mismatched expected package cannot mask a skipped malformed row. This is
host proof, not installed-board update qualification. See the
[discovery contract](agents/software-update-check-contract.md).

Candidate provenance joins two APT readings: `apt-cache policy <name>` supplies
the version's package-file line, while one unscoped `apt-cache policy` reading
supplies that complete line's Release Origin/Label and suite for the whole batch.
Missing or conflicting metadata leaves the package informational. The test
fixture captures both command forms from the Rock 5B+ on 2026-09-27.

## Recovery and dispatch

The separate packaged `/usr/sbin/ceralive-update-recover` is a root-only local
maintenance tool for one cross-slot failed reason. It requires the backend to
be inactive and effectively masked, reads exact expected current-slot evidence,
and durably archives the old plan before a narrow failed-to-idle transition.
It has no RPC/remote/sudoers entry. Its injected-probe decision tree is tested
without root; real systemd/APT board proof is still owed. See
[`UPDATE-RECOVERY.md`](../../../docs/UPDATE-RECOVERY.md).

`startSoftwareUpdate()` acknowledges dispatch synchronously. Its asynchronous
update-check continuation clears cached downloads and checks space before stamping
planned shutdown, immediately before the detached package transaction launches.
A refused preflight leaves the armed-stream marker unchanged and clears the
update overlay with a typed reason.

The 256 MiB reserve is an engineering margin
for transient unpack overhead, not a guarantee against running out of space.
After the transaction settles, direct bounded cache cleanup is best-effort;
failure adds a warning to success without changing the transaction verdict.
