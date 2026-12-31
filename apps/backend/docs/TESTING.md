# Backend test isolation and evidence

Read [test prerequisites](../README.md#tests) before running the suite. Use a disposable full checkout.

## Parallel test isolation

The package's `test` script runs `bun test --parallel` on the pinned Bun 1.5.0.
Parallel execution was adopted on 1.4.2 after five smoke runs and twenty consecutive
clean full-suite runs. Files run
in isolated worker globals across worker processes, but filesystem paths are still shared.

Tests that
persist fixtures must use per-file `mkdtemp` roots and the existing path setters
(runtime config: `setConfigFilePath`). Before production ownership initializes,
the test preload gives every file a private OTA streaming sentinel: a parallel
file cannot supply another session's initial liveness through `/run`, and the
inherited marker is never removed.

Tests of retained/unknown sentinel evidence
still create explicit fixtures. The USB-tether source fence scans its own
temporary snapshot of tracked and new non-ignored source, excluding runtime
markers; missing source remains an error. The modem-transition fixture controls
its polling clock.

Bun's GC-sensitive synchronous-loop defect (oven-sh/bun#40078)
is fixed upstream in 1.4.3. Real add-on/GPG and source-routing Git checks retain
the async test-command helper because it does not block the event loop, with
real child execution and all existing assertions.

See [Backend per-file test isolation](agents/dev-mock-seams.md#backend-per-file-test-isolation) for these contracts.

## Hosted checks

Backend hosted-CI stability [EXISTS; host-tested] keeps explicit child deadlines
separate from test hang budgets, synchronizes transport namespace/listener setup,
and bounds the package-scope timing sweep at completed calls without removing its
live-call assertions. See [test boundaries and limitations](../../../docs/BACKEND-CI-STABILITY.md).

## Modem fixtures

Redacted, hardware-derived modem diagnosis inputs live in
[`src/tests/fixtures/modems/`](../src/tests/fixtures/modems/README.md). Their README
records the installed/candidate versions, per-port timing, separately observed
MM details, and unexercised portal-credential cases. These are observations for
regression tests, not a device-support certification.

### Offline APN Help

From `apps/backend` in a disposable checkout with the pinned Bun:

```sh
bun test ./src/tests/apn-catalog-isolation.test.ts ./src/tests/apn-help-rpc.test.ts
bun scripts/measure-apn-catalog.ts --samples 30
```

The isolation test starts the modem loop with a fake monitor, copies a
synthetic profile, polls it and starts a simulated stream. It drives the
ordinary dialog reads through the router. The mounted frontend test
`ModemConfigDialog.apn-help.test.ts` checks that opening the dialog sends
no Help request. The backend holds the first read open while two callers
share it and other control replies complete. No elapsed-time assertion is
part of the test.

Run the measurement separately on a quiet host. It uses the shipped JSON
and the Debian `xmlSha256` blob in the [locked source cache](../../../scripts/carrier-catalog/README.md)
or the identical `/usr/share/mobile-broadband-provider-info/serviceproviders.xml`.
Both digests must match. The XML index uses the first Internet APN per
network for comparison only. It does not choose production examples.

Each round starts fresh processes for a no-lookup control, JSON, XML and
mocked RPCs, in that order. Imports and process startup are outside the
timer. OS pages can be warm. `tick` is the smallest positive delta in
300 clock pairs. `gap` is the longest `setImmediate` interval spanning
the load. Heap and RSS are changes across full collections with the index
retained. `extra` subtracts that round's control before computing quantiles.
Warm hit and miss probes follow one priming call each. `rpc.mm` measures
the mocked modem and SIM reads separately from the authenticated RPC.
Fewer than 30 samples or a missed target returns a nonzero status. Host
results do not establish hardware latency or live stream performance.

## OS staging evidence

OS-stage command receipts live in [`src/tests/fixtures/real-device/`](../src/tests/fixtures/real-device/README.md).
Systemd 257 omits empty exec-list properties: guardian ownership permits missing
`ExecStartPre`, `ExecStartPost`, `ExecStop` and `ExecStopPost` only.

A present
nonempty hook, duplicate property, changed identity or noncanonical ExecStart
is still refused. Guardian, orphan and RAUC observation share the orphan lane's
strict key parser. Real idle-board fixtures prove output parsing, not successful
staging, resource retirement or lock release on hardware; those need the re-drill.

The isolated Rock guardian receipts additionally cover loaded failed and active
exited units through the existing ownership and orphan parsers, with explicit
test-only identity aliases. They are not product-unit recovery qualification.
Every never-launched runner failure now uses the shared private/kernel/client/
outcome/pin settlement proof before releasing the guardian.

Successful proof
preserves typed cancellation/admission reasons; failed or thrown proof stays
unsafe with its cause retained. Kernel lock rows correlate filesystem device
and inode through validated fd/mount metadata. Helper-child churn is rescanned
within a fixed budget; persistent unexpected membership refuses.

Exit-75 cleanup
retires provenance only after checked stop/reset replies and positive absence.
Further read-only Rock receipts exercise the transport selector's real DNS and
curl marker framing, failed versus empty route-table reads, and idle RAUC
observation. Their coverage matrix states the live-install branches still owed.

## Rock helper capture

The second isolated Rock receipt ran the capture-base product helper with historical
test-directory overrides. The shipped helper now has fixed root-owned paths;
guardian tests use a generated copy differing only in two constants, while singleton
tests execute the unmodified shipped helper's independent observer mode.

Historical
environment names in the receipt are inert capture aliases documented in its README.
Individual flock/bash/sleep cmdlines and inherited fds,
whole kernel lock tables, exact combined observation replies and a live
ACK-pending window now feed production parser tests.

Starting-before-ready,
transient stat children and different-filesystem/same-inode golden coverage were
attempted but not captured; live-install resource branches remain owed. See the
fixture README for normalization and scope. The replay adapter derives the
kernel device from the captured lock fdinfo and mountinfo before supplying
device-plus-inode inputs to the guard parser; no capture or assertion is changed.
