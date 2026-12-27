# CeraUI Backend

Bun/TypeScript HTTP + WebSocket server for CeraLive streaming hardware. Serves the frontend static bundle and exposes all device control via oRPC over WebSocket.

## Overview

The backend is a single compiled binary (`ceralive`) produced by `bun build --compile`. It drives the `cerastream` Rust streaming engine — the sole engine (ceracoder retired 2026-06-11) — over JSON-RPC on a Unix domain socket via the private workspace client `@ceraui/cerastream`, and supervises `srtla_send` as a separate process (streamloop) through the private workspace package `@ceraui/srtla-send` (`packages/srtla-send`, `workspace:*`).

**Stack**: Bun, TypeScript, oRPC (`@orpc/server`), Zod, WebSocket RPC  
**Shared contract**: `@ceraui/rpc` (workspace package at `packages/rpc/`)  
**Engine/bindings**: `@ceraui/cerastream` (private workspace JSON-RPC/UDS client), `@ceraui/srtla-send` (private workspace package at `packages/srtla-send/`)

Remote configuration [EXISTS]: config responses and results withhold only the
internal `pairing_secret`. SSH passwords, APN credentials, media stream IDs and
the live hotspot password are sent to the authenticated remote again, allowing
owner control and trusted delegates to read credentials. Local payloads and
authentication remain unchanged; radio incarnation metadata stays local.
Previously received copies are NOT erased. Pairing-secret registration through
`POST /api/device/pairing-secret` is unchanged. See the
[remote control contract](docs/agents/remote-control-plane.md) for the exact
boundary and the still-unwired v2 broadcast relay.

### Device log retention [PARTIAL]

The retention service serializes cleanup and closes query, follow and export
admission during clear. It persists the epoch before cancellation, joins all
drains for at most 15 seconds and holds admission through the final storage
readout. A rejected or timed-out drain returns `READ_FAILED` without deletion.
See the [retention contract](docs/agents/device-log-retention.md) for waiting
admission, update refusal, full-disk behavior, excluded metadata readers and the
known reader and follow-stream limitations. Controlled transport tests do not
claim physical board qualification.

### Modem-control compatibility

The backend pins `@ceralive/modem-control` at `1.3.0` EXACTLY. The SMS port, the
usage-policy setter and the band certification catalog are static imports: while
the pin was the published `0.2.0` floor each was resolved through a lazy
`import()` and a structural probe, because its API had landed in modem-stack
after the pinned release and a static import would have failed the build rather
than degrading. With an exact pin that question is settled by `tsc` and by
`bun install`.

`modems.getSms` follows the committed `modem_backend`: `dbus` uses the
package's read-only `createDbusSmsPort` with one inbox store per modem and MM
owner epoch; `mmcli` retains the shipped list/read implementation as the explicit
rollback. An owner-epoch change stops old subscriptions before resolving the
same `ID_PATH` on the new roster and rebuilding its immutable-path port, so MM
renumbering cannot leave a stale path subscribed. USSD remains on mmcli.

Fourteen frozen projection modules still consume additive pure modem logic
through `src/modules/modem-control-compat.ts`, which is a static namespace import
rather than a probe. It is permanent: two of its names are exported by no release,
so the local implementations behind it are the implementation, not a fallback.
The package-owned `MODEM_OPERATION_IDS` registry is held to set equality with
CeraUI's disposition manifest by the unskipped frontend tier-2 drift gate.

A fifteenth compatibility consumer lives in `modems/usb-mode-runtime.ts`.
Version 1.3.0 supplies its read-only `resolveRuntimeCompositionCapability`
candidate; a boundary test proves the package function is selected and remains
structurally and behaviorally identical to CeraUI's local fallback. The package's
write-side composition registry is intentionally not consumed by this bump.

Modem-stack mutation operations receive CeraUI's existing stream-coupled admission
policy through `src/modules/modems/mutation-admission-port.ts`; transport/session
ownership and the device wire contract remain in CeraUI. The committed pin and
boundary gate is `src/tests/modem-control-projections.test.ts`.

USB composition transitions treat the modem's physical reappearance and its
NetworkManager readiness as separate events. After re-enumeration, the backend
boundedly resolves the transaction's NM connection id to its replacement interface
before returning the target snapshot to the transition engine. If that interface
never appears, the transaction fails and its journal records the failure rather than
claiming success. Shipping-modem catalog admission remains evidence-gated; the
RM530N-GL entry is deferred to the hardware-validation Todo 42.

## Structure

```
src/
├── main.ts                  # Entry point
├── modules/                 # Domain logic (no RPC awareness)
│   ├── streaming/           # cerastream JSON-RPC client + srtla supervision (streamloop)
│   ├── modems/              # mmcli integration
│   ├── network/             # Network interfaces, gateways
│   ├── wifi/                # WiFi scan, connect, disconnect
│   ├── system/              # Sensors, system info
│   ├── ui/                  # HTTP + WebSocket servers, auth
│   ├── ingest/              # Ingest config
│   ├── remote/              # Cloud remote relay
│   ├── config.ts            # Config read/write
│   └── setup.ts             # First-run setup
├── rpc/                     # oRPC layer
│   ├── router.ts            # Procedure router
│   ├── procedures/          # <domain>.procedure.ts files
│   ├── middleware/          # Auth middleware
│   └── events.ts            # Typed broadcast events
├── helpers/                 # Pure utilities
├── mocks/                   # MOCK_SCENARIO providers
└── tests/                   # bun:test suites
```

## Development

### Prerequisites

