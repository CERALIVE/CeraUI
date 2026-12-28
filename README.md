# CeraUI

[![CI](https://github.com/CERALIVE/CeraUI/actions/workflows/build-check.yml/badge.svg)](https://github.com/CERALIVE/CeraUI/actions/workflows/build-check.yml)
[![Release](https://github.com/CERALIVE/CeraUI/actions/workflows/publish-release.yml/badge.svg)](https://github.com/CERALIVE/CeraUI/actions/workflows/publish-release.yml)

Web-based control interface for live video streaming with cellular bonding. Built with Svelte 5 (frontend) and Bun (backend).

Use **Live** to choose a source and stream, **Network** to manage links, and **Settings** for logs, updates and device controls. For help, [join the community](#support-the-project).

## Quick Start

Use Bun **1.5.0**, matching `.bun-version`, `packageManager`, `mise.toml` and CI.

Use a disposable checkout on a trusted development network, never a device. Work from the checkout root with Git and Node 26. Installation sets Git hooks. Keep the root `.env` absent and use the tracked `.env.development`. Leave `VITE_DEVICE_HOST` unset: Vite defaults to localhost. The device proxy override binds Vite to `0.0.0.0`. Do not assume the backend is local-only.

**Both paired and backend-only mocks need the external `srtla_send` executable.** The workspace helper is not the binary. After printing the mock banner, the backend checks read access before binding. `apps/backend/setup.json` sets `srtla_path` to `/usr/bin`, so changing `PATH` or relying on the shell fixture will not work. Check that `/usr/bin/srtla_send` is a readable, executable file for this host.

```bash
bun install --frozen-lockfile
```

Missing sender on Linux amd64? Use Bash, curl, `sha256sum` and `dpkg-deb` in this disposable checkout to extract the pinned CI package without a system install:

```bash
set -euo pipefail
sender_step="$(bun scripts/ci/visual-container.mjs sender)"
bash -euo pipefail -c "$sender_step"
runtime="$PWD/dist/ci-runtime/usr/bin"
chmod +x "$runtime/srtla_send"
test -f "$runtime/srtla_send"
test -r "$runtime/srtla_send"
test -x "$runtime/srtla_send"
```

The CI step checks the package hash, name, version and architecture before extraction. Set only `srtla_path` in the disposable `apps/backend/setup.json` to the absolute directory printed by `echo "$runtime"`. Do not commit that edit. A full build removes `dist/`. On other hosts supply a verified native sender instead.

Start the pair from the checkout root:

```bash
bun run dev
```

Open `http://localhost:6173` by default. Backend development tries `PORT` if set, then 3002, 8080 and 8081. Keep 3002 free for the default socket. The mock starts with three modems and WiFi. See [mock scenarios](#mock-scenarios), [tests](#development), [frontend](apps/frontend/README.md) or [backend](apps/backend/README.md).

## Project Structure

```
CeraUI/
├── apps/
│   ├── frontend/     # Svelte 5 PWA
│   └── backend/      # Bun/TypeScript server
├── packages/
│   ├── cerastream/   # @ceraui/cerastream private workspace IPC client
│   ├── rpc/          # Shared RPC schemas + validation constants
│   ├── srtla-send/   # Private sender helper
│   └── i18n/         # Internationalization (10 languages)
└── docs/             # Documentation
```

## Features

### 3-Destination Navigation

The app is organized into three primary destinations:

- **Live**: a unified device-first source list leads the destination: every capture device, built-in pipeline, test pattern, and LAN network-ingest (RTMP/SRT) slot renders as one picker. The Audio card includes "Codec & delay" alongside source selection and, on supported engines, a mixer. Below it, a "Stream setup" card shows three always-visible readiness rows (Encoder, Destination, Network; no collapse, no ready bar) each fusing a state dot with its config summary and a one-tap edit/fix affordance, plus the Start control. Pick a source, adjust encoder/server settings, and go live. While streaming, the view switches to a live cockpit: telemetry strip, bitrate hot-adjust, per-link ingest stats, and Stop. A persistent HUD bar shows four at-a-glance facts (live/idle/unknown/offline state, health verdict, bitrate, SoC temperature) across all destinations, with per-link signal detail and full telemetry available in an expanded sheet.
- **Network** — connectivity overview. Bonded link status, WiFi networks (connect/disconnect/forget), cellular modems (APN, roaming, network type), Ethernet interfaces, hotspot configuration, and provider-aware Bluetooth controls. PipeWire images never try to start the retired BlueALSA unit, and a connected Bluetooth microphone is offered only when the installed provider agrees with the selected audio backend. Newly attached cellular hardware remains visible while modem services probe it. After two authoritative misses, only strong cellular evidence retains a non-actionable “Not controllable” row; descriptor-only guesses disappear and stay retired while attached, including across monitor restarts. Bluetooth descriptors never qualify by shape alone: wireless admission requires the full RNDIS triplet `e00103`, and `ID_MM_DEVICE_IGNORE=1` always excludes the device. Successful SIM PIN, PUK, and PIN2 unlocks update the affected modem row immediately over the existing push channel, without a page reload. The same-subnet notice is informational and never blocks a connection. The policy-route self-check and its warning are retired.
- **Settings**: system and device configuration. All actions open focused dialogs: cloud remote, LAN password, SSH, logs, software updates, power, version info, and per-protocol network-ingest (RTMP/SRT) enable/disable. [Software Updates](docs/DEVICE-UPDATES.md#compact-software-updates-dialog-exists) groups system and kernel checks in the footer and keeps package refresh separate. Preflight refusals report their reason and clear the progress overlay. For the later latch release after acceptance, see [D8 Known gaps](docs/agents/the-device-update-system.md), item (c).

A dev-only DevTools destination is available in development builds.

The SSH-at-boot choice is stored in the existing device config and restored on
each OS slot after password sync. Temporary Start/Stop remains independent.
See the [SSH persistence contract](apps/backend/docs/agents/dev-mock-seams.md#ssh-boot-persistence-is-a-second-axis-not-a-side-effect-exists).

### Stream recovery

[Start and Stop](docs/START-LIFECYCLE.md) distinguish an unanswered request from a refusal. A 75-second timeout does not permit a blind retry. The 90-second watchdog can leave the outcome unknown; use the band’s Stop. [Automatic starts](docs/START-LIFECYCLE.md#dispatch-checks-and-automatic-waits-exists-host-tested) can wait for modem recovery. [Launch protection](docs/START-LIFECYCLE.md#launch-record-and-restart-hold-exists-host-tested) survives restart. On an unscoped engine, rollback after an uncertain dispatch can stop another stream. These are host tests, not board proof.

If the video input changes during Start, CeraUI can try once more after it
confirms the previous launch has ended and the engine is idle. Stop cancels
the retry. If the input changes again, check the camera and cable before
starting again.

**Video source detected again** means a missing source is back in the
device list. Check for a moving picture at the receiver. The stream can
still be on black standby. See [capture events](apps/backend/docs/agents/capture-events.md).

**Streaming settings RPC [EXISTS].** Settings clients can save the producer's
balancer selection or clear a saved codec with `video_codec: null` for the next
start. Saved keys, defaults and passthrough choices remain unchanged. See the
[settings contract](apps/backend/docs/agents/streaming-rpc-procedures.md#format-settings-exists).

**Live picture changes [EXISTS, host tested].** If the engine keeps streaming
but cannot confirm the picture, Live says “Change not confirmed.” The attempted
settings are not saved. After a lost Apply reply, CeraUI checks the save and
the current stream separately. It can pick up a new stream without waiting
for it to end or sending the old change again. If the new stream is stuck
stopping, Start becomes available once the engine confirms release and
local cleanup finishes. An old Stop never targets the new stream. See
[Apply recovery](apps/backend/docs/agents/apply-now-config-change-transaction-staged-persistence.md).

**Audio input backend [EXISTS; hardware qualification owed].** Capable engines
can receive saved inputs and tracks, with gain, mute and delay updates while a
mix session runs. The single-source default retains its existing engine path.
Live uses the inputs the engine accepted and the values it confirmed,
not later choices saved for the next Start. See the
[audio input contract](apps/backend/docs/agents/streaming-rpc-procedures.md#audio-inputs-exists)
and the [mixer contract](docs/agents/live-screen.md#the-audio-cards-mixer-exists).

**USB camera audio [EXISTS].** On a pipeline that supports audio, a new
Start with Auto and no mix inputs can wait up to four seconds if the listed
camera has no unique microphone match. Only a current match on the same
USB device qualifies. Start refuses a late match it can no longer verify
before dispatch. Retries share that window. Stop cancels the lookup.
The limit covers the lookup, not the whole Start. Without a match, this
Start sends neither a device nor an audio mode. That differs from choosing
**No audio** (`mode: "none"`). A saved mix skips this wait and can run
without a camera mic. See the
[Auto audio contract](apps/backend/docs/agents/auto-audio-same-physical-device-only.md).

### Updates and recovery

Read [update eligibility](docs/DEVICE-UPDATES.md#d8-stream-admission) and [known gaps](docs/agents/the-device-update-system.md) before changing admission. An enabled Start is not permission to interrupt a commit. The legacy Packages path lacks orchestrator admission and cellular gates. A scoped refusal never retries legacy; an older backend can ignore scope. Reload a mismatched tab. Check [kernel staging](docs/DEVICE-UPDATES.md#kernel-contract-partial----backend-host-proof) separately from the [mocked dialog](docs/DEVICE-UPDATES.md#kernel-update-dialog-exists----browser-tested). Neither proves physical rollback.

Wire success does not prove a new backend is running. During pending-success maintenance avoid Check and Install, preserve evidence and repair storage before restarting. See [package and slot recovery](docs/UPDATE-RECOVERY.md), [OS staging limits](docs/UPDATE-RECOVERY.md#os-staging-recovery-partial--fixture-proven-board-re-drill-owed) and [notice limits](docs/DEVICE-UPDATES.md#notifications).

Add-on mutations preserve request-owned process-group evidence even when Bun loses
the spawn handle: a checked Bash launcher records its identity before helper exec,
and recovery probes that group before descriptor jobs. Normal handles never read
the per-request `/run` file; unreadable/invalid identity remains unknown. This is
host-tested, not installed qualification. See [launcher contract and limits](docs/agents/add-on-subsystem.md).

### Access and diagnostics

See [sign-in draft lifetime](docs/agents/auth-state-connection-store-consolidation.md#sign-in-interaction-lifetime-exists), [device logs](apps/backend/docs/agents/device-logs.md), [journal readers](apps/backend/docs/agents/device-journal-reader.md) and the [System Logs view](apps/frontend/docs/agents/system-logs-view.md#7-code-map-exists).

**Events [EXISTS].** If a gap appears while you browse older events and
Retry is shown, the new-event count is a lower bound or unknown until
the missing events are accounted for.

**Full log files [EXISTS].** If the browser cannot start a full log download,
System Logs offers Retry for that log. Retry fetches it again.
After a reconnect, the System Logs boot list refreshes so **Running now**
matches the device's current boot. See the [System Logs contract](apps/frontend/docs/agents/system-logs-view.md).

**Support bundle backend [EXISTS].** Authenticated local clients can preview a
manifest and download a bounded, redacted support bundle. Privacy validation
finishes before a download ticket is issued; a secret colliding with structured
metadata refuses the operation. This reduces sensitive data without guaranteeing
an anonymous file. See the
[bundle contract](apps/backend/docs/agents/device-log-bundle.md).

**Boot version context [EXISTS].** After revisions initialize, the backend records
one structured `device started` line with the running versions, journal boot ID,
OS image, active slot and board. Optional unreadable sources remain null; RAUC
does not block startup. See the
[version contract](apps/backend/docs/agents/a-version-an-operator-reads-must-be-a-live-read.md#boot-version-context-exists).

### Network and navigation

**Modem configuration acknowledgement [EXISTS; host-tested].** Automatic APN,
credentials and operator selection are normalized before NetworkManager writes.
`modems.configure.applied` reports the saved values, including automatic APN
disabled by the device capability gate. See the
[modem save contract](apps/backend/docs/agents/a-modem-save-spends-a-reconnect-only-when-it-must.md#applied-configuration-receipts-exists).

**Destination navigation [EXISTS].** The desktop rail and mobile dock accept
successive destinations without a wall-clock throttle, including in e-ink mode.
The navigation store still ignores the current destination and blocks active
transitions. Frozen-clock regression coverage lives in
`apps/frontend/src/main/navigation/Navigation.test.ts`; browser navigation keeps
the [existing state-based assertions](apps/frontend/tests/e2e/PLAYBOOK.md#navigateto-helper).

**Wi-Fi credentials [EXISTS].** The backend sends station names and passwords
over the system bus and hotspot values through the guarded keyfile writer,
not as command arguments. NetworkManager still saves profiles for reconnects.
See [station credential transport](apps/backend/docs/agents/every-wifi-mutation-shares-one-adapter-lock.md#station-credential-transport-exists).

**Wi-Fi incarnation binding [EXISTS; backend enforcement pending].** Local status may
include an optional opaque radio lifetime token. Hotspot requests accept it
without enforcing it. The frontend binds hotspot drafts and acknowledgement to
the selected device, token, connection and dialog session. Ordinary status
patches preserve edits; replacement reloads the details and withdraws consent.
Tokenless rows retain read-only display and Stop, while guarded actions wait
for identification or a device software update. NetworkManager behavior is unchanged.
Only coherent evidence bound to the current row and observation may supply
the token; pending or failed observations omit it. Asynchronous config and mode
frames echo the token captured at dispatch; RPC replies and hotspot start/stop
frames retain their existing shapes. Remote status and settlement frames strip
the token. G1-G5 qualification is not claimed.
See [the additive protocol contract](docs/WIFI-INCARNATION-PROTOCOL.md).
The [frontend binding contract](docs/HOTSPOT-DRAFT-BINDING.md) includes
compatibility limits and the EN/es-419 release documentation handoff.

Generic raw capture inputs now have an honest, non-streamable **Raw video** row
rather than a false Cam Link identity. Both consumers use `@ceraui/cerastream`; see [publication and rollout](docs/RAW-CAPTURE-CLASSIFICATION.md).

### Other Highlights

- **Encoder bitrate**: finish typing before leaving the field. The slider follows
  the completed edit, and Save applies the device limits to the typed value.

- **Live session source switching**: the cockpit can offer engine-reported
  synthetic fallback legs alongside capture legs without adding devices to discovery.
  It retains the legacy two-capture gate when the engine lacks the contract.
  Explicit empty rosters offer no switches; legacy unknown rosters have a distinct
  notice. The [U6 hardware drill](docs/LIVE-SESSION-SWITCHING.md) remains 0/10.

- **Verified dongle credentials**: login submission verifies before saving to the
  existing permission-protected store. Failed attempts preserve a previous saved
  login; failed drafts remain only until the dialog closes. Portal reachability
  and rejected authentication have distinct messages in all ten locales.
  Router diagnostics remain reachable even without writable settings. See
  [`CONFIG_PERSISTENCE.md`](docs/CONFIG_PERSISTENCE.md) for protocol limitations.

- **Progressive Web App**: if the installed app starts offline, the retry screen
  gives way to the cached app as soon as it loads. Opening the app does not
  mean it has connected to the device.
- **Internationalization**: 10 languages with full RTL support
- **Touch/kiosk mode**: `?mode=touch` URL flag scales touch targets to 44px minimum
- **Responsive**: desktop and mobile layouts with a persistent bottom HUD dock on mobile
- **Acknowledged stream stops**: the backend reports a stop only after cerastream
  confirms it is idle; an unrelated in-flight engine request cannot swallow Stop
  while the media session continues in the background. The request and cleanup
  budgets leave an explicit margin inside the existing 12-second bound, and a
  late, undispatched connection is closed without sending a stale stop.
  Failed stop IPC also completes local cleanup without claiming engine idle;
  restoration reconciles that state before admitting its one restart. Live
  composition disable now uses staged transactional reconfiguration rather than
  a save-only acknowledgement. The companion engine correction is released in
  cerastream 2026.9.5; CeraUI 2026.9.3 prepares the consumer release. Released-build
  product-path qualification remains separate from the candidate evidence; see
  [composition lifecycle evidence](docs/COMPOSITION-LIFECYCLE.md).
- **Capability-gated AP+STA WiFi**: proven radios can keep their station link while
  hosting a hotspot; unsupported or unreadable drivers retain the honest exclusive
  switch. The deterministic virtual interface is type-checked before reuse, and
  adapters with temporarily unresolved hardware identity remain visible as
  degraded rows rather than disappearing. Physical-radio validation is still
  pending; see
  [`docs/AP-STA-CONCURRENT-MODE.md`](docs/AP-STA-CONCURRENT-MODE.md).
- **Internal radio lifetime evidence [EXISTS]**: coherent kernel witnesses,
  pair-scoped caching and duplicate classification run as detached, bounded
  sysfs observations. Legacy discovery keeps main's independent per-call behavior;
  its proposed scheduling bound moves to the later enforcement change. No new
  external process runs. WiFi status and hotspot behavior are unchanged,
  including prepare/start for unresolved radios. See the
  [backend identity contract](apps/backend/docs/agents/wifi-adapter-identity-is-the-permanent-mac.md).
- **Hotspot profile ownership [EXISTS]**: a replacement adapter no longer inherits
  another adapter's saved hotspot credentials through a reused interface name
  or UUID hint. Current and historical owners remain protected while absent;
  evidence-based orphan migration and unresolved-radio prepare/start remain.
  See the [ownership contract](apps/backend/docs/agents/wifi-adapter-identity-is-the-permanent-mac.md#hotspot-profile-ownership-exists-host-tested-only).
- **Hotspot reconciliation [EXISTS; host-tested only]**: one logical-owner lock
  serializes policy, Stop, mode changes, identity transfer and bounded boot
  restoration. An observed lost hotspot is restored up to three times while
  its saved intent remains on; Stop keeps it off. Confirmed-absent history is
  pruned; failed reads retry without granting AP teardown authority. Retained
  first-start cleanup also runs through that owner lock; Stop consumes it before
  reporting, and persisted creation instances recover safely after a service restart.
  See the
  [lifecycle contract](docs/AP-STA-CONCURRENT-MODE.md#logical-owner-reconciliation-exists-host-tested-only).
- **Device Health telemetry**: memory, per-cluster CPU frequency, DDR bus load,
  GPU load, and (on the vendor kernel) per-core decoder load, alongside the
  existing SoC temperature and load-average traces. Every signal is omitted
  rather than fabricated when its kernel interface is absent. A newly signed-in
  browser receives the latest completed device-stats reading immediately rather
  than waiting for the next periodic sample.
- **Media-load detail**: the compact per-core hint uses the driver's reported
  encode/decode/JPEG/RGA inventory. MPP load and utilization remain separate,
  including values above 100%; **Media details** opens the full bound-session
  and provenance view. Older devices keep their percentage/busy/idle/unavailable
  display. Both-board visual validation remains outstanding; see
  [`docs/ENCODER-LOAD.md`](docs/ENCODER-LOAD.md).
- **Hardware preview encoding**: on capable boards (RK3588), Settings →
  Streaming chooses software or hardware encode for the local preview, from the
  next stream on. Live shows which one the running stream uses, or why it fell
  back when the board's encoder plugin is missing or rejects a setting. A warning
  triangle marks the collapsed Preview card only on fallback. See [`docs/DEVICE-STATS-VALIDATION.md`](docs/DEVICE-STATS-VALIDATION.md)
  for the outstanding board-validation checklist (open, unrun as of writing).
- **Engine-owned codec offering**: the Encoder dialog reads the live per-codec
  encoder ladder published by cerastream, including explicit 4K60 qualification
  state. Older snapshots retain a golden-pinned board fallback rather than losing
  their encode ceiling.
- **Per-uplink health**: bounded device-specific checks feed default-route
  election. Host election prefers device-bound repository HTTPS, retaining an
  ordinary-connectivity fallback when no NIC passes. Apt waits for route repair
  and a fresh unbound family check before dispatch; see
  [host uplink policy and limitations](docs/HOST-UPLINK-ELECTION.md).
  Generic gateway checks race the first IPv4 and IPv6 targets with a 250 ms
  stagger instead of walking every DNS answer serially, while active SRTLA links
  use passive RTT/NAK telemetry instead of competing probes. Captive portals
  remain visible as degraded links.
  An update-specific, stateless selector also has fixture-proven APT/OS host
  checks per uplink and address family. Live first-party deployment validation
  awaits the update infrastructure; see `docs/HOST-UPLINK-ELECTION.md`.
- **Flow-sticky client sharing**: the backend assigns new hotspot/shared-LAN flows
  across healthy uplinks while preserving established-flow affinity and keeping
  locally-originated SRTLA traffic outside its NAT path. The image carrier is the
  remaining deployment dependency; see [`docs/UPLINK_STEERING.md`](docs/UPLINK_STEERING.md).
- **Streaming-first client shaping**: while live, locally-originated SRT/SRTLA
  traffic occupies an uncapped priority band and only steering-marked client flows
  receive an adaptive CAKE/HTB ceiling. See
  [`docs/UPLINK_SHAPING.md`](docs/UPLINK_SHAPING.md).

## Development

Use a separate disposable checkout without personal backend data. The host visual helper overwrites `apps/backend/setup.json`, `config.json`, `auth_tokens.json` and `.e2e-auth-token` in that directory without restoring them, even when snapshot updates are off.

From the checkout root, `bun run lint` includes type checks. Select `bun run --filter frontend test` for Vitest and hardware preflight or `bun run --filter backend test` for the backend in an isolated full checkout. See [backend test prerequisites](apps/backend/README.md#tests). `bun run test` covers all workspaces. Use `bun run check:tech-debt` for the debt register and `bun run test:e2e` for functional browser tests. Read [Visual CI](docs/VISUAL-CI.md) before comparing or recording screenshots.

**Visual gates [EXISTS].** `bun run test:e2e:visual` compares host-owned visual
specs. `bun run test:e2e:visual:container` compares the six container-owned files
in the workflow's pinned image. Both are needed for complete local visual
coverage; setup and environment limits are in [Visual CI](docs/VISUAL-CI.md).

Build Check and Publish Release use the same [parallel test jobs](.github/workflows/shared-tests.yml),
including four frontend shards and a merged report. See [release gates](docs/agents/release-ci-rules.md).

Build Check includes a path-filtered visual subset in a digest-pinned container.
See [Visual CI](docs/VISUAL-CI.md) for its scope and baseline recording procedure.
The eight functional E2E lanes verify complete test membership; see
[E2E CI](docs/E2E-CI.md) for recovery and cost calibration.

**Journal conformance [EXISTS].** `bun run test:journal-conformance` checks
real systemd 257 journal behavior in disposable Debian trixie containers.
Docker and a local `debian:trixie` image are required. The Build Check workflow
runs the suite on code changes and includes its result in the required summary.
See the [harness contract](apps/backend/test-harness/journal-conformance/README.md).

**Hardware-preflight tests [EXISTS].** `bun run --filter frontend test:hardware-preflight`
checks prerequisite refusals and stale-artifact cleanup without contacting hardware.
Each Playwright subprocess has a 60-second timeout, with a longer explicit test
budget (including all five launches in the missing-prerequisite matrix). Spawn
errors and terminating signals fail separately from prerequisite assertions, so
CPU contention cannot turn Bun's default five-second deadline into an empty-output
mismatch.

### Commands

| Command | Description |
|---------|-------------|
| `bun run dev` | Start frontend + backend with mprocs TUI |
| `bun run build` | Build for production |
| `bun run --filter frontend dev` | Frontend only |
| `bun run build:frontend` | Build frontend only |

### Mock Scenarios

Complete [setup and sender checks](#quick-start) first. Choose one command from the checkout root. The [mock subsystem](docs/agents/mock-subsystem.md) validates fixtures with Zod at startup
and resets between tests on request via `resetMockState()`.

Mock modems identify their own USB-network interfaces with `usb_modem_net`, so
Network lists each under Cellular once its roster row claims the interface.
The interface name and address remain in that row's Details disclosure; ordinary
Ethernet ports and isolated-dongle controls remain separate.

```bash
bun run dev                        # Default: 3 modems + WiFi (multi-modem-wifi)
bun run dev:single-modem           # 1 modem, no WiFi
bun run dev:streaming              # Active streaming simulation
bun run dev:modem-pin-locked       # 2 modems, modem 0 SIM PIN-locked (PIN 0000)
bun run dev:bt-mic-paired          # Bluetooth on, HFP mic already paired
MOCK_SCENARIO=streaming-active bun run dev  # Override inline
```

| Scenario | Modems | WiFi | Streaming |
|----------|--------|------|-----------|
| `multi-modem-wifi` | 3 | Yes | Idle — Bluetooth on with nothing paired yet |
| `single-modem` | 1 | No | Idle |
| `wifi-limited` | 0 | Yes | Idle, unidentified radio with an active hotspot |
| `streaming-active` | 2 | Yes | Active (with live telemetry) |
| `modem-pin-locked` | 2 | No | Idle — modem 0 SIM PIN-locked (fixture PIN `0000`); exercises the SIM unlock/PUK flow |
| `bt-mic-paired` | 1 | Yes | Idle — Bluetooth on with an HFP mic already paired, trusted and connected (battery 80%) |
| `caps-full` | 2 | Yes | Idle — full engine caps: H265 + hw accel, audio-capable source, live audio switch, SRT transport |
| `pocket3` | 2 | Yes | Idle — `caps-full` plus a DJI Osmo Pocket 3 whose H.264 format offers Landscape and Portrait |
| `feed-4x3` | 2 | Yes | Idle, `caps-full` with a USB camera that captures 4:3 only, for Match the feed |
| `engine-starting` | 1 | No | Idle — engine still booting, minimal safe floor + `engineStarting` flag |
| `engine-unavailable` | 1 | No | Idle — engine unreachable, cached/minimal snapshot + `engineUnavailable` flag |

The mock subsystem also simulates add-on state, kiosk state, SIM PIN/PUK lock states,
Bluetooth (adapter, discoverable roster, pair/trust, a timed scan window),
cerastream engine errors, and device-detection overrides. See `apps/backend/src/mocks/`
for the fixture factory and schema definitions.

### Environment Variables

In **production** the WebSocket RPC URL is derived purely from the page origin
(`window.location`): the single backend binary serves the static frontend and the
WebSocket on the same host and port, so no socket host/port/protocol is configured
and the `VITE_SOCKET_*` variables are ignored. The variables below apply to
**development only**, where Vite (`:6173`) and the backend (`:3002`) are separate
origins; all are optional.

These dev-only values live in the tracked **`.env.development`** file, which Vite
loads only in `mode === "development"` and the `bun run dev` scripts load via
`dotenv -e .env.development`. A production build never reads `.env.development`, so
none of these can reach the shipped bundle. The gitignored root `.env` is loaded in
**every** Vite mode, so it must stay absent — a CI guard fails the build if a stray
`.env` bakes a `ws://localhost` literal into `dist/public`. `NODE_ENV` is not read
from any env file (Vite sets the frontend mode; the backend `dev` scripts export it
inline). See `.env.example` for the full layout.

| Variable | Scope | Home | Dev Default | Description |
|----------|-------|------|-------------|-------------|
| `VITE_SOCKET_ENDPOINT` | dev only | `.env.development` | `ws://localhost` | WebSocket endpoint (scheme + host, no port) |
| `VITE_SOCKET_PORT` | dev only | `.env.development` | `3002` | Backend dev WebSocket port |
| `MOCK_SCENARIO` | dev only | `.env.development` | `multi-modem-wifi` | Hardware mock scenario |
| `LOG_LEVEL` | dev + prod | shell / systemd env | _(per-transport default)_ | Override Winston log level for all transports. Dev console default: `info`; prod console: `debug`; file: `debug`. Set to `debug` to enable per-RPC call trace lines. |

## Build & Deploy

Bundle budgets [EXISTS]: run `bun run build && bun run test:federation &&
bun scripts/ci/bundle-report.mjs` in that order. The release workflow also runs
`bun scripts/ci/bundle-report.mjs --federation-only` after building federation,
before signing or uploading. That mode requires a complete federation graph and
fails on a gzip breach without requiring a separate SPA build. Measurements,
allowances and displaced budgets are recorded in the
[November dependency baseline](docs/agents/dep-baseline-as-of-2026-11.md#federation-budgets-and-size-analysis).

### Debian Package

Packaging is not installation or publication. Check [local prerequisites](docs/BUILD_PIPELINE.md#prerequisites) and the separate [release jobs](docs/BUILD_PIPELINE.md#jobs) first. Select the target architecture; do not run these commands for mock development.

```bash
bun run test:release-package-contracts
BUILD_ARCH=arm64 ./scripts/build/build-debian-package.sh
BUILD_ARCH=amd64 ./scripts/build/build-debian-package.sh
```

Release assets are published through `publish-release.yml`; see
[`docs/BUILD_PIPELINE.md`](docs/BUILD_PIPELINE.md) for the stable APT handoff.

**Release preparation [PARTIAL].** Root `package.json` declares `2026.12.2`. This is not evidence of publication. Re-predict immediately before dispatch.
If the calculated version changes, update the manifest before dispatch.
The release page shows Debian filename patterns because each build adds its
UTC timestamp and short commit ID. The dependency list covers the device package.
The release workflow requires exact equality with its calculated version. Debian
builds append `-<UTC stamp>.<checkout SHA>`; `deb-version-stamp.test.sh` executes
that configuration host-side without qualifying a full package or device upgrade.

Debian payload modes [EXISTS; host-tested] are independent of the builder's
umask and copied artifact modes; packaging preserves the explicit executable,
root-only helper and sudoers permissions. See [payload modes](docs/BUILD_PIPELINE.md#payload-modes-exists-host-tested).

The package's frontend-link repair [EXISTS; host-tested, board proof owed] moves
stale non-link entries aside before upgrade restart and restores the exact public
symlink, retaining up to three previous timestamped backup directories plus the
entry just displaced, even with a backwards clock. Collision suffixes advance
past the highest existing suffix. Failed link creation attempts to restore the
original entry; any repair/restore error warns without failing configure. See
[retention and mount limits](docs/BUILD_PIPELINE.md#frontend-link-repair-exists-host-tested-board-proof-owed).
To check a device: `readlink /opt/ceralive/public` must print `/var/www/ceralive`.

The Debian package requires [a cerastream newer than 2026.12.0 and a matching IPC major](docs/APT_VERSION_CONTROL.md#upgrade-requirement).
The engine version is independent of the workspace client.

CeraUI uses the in-repo `@ceraui/cerastream` (IPC schema `0.36.0`)
in both the backend and shared RPC package. The bindings include the opt-in
`video_passthrough: "on"` (2026.12.3), keyed Live Apply receipts with a
dedicated capacity refusal, `lifecycle-authority` Stop
(2026.12.0, schema 0.30.0), the opt-in status snapshot on
subscribe (2026.11.4) and attempt-scoped Start and Cancel (2026.11.3) to
schema 0.23.0's optional
`encoder.default_codec` and `active_encode.route_reason` alongside capture status,
failover-rate policy, raw-input classifications, and source-mode session-switch fields.
Optional `audio_mix` capabilities and per-input audio levels now survive the RPC
boundary. The mock models audio mix admission, live controls and free composition
rectangles; the six preset choices stay unchanged. See the
[mock contract](docs/agents/mock-subsystem.md). The Audio card's mixer and the
layout designer drive them, and a live layout-only change reaches the mock engine.
The producer's exported
`ChangeConfigParams` and installed schema are regression-tested directly.
The bindings-skew gate checks the schema version and preservation of the three
new HDMI capture causes. The released 2026.9.1 build retains the early-import
SIGUSR1 window. The current source closes the ordered add-on poke's startup race
with a systemd readiness barrier; see [Boot readiness](docs/BOOT-READINESS.md).
This is not a claim of full board qualification.

### Supported Hardware

**ARM64**: Orange Pi 5/5+, Radxa Rock 5B
**AMD64**: Intel N100/N200 Mini PCs, standard x86 computers

See [BUILD_PIPELINE.md](docs/BUILD_PIPELINE.md) for full build documentation.
Start `release_notes` with the summary, not the version title GitHub already shows.

## Documentation

Update the authoritative guide for every behavior or structure change in the same PR. Review README.md and AGENTS.md and edit only affected claims, navigation or instructions. See [hard rules](AGENTS.md#hard-rules).

| Document | Description |
|----------|-------------|
| [Local development](#quick-start) | Start both apps here. For debugging see [DevTools](apps/frontend/docs/DEVTOOLS.md); [package preparation](#debian-package) is separate from device deployment or image building. |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | System overview and data flow diagrams |
| [BUILD_PIPELINE.md](docs/BUILD_PIPELINE.md) | Build system and CI/CD |
| [APT_VERSION_CONTROL.md](docs/APT_VERSION_CONTROL.md) | Debian package versioning |
| [BRANDING.md](docs/BRANDING.md) | Branding guidelines |
| [TOUCHSCREEN.md](docs/TOUCHSCREEN.md) | Touch/kiosk layout mode |
| [UPLINK_STEERING.md](docs/UPLINK_STEERING.md) | Shared-client flow steering, route/NAT ownership, and validation status |
| [UPLINK_SHAPING.md](docs/UPLINK_SHAPING.md) | SRT-priority qdisc hierarchy, adaptive client caps, ownership, and validation status |
| [TECHNICAL_DEBT.md](docs/TECHNICAL_DEBT.md) | Machine-checkable tech-debt register (source-experience overhaul) |
| [CONVENTIONS.md](docs/CONVENTIONS.md) | CeraUI-local conventions including tech-debt register contract |
| [apps/frontend/docs/DEVTOOLS.md](apps/frontend/docs/DEVTOOLS.md) | Development tools |

## Workspace Commands

These change dependencies or remove build outputs and installed modules. They are not setup steps.

```bash
bun add [package] --cwd apps/frontend  # Add dependency to frontend
bun add [package]                      # Add shared dependency (root)
bun run clean                          # Clean all build artifacts
```

## Tech Stack

- **Frontend**: Svelte 5, TailwindCSS v4, shadcn-svelte (bits-ui v2), Vite
- **Backend**: Bun, TypeScript, WebSocket RPC (oRPC)
- **Build**: Bun workspaces, mprocs

## Support the Project

If you find CeraUI useful, consider supporting CeraLive development:

- 💬 [Join the CeraLive Discord](https://discord.gg/Q2bvU49yx2)
- ☕ [Ko-fi](https://ko-fi.com/andrescera)
- 💳 [PayPal](https://www.paypal.com/donate/?business=7KKQS9KBSAMNE&no_recurring=0&item_name=CERALIVE+Development+Support&currency_code=USD)
### UVC package integration

Software updates classify `gstreamer1.0-libuvcsrc` as an application package.
The portable libuvc source supports H.264/H.265; it is separate from RK3588's
MPP/RGA acceleration. Existing engine source IDs and factory aliases stay intact.
