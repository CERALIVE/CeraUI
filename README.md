# CeraUI

[![CI](https://github.com/CERALIVE/CeraUI/actions/workflows/build-check.yml/badge.svg)](https://github.com/CERALIVE/CeraUI/actions/workflows/build-check.yml)
[![Release](https://github.com/CERALIVE/CeraUI/actions/workflows/publish-release.yml/badge.svg)](https://github.com/CERALIVE/CeraUI/actions/workflows/publish-release.yml)

CeraUI runs on the streaming device. Use it in a browser to choose a camera, combine network links and monitor a live stream.

The Svelte frontend sends commands to the Bun backend. The backend controls the device and talks to `cerastream`, the engine that processes video and audio.

[Explore the controls](#features) · [Run locally](#quick-start) · [Find the code](#project-structure) · [Get help](https://discord.gg/Q2bvU49yx2) · [Support CeraLive](#support-the-project)

## Quick Start

Use a disposable checkout on a trusted development network, never a device. Work from the checkout root.

- **Tools:** Git, Node 26 and Bun **1.5.0** (also pinned in `.bun-version`, `packageManager`, `mise.toml` and CI). Installation sets Git hooks.
- **Environment:** use the tracked `.env.development` without a root `.env`. Leave `VITE_DEVICE_HOST` unset. Vite defaults to localhost, but the device proxy override binds to `0.0.0.0`. Do not assume the backend is local-only.
- **Sender:** both paired and backend-only mocks require a readable, executable `/usr/bin/srtla_send` for this host. The workspace helper is not the binary.

The backend prints its mock banner before checking sender access and binding. `apps/backend/setup.json` sets `srtla_path` to `/usr/bin`. Changing `PATH` or using the shell fixture does not satisfy this check.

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

Start in the [frontend](apps/frontend/README.md) for screens or the [backend](apps/backend/README.md) for device operations.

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

| Screen | Before and during a stream |
| --- | --- |
| [Live](docs/DEVICE-CONTROLS.md#live) | Choose video and audio, check the destination, then start or stop. Adjust bitrate while live. |
| [Network](docs/DEVICE-CONTROLS.md#network) | Check link and [modem radio health](docs/RADIO-HEALTH.md), configure Wi-Fi and modems, or share a connection. |
| [Settings](docs/DEVICE-CONTROLS.md#settings) | Manage access, updates, logs and network inputs. |

### Live program output [PARTIAL]

When the engine negotiates `live-program-output` and re-encodes the camera on air, **Apply now** can change the resolution or frame rate viewers receive without switching cameras. For example, a 1080p60 camera can feed a supported 720p30 output even if it cannot capture 720p30. That change lasts only for this stream. A new Start uses the compatible saved preset. Passthrough refuses the change. See [temporary program output](docs/agents/apply-now-config-change-frontend-half.md#temporary-program-output-partial).

### Stream recovery

A camera returning to the source list does not mean it is on air. See [source recovery and audio selection](docs/DEVICE-CONTROLS.md#stream-recovery).

### Updates and recovery

An accepted request does not prove the new backend is running. Check [update eligibility and recovery](docs/DEVICE-CONTROLS.md#updates-and-recovery).

### Access and diagnostics

Use [events, logs and support bundles](docs/DEVICE-CONTROLS.md#access-and-diagnostics) to investigate a device issue.

### Network and navigation

See [modem settings and Wi-Fi identity](docs/DEVICE-CONTROLS.md#network-and-navigation) for how the device confirms changes. [APN Help](docs/DEVICE-CONTROLS.md#mobile-data-settings) can show a published example offline. It never fills in the form.

### Other Highlights

The interface supports ten languages, right-to-left layouts and a touch mode. Explore [hotspots, hardware preview and link sharing](docs/DEVICE-CONTROLS.md#more-device-controls).

## Support the Project

If CeraUI helps you manage a live stream, you can support independent development and testing with real cameras and modems.

**[Buy me a coffee on Ko-fi](https://ko-fi.com/andrescera)** · [Donate with PayPal](https://www.paypal.com/donate/?business=7KKQS9KBSAMNE&no_recurring=0&item_name=CERALIVE+Development+Support&currency_code=USD)

Sharing your setup or reporting a problem [on Discord](https://discord.gg/Q2bvU49yx2) helps too.

## Development

Use a separate disposable checkout without personal backend data. The host visual helper overwrites `apps/backend/setup.json`, `config.json`, `auth_tokens.json` and `.e2e-auth-token` in that directory without restoring them, even when snapshot updates are off.

Run commands from the checkout root. Choose the check that covers your change.

| Task | Command |
| --- | --- |
| Lint and type checks | `bun run lint` |
| Frontend Vitest and hardware preflight | `bun run --filter frontend test` |
| Backend in an isolated full checkout | [Check prerequisites](apps/backend/README.md#tests), then `bun run --filter backend test` |
| All workspaces | `bun run test` |
| Debt register | `bun run check:tech-debt` |
| Functional browser tests | `bun run test:e2e` |

Read [Visual CI](docs/VISUAL-CI.md) before comparing or recording screenshots.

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
none of these can reach the shipped bundle.

The gitignored root `.env` is loaded in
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
UTC timestamp and short commit ID.

The dependency list covers the device package.
The release workflow requires exact equality with its calculated version. Debian
builds append `-<UTC stamp>.<checkout SHA>`; `deb-version-stamp.test.sh` executes
that configuration host-side without qualifying a full package or device upgrade.

Debian payload modes [EXISTS; host-tested] are independent of the builder's
umask and copied artifact modes; packaging preserves the explicit executable,
root-only helper and sudoers permissions. See [payload modes](docs/BUILD_PIPELINE.md#payload-modes-exists-host-tested).

The package's frontend-link repair [EXISTS; host-tested, board proof owed] moves
stale non-link entries aside before upgrade restart and restores the exact public
symlink, retaining up to three previous timestamped backup directories plus the
entry just displaced, even with a backwards clock.

Collision suffixes advance
past the highest existing suffix. Failed link creation attempts to restore the
original entry; any repair/restore error warns without failing configure. See
[retention and mount limits](docs/BUILD_PIPELINE.md#frontend-link-repair-exists-host-tested-board-proof-owed).
To check a device: `readlink /opt/ceralive/public` must print `/var/www/ceralive`.

The Debian package requires [a cerastream newer than 2026.12.0 and a matching IPC major](docs/APT_VERSION_CONTROL.md#upgrade-requirement).
The engine version is independent of the workspace client.

### Engine compatibility

The backend and shared RPC package use the private `@ceraui/cerastream` client (IPC schema `0.36.0`). The client version does not tell you which engine is installed.

| Contract | What changed |
| --- | --- |
| Schema `0.23.0` | Optional `encoder.default_codec` and `active_encode.route_reason`. |
| `2026.11.3` | Attempt-scoped Start and Cancel. |
| `2026.11.4` | Optional status snapshot on subscription. |
| `2026.12.0` (schema `0.30.0`) | Stop with `lifecycle-authority`. |
| `2026.12.3` | Opt-in `video_passthrough: "on"`. |

The bindings also cover capture status, failover-rate policy, raw input classifications and source-mode switching fields. Live Apply returns keyed receipts and a distinct capacity refusal. Tests check the producer’s `ChangeConfigParams`, the installed schema and all three new HDMI capture causes.

Optional `audio_mix` capabilities and per-input levels cross the RPC boundary. The [mock engine](docs/agents/mock-subsystem.md) models mixer admission, live controls and free layout rectangles. The Audio card and layout designer use these controls. Live layout edits reach the mock without changing the six presets.

**Boot readiness:** the released `2026.9.1` build retains an early SIGUSR1 window. Current source uses a [systemd readiness barrier](docs/BOOT-READINESS.md) for ordered add-on notifications. This does not qualify a board.

### UVC package integration

Software updates classify `gstreamer1.0-libuvcsrc` as an application package.
The portable libuvc source supports H.264/H.265; it is separate from RK3588's
MPP/RGA acceleration. Existing engine source IDs and factory aliases stay intact.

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