[Bun](https://bun.sh/docs/installation) v1.3.0 or newer. Install dependencies from the workspace root:

```bash
bun install
```

### Run in development

From the workspace root, `bun run dev` starts both frontend and backend together via mprocs. To run the backend alone:

```bash
bun run dev
```

Mock hardware scenarios are available via `MOCK_SCENARIO`:

| Command | Scenario |
|---------|----------|
| `bun run dev` | `multi-modem-wifi` (default) |
| `bun run dev:single-modem` | Single modem, no WiFi |
| `bun run dev:streaming` | Active streaming simulation |
| `bun run dev:modem-pin-locked` | 2 modems, modem 0 SIM PIN-locked (fixture PIN `0000`) |
| `bun run dev:bt-mic-paired` | Bluetooth on with an HFP mic already paired, trusted and connected |

Bluetooth microphone source identity remains `bt:<upper-case underscored MAC>`.
The backend detects BlueALSA versus PipeWire Bluetooth packages before governing
services or enumerating microphones. PipeWire images govern only
`bluetooth.service`; BlueALSA images additionally govern `bluealsa.service` and
its drop-in. The selected engine audio backend must agree with that provider.
PipeWire then requires the engine's `pipewire-capture` feature and an
address-matched `list-devices` node; BlueALSA retains its capture-PCM oracle.

### Type-check

The managed subprocess signal field derives from Bun's `Subprocess` type.
Numeric signals remain terminal under the existing strict-null liveness checks;
no signal conversion or process-lifecycle behavior changes with the 1.4.3 typings.

```bash
bun run check
```

### Tests

```bash
bun run test
```

The package's `test` script runs `bun test --parallel` on the pinned Bun 1.5.0.
Parallel execution was adopted on 1.4.2 after five smoke runs and twenty consecutive
clean full-suite runs. Files run
in isolated worker globals across worker processes, but filesystem paths are still shared. Tests that
persist fixtures must use per-file `mkdtemp` roots and the existing path setters
(runtime config: `setConfigFilePath`). Before production ownership initializes,
the test preload gives every file a private OTA streaming sentinel: a parallel
file cannot supply another session's initial liveness through `/run`, and the
inherited marker is never removed. Tests of retained/unknown sentinel evidence
still create explicit fixtures. The USB-tether source fence scans its own
temporary snapshot of tracked and new non-ignored source, excluding runtime
markers; missing source remains an error. The modem-transition fixture controls
its polling clock. Bun's GC-sensitive synchronous-loop defect (oven-sh/bun#40078)
is fixed upstream in 1.4.3. Real add-on/GPG and source-routing Git checks retain
the async test-command helper because it does not block the event loop, with
real child execution and all existing assertions.
See `AGENTS.md` → Backend per-file test isolation for these contracts.

Run the complete suite from a full Git checkout. The historical source-routing
guard needs the commit that introduced `sources.ts` and its parent, so a shallow
clone cannot run that assertion. Build Check's backend job and the release/package
contract job both fetch full history; Git failures remain test failures, never an
empty diff. Local stability runs do not establish PR readiness: every hosted check
on the current PR revision must succeed before the change is handed off.

Backend hosted-CI stability [EXISTS; host-tested] keeps explicit child deadlines
separate from test hang budgets, synchronizes transport namespace/listener setup,
and bounds the package-scope timing sweep at completed calls without removing its
live-call assertions. See [test boundaries and limitations](../../docs/BACKEND-CI-STABILITY.md).

The real OS-stage runtime fence regression awaits its installation operation,
not a competing 500 ms wall-clock timer. Its publication, cancellation, stale
proof and single-dispatch assertions remain the contract; Bun's unchanged
per-test timeout is only a hang detector. This test repair does not establish
full-suite load stability or resolve Bun worker crashes.

The four credential, download-hold and rollback dismissal-churn regressions
[EXISTS; host-tested] retain all 257–300 real ordinary dismissals, atomic writes,
eviction and restart assertions. A shared named 30-second test hang guard covers
that bounded persistence workload. Its wall time depends on the host: on a loaded
development host 300 real writes alone can take longer than Bun's default five
seconds, and the four cases exceeded it under same-core CPU contention. Write-port time accounted for over 99% of the measured churn cost;
doubling capped ordinary churn doubled cost rather than squaring it. Only those
four tests use this budget; no product deadline, retry or persistence policy is
changed. This is not a storage-latency SLA or board qualification.

The runtime fence matrix also supplies idle through the existing per-test liveness
seam and restores it after each case. A previous file's surrendered session-owner
binding must not cancel the attempt before the boundary being exercised. D8 still
aborts the exact attempt through its real signal; terminal unsafe, single-dispatch,
publication and stale-observation assertions remain unchanged. This is fixture
isolation, not a change to production stream admission or a board qualification.

The private no-writer FIFO startup regressions use the shared async test-command
helper to await child exit and drain both pipes. They retain the default Bun
test hang guard, rather than killing a valid child after two seconds of import
or scheduling delay. Removing nonblocking opens must still fail the tests; FIFO
refusal, CONTROL disposal, closed admission and inode preservation remain required.

The FIFO and transport-setup child graphs are bundled once per file. Fresh FIFO
children signal import readiness before guarded reads; each case still sends its
own real no-writer FIFO to an independent startup process. Transport fixture
preparation and real setup/selector imports similarly precede readiness, with
exit and strict metadata assertions retained. Cold graph initialization exceeded
five seconds under amplified CPU contention even after bundling. Readiness moves
that preparation outside the unchanged per-test hang detector; a blocked FIFO
reader still fails. This is test scheduling evidence, not a product latency bound.

OS-only stale-intent fixtures explicitly supply absent package-attempt provenance
through the existing runtime dependency port. Overriding OS slot reads alone does
not isolate the default package reader, which closes over real RAUC inspection.
Unknown package provenance remains unknown; OS ownership and admission assertions
still run against the real private intent and agent files.

The serial, receipt and quarantine policy-reader matrix likewise awaits real
child completion without the two-second startup kill timer.
Genuine absence remains the only accepted default: separate negative controls
must reject both invalid-presence-as-absence and absence-as-unknown regressions.
The matrix bundles that real reader graph once before registering cases, then
executes it in a fresh child for each private fixture. Contended source loading
could consume the unchanged five-second read guard before any reader ran. Bundling
removes repeated source resolution/parsing, not filesystem reads, process isolation
or the no-writer FIFO refusal guard; no mocks or cached read answers are used.
Amplified contention still measured 18.64 seconds of bundled child startup and
evaluation versus 37 milliseconds for the read. Each independent child now reports
graph readiness before the matrix is registered and waits for its own test's stdin
release. Invalid entries are created only in that test; real reads, exit and pipe
drainage retain the unchanged five-second guard. Readiness never supplies a read
result, and removing nonblocking opens must still fail the no-writer FIFO cases.

The natural-uplink metadata kernel fixture also awaits child readiness before
registering its parent assertion. A measured amplified run spent 31.24 seconds
before the namespace child's module body and 5.69 seconds on namespace setup,
versus 6.48 seconds executing the actual route/recovery assertions. Both parent
and child retain their original 20-second guards after readiness. Real `unshare`,
kernel capability checks, route commands and all five child assertions remain;
no unsupported-capability skip was added or converted into a success.
The child had consumed only 497 milliseconds of CPU on reaching its module body;
the measured elapsed time is not the recovery policy's injected dwell clock.

The setup transient-read matrix awaits dependency readiness in a fresh child for
each fault before test execution. Closing its input starts the unchanged real
setup import under the original five-second guard; no metadata read or retry
occurs before that trigger. A measured starved source import spent 10.57 seconds
before its first read, and bundling alone did not remove that runtime cost.
Retry counts, typed refusals, actual values and byte preservation remain asserted.

The protocol-242 kernel attribution fixture starts its namespace child through
an explicit readiness barrier before the parent test. Measured import/startup
took 13.81 seconds under amplification, separately from real kernel commands.
The child and parent retain their 20-second guards and all counter, route and
rule assertions; protocol 241 keeps its existing launch path. This does not cure
the separate 200 ms curl-before-packet race observed on protocol 241.

The bootstrap cadence fixture explicitly supplies unavailable package-attempt
provenance. Its startup retries no longer call host boot/RAUC readers through an
inherited default; recovery ordering and durable phase assertions stay real.
This local isolation does not alter other launched-intent fixtures or establish
their stability under arbitrary host pressure.

The OS-agent dispatch file binds its own session owner for its lifetime. An earlier
file restoring an unbound liveness leaf cannot turn the seven-day activation
fixture into an unrelated unknown-stream refusal. Its live-stream veto and exact
activation-time assertions remain unchanged; production admission stays fail-closed.

The final-diagnostic live-child regression advances its existing injected polling
clock to the original recovery deadline only after a real child proc read has
completed. It still observes the live child and refuses a replacement writer,
without repeating hundreds of physical proc scans merely to spend fake time.

The outer-port deadline regressions freeze the injected clock and test timers
until admission/revalidation/selection/receipt/release actually reaches its held
port, then advance the original remaining 40 ms. Expiry must settle while that
port is still held, and resuming it cannot publish or release. No real 160 ms
completion race or product-deadline increase is involved.

The startup routing-sweep regression [EXISTS] likewise freezes time until the
actual rule query is held, then expires its original remaining 40 ms explicitly.
It joins the abandoned sweep after releasing the query before asserting that no
deletion or flush escaped surrendered CONTROL. Scheduler delay cannot consume
that fixture budget before the query starts; production deadlines and all other
routing cases are unchanged. This is a test-clock repair, not board qualification.

The crash-helper regressions [EXISTS] load each fresh source child VM during
fixture construction and await its import-ready line. Stdin withholds all stage
work until that test has acquired its independent flock guardian; no job may
exist before that release. Actual stage readiness, SIGKILL/reap, lock contention,
private-record and fresh-startup assertions retain the original 15-second parent
guard and 60-second child guard. Import preparation is outside the per-test guard
and depends on the campaign/job outer bound if loading hangs. This isolates the
measured child-import cost without claiming installed-backend latency or success.

Held guardian/CLI/provenance release proofs use the same controlled 40 ms expiry.
The production-owner case still prepares and reads real private files and checks
that a late guardian response writes neither publication nor a release marker.

Acquisition, prelaunch settlement and package-resume fixtures inject idle through
the existing liveness source seam and restore it after each case; ambient stream
status cannot replace the fault or completion they intend to exercise. Sentinel
and stream-admission suites retain their real liveness bindings and assertions.

Pending-package-success continuation fixtures also own an explicit idle input.
Their held network/capability/pre-clean ports exercise the pending-success fence,
not stream admission. Ambient live or unbound state must not refuse the initial
request before that boundary or strand a command-entry promise. The existing
per-case binding restores the default after each test; command, latch, launch
and armed-marker assertions and test hang guards are unchanged.

The package-completion ordering regression holds its commit hook independently
of settlement, then awaits the harness's actual restart event before checking
persist-before-exit. Settlement alone does not join the detached restart tail;
the existing test hang guard and real state-file assertions remain unchanged.

The config-reset notice fixture awaits background readiness only when its own
boot returns `unavailable`. A synchronously completed boot must not join a
cancelled earlier fixture's readiness promise. The config-boot backoff case
followed by the one-reload preservation-retry case reproduces that ordering;
archive bytes, notice count, write count and retry cadence stay asserted.

The OS intent publication-admission restart fixture supplies its own absent
package-attempt provenance through `readPackageAttempt`. Its synthetic OS slot
readers do not override the default package reader's closed-over RAUC command;
calling that host command spends the test guard on unrelated device observation.
The real intent/agent files, fsync fault, restart refusal and repaired admission
remain asserted with the unchanged test timeout.

The scripted USB-transition suite injects its synthetic device's presence into
mutation-block refresh as well as the transition engine. Failed transactions
still read and retain the real private journal, but do not enumerate the host's
USB bus through `udevadm`. The existing 5-second test guards and typed failure,
postcondition and rollback assertions are unchanged.

The held-deadline acquisition fixture spends its original 10,000 ms injected
budget at the first polling sleep after a real inspection and failed ownership
observation. It asserts that exact expenditure and one polling sleep instead of
performing 100 physical polling intervals; real private-file settlement remains
required, so this does not bound arbitrary storage or host scheduling latency.

The backend test preload isolates default modem USB enumeration through the
published `createUsbEnumerator({ readUdevDatabase })` seam. Unspecified readers
receive an empty fixture database, including implicit USB-mode refresh and mutation
presence reads; explicit fixture readers retain precedence and use the real parser.
The spy is reinstalled before each test after `mock.restore()` teardown. A test
deliberately exercising live enumeration must restore that factory spy inside its
body first. Journal persistence, lifecycle admission and test guards remain real
and unchanged; this is host test isolation, not hardware qualification.

The add-on zero-TERM process fixture [EXISTS] blocks TERM before publishing
readiness and consumes it synchronously with `sigwait`. A deferred Python signal
callback could otherwise arrive inside native FIFO-open preparation, then remain
unexecuted while the FIFO blocks; the controlled collector grace never advances
itself. A pending-before-wait regression observes the real kernel signal before
releasing the fixture. Timeout classification, zero exit, partial output, group
retirement and the original 15-second guards remain asserted. Other fixture modes
use default/ignored TERM or natural `_exit`, not the deferred callback. This is a
host test repair, not a product timeout or process-group policy change.

The config archive-resume regression keeps its existing injected retry events and
real strict reads, archive preservation and atomic persistence. Its one explicit
10-second test hang guard covers measured 5.87-second legitimate recovery under
64 CPU burners; no product retry delay or deadline is changed. Storage-delay and
lost-notice negative controls still distinguish slow completion from broken
recovery, and all original byte, archive-count and exactly-one-notice assertions
remain required.

The selector and UID-pin network-namespace clients share schema-valid setup
preparation with an explicit RK3588 fixture identity. Plain `bun` children do not
inherit the test preload's setup mock; partial setup defaults omit required `hw`.
`update-transport-setup.test.ts` exercises that same preparation and the real
setup/selector imports without root or network probes. Production setup validation
and fail-closed completion-reboot admission are unchanged.

Redacted, hardware-derived modem diagnosis inputs live in
[`src/tests/fixtures/modems/`](src/tests/fixtures/modems/README.md). Their README
records the installed/candidate versions, per-port timing, separately observed
MM details, and unexercised portal-credential cases. These are observations for
regression tests, not a device-support certification.

OS-stage command receipts live in [`src/tests/fixtures/real-device/`](src/tests/fixtures/real-device/README.md).
Systemd 257 omits empty exec-list properties: guardian ownership permits missing
`ExecStartPre`, `ExecStartPost`, `ExecStop` and `ExecStopPost` only. A present
nonempty hook, duplicate property, changed identity or noncanonical ExecStart
is still refused. Guardian, orphan and RAUC observation share the orphan lane's
strict key parser. Real idle-board fixtures prove output parsing, not successful
staging, resource retirement or lock release on hardware; those need the re-drill.
The isolated Rock guardian receipts additionally cover loaded failed and active
exited units through the existing ownership and orphan parsers, with explicit
test-only identity aliases. They are not product-unit recovery qualification.
Every never-launched runner failure now uses the shared private/kernel/client/
outcome/pin settlement proof before releasing the guardian. Successful proof
preserves typed cancellation/admission reasons; failed or thrown proof stays
unsafe with its cause retained. Kernel lock rows correlate filesystem device
and inode through validated fd/mount metadata. Helper-child churn is rescanned
within a fixed budget; persistent unexpected membership refuses. Exit-75 cleanup
retires provenance only after checked stop/reset replies and positive absence.
Further read-only Rock receipts exercise the transport selector's real DNS and
curl marker framing, failed versus empty route-table reads, and idle RAUC
observation. Their coverage matrix states the live-install branches still owed.

The second isolated Rock receipt ran the capture-base product helper with historical
test-directory overrides. The shipped helper now has fixed root-owned paths;
guardian tests use a generated copy differing only in two constants, while singleton
tests execute the unmodified shipped helper's independent observer mode. Historical
environment names in the receipt are inert capture aliases documented in its README.
Individual flock/bash/sleep cmdlines and inherited fds,
whole kernel lock tables, exact combined observation replies and a live
ACK-pending window now feed production parser tests. Starting-before-ready,
transient stat children and different-filesystem/same-inode golden coverage were
attempted but not captured; live-install resource branches remain owed. See the
fixture README for normalization and scope. The replay adapter derives the
kernel device from the captured lock fdinfo and mountinfo before supplying
device-plus-inode inputs to the guard parser; no capture or assertion is changed.

## Build

The backend compiles to a single self-contained binary. Architecture is controlled by `BUILD_ARCH`:

```bash
BUILD_ARCH=arm64 bun run build   # ARM64 (default)
BUILD_ARCH=amd64 bun run build   # AMD64
```

The full `.deb` package (backend binary + frontend static) is built from the workspace root:

```bash
BUILD_ARCH=arm64 ./scripts/build/build-debian-package.sh
BUILD_ARCH=amd64 ./scripts/build/build-debian-package.sh
```

See [`docs/BUILD_PIPELINE.md`](../../docs/BUILD_PIPELINE.md) for the full build and CI reference.

That package upgrades itself on the device, so its maintainer scripts carry two rules
worth knowing before editing them. `prerm` stops and disables `ceralive.service` only
when it is invoked for a real `remove` — dpkg runs the OLD `prerm` before unpacking a
new package, so doing it unconditionally left a self-updated device with no control
plane. And `postinst` re-enables the unit unconditionally with `systemctl enable`,
because `deb-systemd-helper enable` is a silent no-op once its own installation state
exists and therefore cannot repair a unit the old `prerm` disabled. Both are pinned by
`scripts/build/deb-maintainer-scripts.test.sh`, run from
`scripts/build/release-package-contracts.sh`.

`postinst configure` also repairs the persistent frontend link before that
restart ladder, moving non-link entries aside and warning rather than failing
if repair is impossible. Failed link creation attempts to restore the displaced
entry; a racing directory cannot silently receive a nested symlink. ASCII-only
backup names qualify for retention: at most three previous real directories plus
the just-displaced entry, with highest-plus-one collision suffixes. Pruning stays
on one filesystem, but does not exclude same-filesystem bind mounts. The fake-root
package contract covers this path;
[backup retention and remaining board proof](../../docs/BUILD_PIPELINE.md#frontend-link-repair-exists-host-tested-board-proof-owed)
are separate from the backend unit tests.

## RPC Architecture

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
pidfd/start-time fence. Full contract: [singleton recovery](../../docs/UPDATE-RECOVERY.md).

Update startup awaits the retained physical-reconciliation completion off the
control-server boot path. One startup flight retries transient acquisition and
durability failures six times, with 250/500/1000/2000/4000 ms waits; transient
exhaustion keeps the retryable mutation gate closed while one unreferenced timer
retries every 30 seconds until success. Operator calls do not rearm it.
Authoritative safety refusals and invalid recovery metadata remain closed without
automatic repair. See [startup recovery](../../docs/UPDATE-RECOVERY.md).

One detached bootstrap orders orchestrator adjudication before standalone APT
recovery and periodic checks, without blocking unrelated boot work. Transient
exhaustion parks the handoff until a later startup succeeds; invalid metadata or
terminal safety refusal skips legacy cleanup so it cannot consume plan evidence.
It logs an error and flags `update-orchestrator-maintenance` on `/api/health`, but
does not observe an untracked unit or initialize the bootstrap's hourly refresh.
Stream-stop/coordinator callers may still resume discovery, and legacy Check/Install
RPCs remain callable. Preserve unit/state evidence and arrange local repair before
restarting; a wider legacy admission gate remains an OWNER DECISION in the recovery
contract, not behavior this bootstrap enforces.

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
refusal releases in-flight latches. Already-submitted effects are not cancelled.
Manual readiness requires validated startup and independent OS/package durability;
D8 rechecks pending success after publishing recovery and around its awaited
probe/stop boundaries. A pending package tick services the independent snapshot
and intent/witness recovery owners before its package retry; startup-tail snapshot
failure and package completion are host-tested in both observation orders without
opening unfinished startup or discarding the original withheld exit.
A renamed-but-unacknowledged success must be re-persisted; readable equality alone
cannot clear the fence. Five consecutive disk mismatches, or an unrelated persisted
phase, escalate to local maintenance once per completion, with same-signature retry
logs limited to once per minute. Durable success clears the fence
and restores normal restart authority; no operator clear API is added.
Repair storage/ownership while alive and preserve agent/plan/unit/output evidence.
Avoid Check as well as Install: an accepted legacy Check clears `lastUpdateSucceeded`
outside the pending fence, so wire success is not immutable maintenance evidence.
Terminal startup refusal alone still leaves legacy RPC/periodic callers active.
Restart only after a positive safe baseline; an early restart or power loss can
lose consumed outcome evidence. See the owner-decision inventory in the recovery
contract above.

Interrupted OS settlement, generic confirmation and legacy migration preserve
exact-snapshot durability intent after I/O failure. The tick replays it under
CONTROL without repeating the event or failed-round count; manual mutations are
retryably closed meanwhile, and authoritative disk drift remains fail-closed.

Initial OS-attempt publication is inside its cleanup lifetime. A pre-effect write
failure restores the pre-state, clears the attempt token, and durably rolls back
even a renamed staging record; pending rollback uses the same snapshot replay.
The strict private `os-attempt-intent.json` additionally makes that authority
restart-recoverable: `publishing` precedes agent publication, and `launching`
precedes producer creation under CONTROL. Only exact publishing authority plus
fresh physical no-producer proof restores the baseline without a round or unsafe
notice. Launching/missing-intent staging retains existing uncertainty policy.
Invalid authority is preserved with mutations closed.
D8 also preserves unreadable intent/job authority and returns the existing
retryable initializing refusal when recovery or guardian observation cannot
establish evidence. Only a valid matching launched job permits its existing
producer cancellation; repaired evidence is re-probed on a retried start.
The `os-attempt-intent-stream-{evidence,producer}.test.ts` suites exercise actual
session admission and the real adapter over disposable loopback WebSockets.
Valid stale launching authority over an absent/superseding attempt is retired
under fresh CONTROL-protected ownership absence, never restored. Retirement
failures are logged and retain a separate cleanup-pending admission latch without
replacing the stage outcome or escaping its tick; repair includes parent fsync
even when unlink already succeeded. Snapshot persistence remains independent.
See the
[intent recovery table](../../docs/UPDATE-RECOVERY.md#durable-os-attempt-intent-partial--host-crash-point-proof-board-power-loss-proof-owed).

Persisted `checking` is an interrupted discovery, not a live transaction. Startup
returns it to idle with both discovery clocks due while retaining all history and
recovery metadata. All other phases keep their existing owners; see the complete
[restart table](../../docs/UPDATE-STARTUP-PHASES.md).

All device control goes through oRPC over WebSocket. There are no HTTP REST endpoints for device state.

### Procedures

Dongle login submission verifies before saving to the existing mode-0600 atomic
credential store. Failed submissions and failed re-verification preserve any
previously saved credential; forgetting cancels pending verification as well.
The RPC distinguishes portal unreachability from rejected authentication without
returning a password. See [`CONFIG_PERSISTENCE.md`](../../docs/CONFIG_PERSISTENCE.md)
for the at-rest mechanism and the still-unsupported ZTE/UFI operator-login paths.

Procedures live in `src/rpc/procedures/<domain>.procedure.ts` and are wired into `src/rpc/router.ts`. The shared schema types and validation constants are defined in `@ceraui/rpc` (`packages/rpc/`) and consumed by both the backend and frontend.

The `netif.router_cellular` status marker exposes only vendor, model, USB
vendor:product, classification, and duplicate-model status. USB serials remain
in the internal scan cache for existing identity logic and are excluded from
this marker by the wire projection and shared schema.

Key streaming procedures:

| Procedure | Purpose |
|-----------|---------|
| `streaming.start(config)` | Overlay optional fields on saved stream config, then validate and admit one lifecycle attempt; concurrent/cancelled admission resolves as typed `busy`/`cancelled` plus `attemptId` |
| `streaming.stop()` | Cancel/stop the active lifecycle generation and return a typed stop result |
| `streaming.setConfig(fields)` | Persist config fields without starting the stream |
| `streaming.setBitrate({ max_br })` | Hot-adjust bitrate while streaming |
| `streaming.getPipelines()` | List available GStreamer pipelines |
| `streaming.getAudioCodecs()` | List available audio codecs |
| `streaming.getConfig()` | Return current config snapshot |

All setters return `{ success: boolean, applied: <fields> }`. The `applied` object reflects post-validation values actually written to config. Clients must lock their UI to `applied`, not to the raw input.

`network.configure` follows the same rule for bond toggles: it reads the
post-mutation `netif` projection back and returns that result, never the requested
boolean. Duplicate-IP links use one eligibility predicate for both the displayed
Included/Excluded state and SRTLA IP-list/bind-map admission. A link with a valid
physical bind row can be included; one that cannot be mapped is refused with
`bond_unmappable`. Operator exclusions persist in `config.json` under canonical
physical link IDs, so they survive backend restarts and interface renames.

`streaming.start` accepts a partial config. An empty `{}` starts from the complete
persisted stream configuration; defined fields override only their saved counterparts.
A manual address/port switches away from both saved managed-relay fields, while a
managed relay server switches away from the saved manual address/port. An omitted
audio codec remains omitted and uses cerastream's engine default; only an explicitly
stated codec is registry-validated.
The merge occurs in the shared streamloop update seam, so UI starts and control-channel
reconnects have the same semantics.

When Auto cannot yet identify one microphone on the selected USB camera,
Start allows up to four seconds for the device list to settle. Stop cancels
the wait. With no mix and no unique match, the stream starts in silence.
An engine restart preserves that silence. A late device listing or a save
for next time cannot change the running route or its label. See the
[Auto audio contract](docs/agents/auto-audio-same-physical-device-only.md).
Live mixer controls use the public input IDs from the admitted session,
including in mock mode. See [confirmed audio](docs/agents/streaming-rpc-procedures.md).

All start origins share `stream-session-orchestrator.ts`; UI, autostart, remote
control, and set-profile cannot launch parallel engine sessions. The backend
publishes additive `status.stream_lifecycle` transitions and keeps legacy
`is_streaming=false` until the engine confirms the stream. Boot/reconnect
reconciliation adopts a stream that survived a backend process restart. A timeout,
query error, or contradictory engine status stays `reconciling`; the reconnect-heal
path retries instead of publishing a false idle state.

Composition seeds the existing lifecycle projection from its owner before first
hydration: retained protection is `reconciling`; absent/unprotected boot is `idle`.
Until the previous sender is accounted for, that `idle` is published as `reconciling`.
This state-only initialization neither broadcasts nor awaits an engine query
before the server binds. The first safe transition still publishes, including
same-state reconciliation. Runtime status evidence retains its producing client/epoch
predicate and is invalidated at new Start, client acquisition and Start commitment;
neither old-session idle nor pre-Start subscription replay establishes current idle.

Silence after a successful subscription is UNKNOWN, never idle. The factory's
`streamLiveness()` is the tri-state admission accessor; a failed sentinel write
also keeps protection unconfirmed and retries rather than latching success.
Possibly-effectful Start failure requires acknowledged rollback Stop before idle
settlement or retry, independently of its original typed error. The operator's
existing Stop RPC can affirm idle on an unowned engine; passive reconciliation
must not Stop an unknown survived stream. Adopted-client status remains current
after probe expiry. See the [engine seam](docs/agents/streaming-engine-seam.md),
including the owner-gated, out-of-scope engine-status-snapshot follow-up.

Fresh boot with an absent `/run` sentinel, an open launch guard and no surviving session is an unprotected
admission baseline: Start and update admission remain available even if the engine
is silent. Observation gates while in flight, not forever after silent completion.
A present/unreadable sentinel, adopted session or unconfirmed launch rollback retains
UNKNOWN protection until current positive idle evidence; no automatic Stop is sent.
Confirmed cleanup restores that absent-sentinel baseline at every generation, so a
later silent reconcile does not block Start or engine-death restoration. Failed
sentinel removal keeps the leaf UNKNOWN and retries on the next affirmative idle
evidence. Cancellation preserves launch cleanup certainty and operator Stop
acknowledgement; unused probes preserve the live subscription. Update and disruptive
consumers now read the import-free `stream-liveness.ts` leaf through the synchronous
system adapter. The initial-reconciliation latch, positive legacy live evidence
and the owner's own lifecycle projection can only withhold idle. The leaf owns
physical sentinel absence; the adapter adds no independent sentinel read or
more-permissive fallback.

Stop also cancels a generation waiting for D8 update admission, including the
idle no-update case, before any launch or OTA marking. Each caller's Stop intent
is processed before joining or parking shared cleanup. Operator intent requests
marker disarm and immediately revokes pending commitment and delayed arming
authority; engine-loss and reconfigure retain intent. Cancellation settlement
waits for parked Stop before cleanup, preserving engine-mutex ordering and the
physical sentinel. Successful marker removal prevents fresh-factory restoration;
marker I/O/corruption remains a separate recovery limitation. Joining operator cause
survives cancellation and parked release. Restoration re-reads the marker after
its awaited runtime observation, so removed intent cannot authorize a new launch.
An import-free operator-intent token also fences default launch preparation and
internal Start waits before a generation exists; stale restoration settlement
cannot publish a recovery after Stop. The token is not idle evidence.
Profile reconnect likewise captures intent before its machine Stop await and
checks before replacement Start, so a joining operator cancels the restart.
The separate OTA sentinel stays through parked or failed
stops and unknown engine state until confirmed idle/cleanup. Submitted cleanup
owns one flight even after its caller times out; reconciliation cannot admit a
new launch while that cleanup is pending. Socket loss and incomplete launch cleanup
retain the generation and last confirmed live status. Guard rejection executes no
projection setters. Reconciliation adopts both media truth and the OTA guard.
See [the ownership state machine](../../docs/START-LIFECYCLE.md).

A private launch record beside the sentinel carries sender and reservation evidence
across a backend restart. Start, modem mutations and updates stay closed until that
evidence and a fresh engine read confirm release. See
[the restart hold](../../docs/START-LIFECYCLE.md#launch-record-and-restart-hold-exists-host-tested).

Real-child subprocess regressions
reject termination-induced zero exits without losing genuine completed CLI
success during output drainage, with exact injected-clock TERM/KILL/reap/drain
budgets and independent real-child SIGKILL/reap proof. The real-child 10-second
safety detector is not an oversubscribed-host latency claim. Readiness-driven
fixture clocks tolerate delayed child scheduling. These host proofs do not qualify
kernel-uninterruptible children or either board.

Stop uses a fresh, short-lived cerastream control connection. The engine processes
one request at a time per connection, so sending stop on the session connection and
then closing it can discard an unread stop behind another RPC. The backend dispatches
stop independently, closes the old session client to interrupt pending local work,
and signals completion only after the engine replies with its idle state. The
connect-plus-acknowledgement request is bounded at 6.5 seconds, leaving 5 seconds
for cleanup and a 0.5-second scheduling margin inside the unchanged 12-second
lifecycle bound. A connection resolving after the request deadline is closed
before it can dispatch. If an already-dispatched request misses acknowledgement,
its outcome is unknown and the lifecycle reconciles engine truth after
`stop_failed`.

### Cellular activation

Cellular status polling is observation-only. NetworkManager owns automatic GSM
activation and its retry budget; a refused APN no longer causes CeraUI to issue
another explicit activation every 30 seconds. Profile creation and operator
configuration remain unchanged, and status still reports the modem's live state.

### Software update admission

The credential-expiry reader [EXISTS] reads only the active public APT client
certificate, using the same package-before-legacy pair selection as add-on TLS.
It accepts PEM/DER, bounds and anchors no-follow regular-file reads, checks
trusted ownership/ancestry, and refuses incoherent packaged `not-after` metadata.
Only a local digest and UTC expiry leave the reader; errors become closed codes.
It never opens the private key. Date observation is not key-match, chain,
revocation or server-acceptance proof. An isolated tick/startup observer produces
90/30/7-day and expired notices through a dedicated durable intent/acknowledgement
journal, even while live, automation is off or recovery gates updates. Undismissed
notices retain their identity across backward-clock boots; details stays
unavailable below the recorded/process clock floor. Schema 2 reads old schema-1
history without resetting it, and unchanged active ticks do not rewrite it.
Reader/ledger faults emit only a closed reason once per fault-state change. Pair
existence uses the TLS consumer's symlink-following probe; selected public reads
remain no-follow. Details RPC reads its cached public projection only. Device
clock dates are not synchronized-time or edge-rejection evidence. Host durability
proof is fresh-process reload after injected faults, not power loss.
See [device updates](../../docs/DEVICE-UPDATES.md)
and the [journal contract](docs/CREDENTIAL-NOTICES.md). Both-board proof is owed.

Genuine D8 interruptions now schedule an informational download-hold notice on a
detached macrotask, after the unchanged package/OS interruption path. Its private
versioned ledger, acknowledgement-before-dismissal callback and startup/tick
observer are independent of `agent.json` and update admission. Intent is committed
before publication; notice-write failure falls back to an in-memory notice, while
unknown reads defer without replacing evidence. The accepted pre-commit crash-loss
window and bounded-worker/host-latency limits are explicit in
[`DEVICE-UPDATES.md`](../../docs/DEVICE-UPDATES.md#download-hold-notice-exists-host-tested-board-qualification-owed).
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
publication. A readable baseline permits at most one intent write attempt per
interruption, without failed-write retries on later ticks. Each queue action
starts on a separate macrotask turn; synchronous filesystem calls can still occupy
the shared event loop after admission returns. This is not a stream-launch latency
SLA or board qualification.

The accepted [download-hold tombstone residual](../../docs/DEVICE-UPDATES.md#download-hold-notice-exists-host-tested-board-qualification-owed) describes the rare overlapping-admission and exact-capacity sequence that can repeat a truthful notice until the next accepted relaunch retires it.

An unreadable or ambiguous present capability declaration is an unknown regime,
not a legacy image. Package refresh/discovery and manual/automatic installs refuse
with the existing typed reason and retain the file until a valid later read.
Owned systemd identity alone is not completion: missing/malformed terminal exit
properties keep the observer running without success or cleanup. Duplicate
board/build/slot identity declarations likewise refuse. Host proof and recovery
limits: [capability and terminal evidence](../../docs/UPDATE-RECOVERY.md#capability-regime-and-terminal-package-evidence).

Scheduled installs require readable idle authority. A present invalid `idle.json`
keeps `awaiting-idle` and yields the existing `activity-unknown` blocker; it is
not replaced or cached as a default. Genuine absence retains the boot-time idle
baseline. Slot-mirror metadata accepts both a regular `/etc/os-release` and its
standard exact link to `/usr/lib/os-release`, without relaxing generic authority
reads. These boundaries are host-tested, not installed-board qualification.

On images declaring `apt-all-packages`, APT discovery simulates an upgrade,
refuses removal plans or held first-party packages, and admits only candidates
from the permitted Debian Trixie suites or apt.ceralive.tv. Commit installs the
discovered packages by exact version inside one detached flock-protected service;
the backend can restart without releasing the lock. Stable APT sources remain
enabled when beta is selected. Older images keep the original 15-name path.
No capable device image has been released. The candidate-origin fix was
bench-tested with the capability enabled on a Rock 5B+: it identified and
installed `ceralive-apt-credentials` 1.0.0→1.0.1 through authenticated update
RPCs. On 2026-09-28 the Rock 5B+ completed apt at 18:06:04Z, yet the backend
still reported `installing` / `committing` 84+ minutes later until a restart.
The detached-unit identity checker rejected systemd's real flock-wrapped
`ExecStart` rendering (`flock wrapper does not match`), repeatedly blocking
observation of the successful exit. The repaired identity check was exercised on
both benches; both installs then reached the next bug: the backend exited before
the orchestrator persisted `COMMIT_SUCCEEDED`, and resumed to sticky
`failed / commit_unit_absent_on_resume` with the pending plan intact. The capable,
orchestrator-owned path now persists `restarting-services` before its deliberate
exit; legacy images retain their old restart/reboot behaviour, and a genuinely
uncertain commit still fails closed. The new build has not yet been board-proven.
See [`DEVICE-UPDATES.md`](../../docs/DEVICE-UPDATES.md).

APT simulation parsing [EXISTS; host-tested] now accepts the real temporary-break
lists (including apt's final space) and repeated reverse-dependency notes without
adding those names to the install set. Discovery and pinned preflight share the
row parser; malformed rows, broken configure and every removal/purge still refuse.
The unchanged 2026-10-22 Orange Pi nginx capture is the primary regression.
Refusal journal records include reason, closed stage/substep and redacted detail
bounded to 300 characters; full sanitized fingerprints still deduplicate repeats.
Legacy package-list headings also accept CRLF. This is parser/journal host proof,
not installed-board update qualification. Install rechecks also accept apt-get's
weak-dependency/list prose without granting those names install authority.
Discovery and detached argv checking use one code-unit comparator; APT children
force the C locale. Discovery and pinned parse failures have distinct dedupe
steps, and hold-command failures retain simulation provenance. First-party-held
policy refusals instead carry `stage=held-policy`, with reason and step unchanged.
This remains host proof. Successful fallback-solver `Solving dependencies...` progress also
remains context in both paths; malformed rows after progress still refuse.
The locale child regression additionally proves inherited environment preservation.
The pinned grammar negatives compare against their valid `context=1` companion,
so a mismatched expected package cannot mask a skipped malformed row. This is
host proof, not installed-board update qualification. See the
[discovery contract](docs/agents/software-update-check-contract.md).

Candidate provenance joins two APT readings: `apt-cache policy <name>` supplies
the version's package-file line, while one unscoped `apt-cache policy` reading
supplies that complete line's Release Origin/Label and suite for the whole batch.
Missing or conflicting metadata leaves the package informational. The test
fixture captures both command forms from the Rock 5B+ on 2026-09-27.

The separate packaged `/usr/sbin/ceralive-update-recover` is a root-only local
maintenance tool for one cross-slot failed reason. It requires the backend to
be inactive and effectively masked, reads exact expected current-slot evidence,
and durably archives the old plan before a narrow failed-to-idle transition.
It has no RPC/remote/sudoers entry. Its injected-probe decision tree is tested
without root; real systemd/APT board proof is still owed. See
[`UPDATE-RECOVERY.md`](../../docs/UPDATE-RECOVERY.md).

`startSoftwareUpdate()` acknowledges dispatch synchronously. Its asynchronous
update-check continuation clears cached downloads and checks space before stamping
planned shutdown, immediately before the detached package transaction launches.
A refused preflight leaves the armed-stream marker unchanged and clears the
update overlay with a typed reason. The 256 MiB reserve is an engineering margin
for transient unpack overhead, not a guarantee against running out of space.
After the transaction settles, direct bounded cache cleanup is best-effort;
failure adds a warning to success without changing the transaction verdict.

### Broadcast Events

The `encoder-load` collector derives MPP core count from procfs and adds
per-block raw load/utilization plus bound-session ownership. RGA scheduler load
is read independently; quantities its driver does not publish remain unknown.
Legacy percentage/clock-active/unavailable readings remain compatible. See
[`Encoder-load contract`](../../docs/ENCODER-LOAD.md) for exact fields,
source-derived fixtures, and the clock fallback's retirement condition.

The backend pushes typed events to all connected clients via `src/rpc/events.ts`. Each event type carries a monotonic `seq` counter that resets on server restart.

| Event | Interval | Source |
|-------|----------|--------|
| `netif` | 5 s | `modules/network/network-interfaces.ts` |
| `uplinks` | 5 s / on change | `modules/network/uplink-health/` |
| `uplink-steering` | on change + post-login snapshot | Persistent steering availability/refusal state |
| `uplink-shaper` | 5 s / lifecycle edge + post-login snapshot | Priority mode, realized CAKE/HTB algorithm, or honest degraded state |
| `uplink-flows-reset` | hard-down only | Transient `{iface, linkId}` conntrack-reset notice |
| `sensors` | 1 s | `modules/system/sensors.ts` |
| `gateways` | 2 s | `modules/network/gateways.ts` |
| `modems` | 30 s | `modules/modems/modem-update-loop.ts` |
| `status` | on-change | Streaming state transitions |
| `config` | on-change | `setConfig` / `start` / `stop` |
| `wifi` | on-change | WiFi scan / connect / disconnect |
| `relays` | on-change | Relay list mutations |
| `ping` | 5 s | Heartbeat (frontend reconnects after ~15 s silence) |

After a client authenticates, the backend immediately pushes a full snapshot of every event type. Clients don't need to wait for the first periodic tick to render.

See [`docs/RPC_COMMUNICATION.md`](../../docs/RPC_COMMUNICATION.md) for the full wire-protocol reference.

### Shared-client uplink steering

`modules/network/uplink-steering/` owns `inet ceralive_share`, stable namespaced
flow marks, per-uplink policy-route support, and the single-flight reconcile loop.
Only packets entering a registered hotspot/shared-LAN zone are eligible; local
traffic and foreign nftables tables are structurally outside the generated rules.
Hard-down removes new-flow selection before a mark-scoped conntrack flush and
route teardown. Post-commit stale-route cleanup failures retain live steering and
forwarding; the coordinator retries pending cleanup after successful or unchanged
reconciles. Full design, failure behavior, deployment dependency, and netns
coverage: [`docs/UPLINK_STEERING.md`](../../docs/UPLINK_STEERING.md).

### Streaming-first uplink shaping

`modules/network/uplink-shaper/` consumes steering's shared-uplink set and installs
a two-band priority hierarchy while streaming. Local traffic remains uncapped;
only `CLIENT_FLOW`-marked client traffic reaches the adaptive CAKE/HTB ceiling.
Ownership, AIMD behavior, failure reporting, and real netns classification proof:
[`docs/UPLINK_SHAPING.md`](../../docs/UPLINK_SHAPING.md).

## Conventions

Disruptive helper mutations use checked request-owned process groups, then the
baked descriptor's submitted unit jobs. Success/exit 1 is not descendant retirement;
only actual child exit plus ESRCH from the negative owned PGID settles that boundary.
Fixed root-only spawning retains child-only timeout signaling and partial output.
Only the runner's own pre-spawn checks/preparation/abort or Bun Error tags
`socketpair`/`fcntl`/`posix_spawn` prove no dispatch and release without probes/retries,
preserving the original error. Audited at bun-v1.4.2..v1.5.0; classification unchanged.
1.4.3 added kill-then-reap on `pidfd_open` failure (oven-sh/bun#40080, f86be9d).
Exec can still precede that throw without a handle. This, absent/unknown tags and non-Error throws
recover through the launcher's pre-exec `$$` file, never a census. The checked launcher
execs `/usr/bin/bash -c` with a builtin write-before-exec contract; write failure exits125
before helper effects. One UUID file is exclusively precreated in root-owned0700
`/run/ceralive/addon-launch/`; its retained FD survives early unlink. Normal handles
never read it. Valid2..2147483647 identity uses group-plus-unit proof; invalid/unreadable
bytes stay UNKNOWN. Empty pidfd identity releases immediately under the fixed-Bun
assumption that every naturally reachable post-exec throw reaps first; untagged/future
absence gets cancellable100/200/400ms re-reads, not independent death proof. Reaudit
any runtime/options change. Cleanup follows retirement/no dispatch, best-effort and
inode-checked. First-use sweep has no current active files; crash residue is not adopted,
UUID-bound and reboot-cleared. First-observation cancellation schedules no late retry.
The tag proof is specific to those audited fixed options, not a generic errno whitelist.
Zombies can over-hold; session-changing descendants and delegated daemon/manager
work are outside group containment. Generic outer census and direct unit evidence
remain separate from normal group authority. Restart clears process-local holds, not proof of external completion;
the service cgroup's mixed kill policy still applies. D249/D257 and the missing total
preparation deadline are unchanged. See [update recovery](../../docs/UPDATE-RECOVERY.md)
for the exact source anchors/limits and outstanding BOTH-board launcher/retirement/restart/pidfd drills,
including installed Bash, `/run` sandbox permissions and per-step file write/removal.
Forcing post-exec pidfd failure on an installed image needs privileged instrumentation;
unprivileged host seccomp evidence does not qualify it.

Confirmed generic family success survives a joined sibling observation exception.
An unsuccessful unbound observation exception stays UNKNOWN while repository
candidates are still observed; UNKNOWN alone never authorizes route release.
Host-uplink observers isolate repository exceptions as typed UNKNOWN and drain
submitted siblings before releasing the election flight. UNKNOWN is never
repository success or permission to release an owned preference. Independent
generic connectivity still supplies the existing fallback. See
[`HOST-UPLINK-ELECTION.md`](../../docs/HOST-UPLINK-ELECTION.md).
Repository success on the first/default candidate stops speculative sibling
probes. Only a failed first candidate opens a four-worker, input-ordered pool;
held preferences independently observe natural winners through that same ceiling.
Natural recovery carries its proven path identity into the serialized route
writer. A changed/unusable natural winner or expired proof withholds deletion,
resets recovery, and keeps maintenance armed; release remains forward-only.
The coordinator delegates default-interface observation and natural-recovery
coordination to small network modules; route serialization stays in the writer.
The retained-realm kernel regression explicitly probes kernel support and prints
a skip reason when realms are erased. A mandatory target-shape regression covers
the same recovery identity without realm/classid support.

- **Runtime**: Bun only. No Node-specific APIs (`node:path`, `node:os`, `node:fs/promises` are fine).
- **Process spawning**: `Bun.spawn()` / `Bun.$` shell — not `node:child_process`.
- **Bounded command outcomes**: `execFileP` and `run` reuse `bounded-spawn.ts`; a timeout/abort we issue is failure even if TERM exits zero. A genuine zero observed first survives later drainage cancellation. Partial output and the existing runner errors are retained. The add-on validator uses the same collector and maps timeout to validation failure/auto-disable. These are host-tested contracts, not board qualification.
- **File I/O**: `Bun.file().text()` / `Bun.write()` — not `fs.readFileSync`.
- **Preference files**: read/written via `helpers/config-loader.ts`; mixed runtime config validates safety-bearing fields through strict authority first, then salvages ordinary preferences from those same parsed bytes. Invalid authority closes config access/saves until a valid reload; it cannot silently erase a bond opt-out or enable modem/add-on admission.
- **Authority files**: use the shared bounded stored-state/strict JSON reader, not the permissive preference loader. Setup opt-outs, idle, auth-token membership, modem recovery/FCC opt-in, add-on descriptors and qdisc ownership are authority, not caches.
- Bluetooth preference is service intent, not cosmetic: unreadable/ambiguous presence refuses the boot reconcile with no enable/disable/stop effects, while genuine absence leaves the image's state alone. Runtime dongle metadata rejects duplicate state members instead of projecting a last-wins `up` row. Stored formats are unchanged; neither repair claims hardware qualification.
- **Error handling**: `invariant` from `helpers/invariant.ts` — not `process.exit`.
- **All device control**: oRPC over WebSocket — no new HTTP REST endpoints.

## License

GPL-3.0. See the [LICENSE](LICENSE) file for details.
## Start-failure diagnostics

Terminal start failures retain the engine's original diagnostic `message` beside
the typed class/code. It is logged and carried in notification params, so JSON-RPC
reasons such as an unavailable ALSA capture device are not reduced to `-32602`
alone and stay readable in the device log.

That detail lands in the **log**, not the operator's toast. CeraLive operators
have no console, so the failure toast renders the localized class + retry state
only and points at Settings → System Logs; the verbatim engine string (and any
shell command or systemd unit name) never appears in user-facing copy.
