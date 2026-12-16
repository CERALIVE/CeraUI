# frontend

Svelte 5 PWA for CeraUI, the on-device control plane for CeraLive streaming hardware. Control uses WebSocket RPC (`@ceraui/rpc`); browser-owned log downloads use ticketed HTTP. No direct hardware access.

**Status**: [EXISTS] — active development, part of the `ceralive-workspace` Bun monorepo.

**System Logs Storage [EXISTS, unreleased].** The Storage region owns its RPC
reads, explicit retention Save, and confirmed raw-log/event cleanup. Unknown
usage and device ceilings remain unknown; cleanup reports observed results.
The other System Logs panels are separate work. See the
[view code map](docs/agents/system-logs-view.md#7-code-map-exists).

**Message-to-log navigation [EXISTS].** Log-pointing messages offer View logs,
opening Raw logs around the message's time in its boot. Export this view uses
the current Raw filters, including its fixed time window, after switching tabs.
See [System Logs](docs/agents/system-logs-view.md). User-facing EN/es-419 release
documentation is coordinated by the System Logs documentation lane.

**Hotspot draft binding [EXISTS].** The confirmation gate and live editor retain
typed values across same-device, same-incarnation updates. A different radio,
connection or dialog session reloads the current details and withdraws consent.
Config and mode outcomes settle only their echoed lifetime key. Tokenless rows
keep read-only display and Stop; prepare, save and AP-starting actions require
a proven token. See [the binding contract](../../docs/HOTSPOT-DRAFT-BINDING.md).

## Stack

- **Svelte 5** with runes (`$state`, `$derived`, `$effect`) — no `$:` reactive statements
- **Vite** dev server and bundler
- **TailwindCSS v4** with design tokens defined in `app.css`
- **shadcn-svelte** (bits-ui v2) for UI primitives — CLI-managed, not hand-edited
- **`@ceraui/rpc`** — shared oRPC schemas and validation constants (workspace package)
- **`@ceraui/i18n`** — Paraglide runtime over hand-editable JSON catalogs, 10 languages (workspace package)
- **vitest** for unit tests, **Playwright** for E2E

The SPA, federation and Vitest configs share the exact `tailwind-variants` alias
in `vite.variants.ts`. It routes the managed shadcn recipes through the v4 lite
factory with the same `tailwind-merge` used by `cn`; `tsconfig.app.json` resolves
the same module for svelte-check. The primitives stay CLI-managed. The recipe
class oracle runs with `bun run test:build-check-shape` from the workspace root.

## Registry Dependencies

The backend and RPC use the private workspace client in `packages/cerastream`.
Control and modem schemas still come from the registry.

```
"@ceraui/cerastream": "workspace:*"
"@ceralive/control-protocol": "2026.11.0"
"@ceralive/modem-control": "1.4.0"
```

No sibling checkout or vendored tarball is required for CeraUI to install or
build.

The sender binding is NOT a registry dependency — it lives in this repo as the
private workspace package `packages/srtla-send` (`@ceraui/srtla-send`):

```
ceralive/
├── srtla sender repo/        ← source of the srtla_send BINARY only (no npm package)
└── CeraUI/
    └── packages/srtla-send/  ← @ceraui/srtla-send, private, consumed as workspace:*
```

## Development

### Prerequisites

- **Bun** (workspace manager — do not use npm, yarn, or pnpm)

### Install

Run from the `CeraUI/` workspace root:

```sh
bun install
```

This installs all workspaces and resolves all registry deps (no sibling checkout required).

### Dev Server

```sh
bun run dev
```

Starts the frontend (Vite, port 6173) and ordinary local development backend
(port 3002) together via mprocs. Functional E2E pages use separate worker-scoped
31xx backends, re-seeded on each test's backend acquisition so process and disk
state cannot leak to the next test. The scenario remains worker-scoped.
The Linux local runner leases available 31xx ports across processes and requires
readiness from its own child; an unrelated listener is never a ready backend.
Each acquisition keeps its own state directory and mock-preview listener. Its
update orchestrator uses a private agent file and the explicit backend test CONTROL
lease before server boot; IPC readiness follows that real startup completion.
No production readiness flag or disruptive-action predicate is bypassed, and this
fake lease is not installed OS-update qualification. See
[`E2E backend isolation`](tests/e2e/PLAYBOOK.md#per-test-backend-state-exists)
for lifecycle and deliberate shared-browser sequence rules. Run from the workspace root.

Direct backend concurrency checks [EXISTS] request OS-assigned RPC ports while
retaining a fixture-owned backend, and verify independent state and listeners.
The shared E2E configuration seed is published by sibling-file rename with
exception cleanup. Its regression imports the real bootstrap into private test
state, leaving local configuration, auth and report files untouched.

To run the frontend alone:

```sh
bun run --filter frontend dev
```

### Build

```sh
bun run build
```

Or frontend only:

```sh
bun run --filter frontend build
```

Output goes to `dist/`.

Production notification coverage [EXISTS]: every SPA build executes the emitted
namespace functions for all backend notification keys in all ten locales. The
notification resolver also has real-facade unit coverage, without an injected
translation map. Cached packaging builds must pass the same artifact guard.
See [the guard contract](../../scripts/ci/NOTIFICATION-BUNDLE.md).

The download-hold visual/functional matrix in
`tests/e2e/visual/download-paused-notice.visual.spec.ts` exercises the actual
notification panel, Updates action and dismissal with the keyed backend frame in
all ten locales, light/dark themes and 390/1440 widths. It writes repo-local
evidence, not regression baselines. This proves rendering over the host mock
backend; real interruption, durable acknowledgement and replay are owned by the
backend runtime/ledger tests, and installed-board qualification remains separate.

### Other Commands

The separately hosted Encoder/Audio/Server bundles are built with
`bun run build:federation` from the repository root. Federation compiles the full
ten-locale catalog in isolated locale-module layout and minifies the final ES
modules; SPA namespace loading is unaffected. Run `bun run test:federation-abi`
for built-dialog and frozen-catalog parity, and after building both SPA and
federation run `bun scripts/ci/bundle-report.mjs` to check both size budgets.

| Command | Description |
|---------|-------------|
| `bun run --filter frontend check` | Type-check via `svelte-check` |
| `bun run --filter frontend test` | Run vitest unit tests |
| `bun run --filter frontend test:e2e` | Run Playwright E2E tests |
| `biome check .` (from workspace root) | Lint/format via Biome (single toolchain) |
| `bun run --filter frontend preview` | Preview production build locally |

### Unit-test projects [EXISTS]

Unhandled errors fail the run without filtering. Frontend tests enable Biome's
floating-promise error rule and missing-await warning rule. The bounded suite
audit, timer regression and mutation receipts are documented in
[`../../docs/FRONTEND-PHANTOM-GREEN-AUDIT.md`](../../docs/FRONTEND-PHANTOM-GREEN-AUDIT.md).

Vitest is pinned exactly to `5.1.0`, with jsdom `^31.0.0`. The test and shard
scripts retain `bun --bun vitest`: the executable's Node shebang otherwise
selects Node even when invoked through `bun run`.

`bun run --filter frontend test` runs both Vitest projects. The import-graph
classifier in `scripts/ci/vitest-classify.mjs` assigns source tests automatically:
`pure` uses Node with `isolate: false`; `components` uses isolated jsdom. Browser
globals and transitive Svelte imports select components, except tests explicitly
requiring the no-window Node fallback. No filename allowlist is maintained.

Both projects load `vitest.storage.setup.ts` for fresh in-memory Web Storage and
per-test clearing. Only jsdom loads `vitest.components.setup.ts` for catalog
registration, `matchMedia`, and the retained 50 ms bits-ui teardown wait. The
separate federation harness explicitly loads both files too. Classifier checks:
`bun test scripts/ci/vitest-classify.test.mjs` from the repository root.

The ordinary suite lets Bun load the already-compiled i18n ESM natively, keeping
the catalog registry and its locale runtime in one graph per isolated worker.
Svelte, the reactive locale facade, application modules and test-generated
registries still use Vite transforms. Catalog registration is idempotent within
each module graph; fresh workers still receive the complete catalog. No lazy-key
scanner, dependency optimizer or filesystem module cache is enabled. The
measurements and rejected alternatives are in
[`../../docs/FRONTEND-SETUP-COST.md`](../../docs/FRONTEND-SETUP-COST.md).

Worker concurrency is capped at the runtime's available CPU allocation, up to
16 workers on larger hosts. This respects CPU affinity and cgroup quotas rather
than assuming the development workstation's capacity on a hosted runner. CI
prints the selected CPU/worker budget. Test timeouts and component isolation are
unchanged; reducing contention must not be replaced by longer timeout allowances.

CI keeps the same two projects and their setup files inside the four-way
`test:ci-shard` lane (`VITEST_SHARD=1/4` through `4/4`); `test:ci-merge` merges
their blob reports. The ordinary `test` command still runs the whole suite and
hardware preflight without a shard environment variable.

### Mock Scenarios

Development mode mocks hardware. Set `MOCK_SCENARIO` to switch scenarios:

```sh
bun run dev                                   # default: multi-modem + WiFi
MOCK_SCENARIO=single-modem bun run dev        # 1 modem, no WiFi
MOCK_SCENARIO=streaming-active bun run dev    # active streaming simulation
MOCK_SCENARIO=modem-pin-locked bun run dev    # 2 modems, modem 0 SIM PIN-locked (PIN 0000)
```

## Structure

The shared encoder hint also supports the media-island `blocks[]` snapshot.
**Media details** opens a responsive, lazy-loaded read-only dialog with per-core
load/utilization, bound session PID/index pairs and explicit RGA limitations.
Dev-only `?health-mock=island` demonstrates the new states; `vendor`, `mainline`
and `unavailable` retain the legacy fixture paths. Real device snapshots always
win. Visual acceptance on Rock 5B+ and Orange Pi 5+ is still hardware-gated.

```
src/
├── main.ts / App.svelte          # entry: initSubscriptions(), auth gate, Layout
├── main/
│   ├── LiveView.svelte           # stream control, encoder/audio/server config, bitrate
│   ├── NetworkView.svelte        # bonded links, WiFi, modems, Ethernet, hotspot
│   ├── SettingsView.svelte       # grouped config entry points (all via dialogs)
│   ├── HudBar.svelte             # persistent HUD: bitrate, per-link signals, SoC telemetry
│   ├── HudRegion.svelte          # responsive HUD mount (desktop top / mobile bottom dock)
│   ├── DisconnectedBanner.svelte # reconnect/reboot/session-expiry banner
│   └── dialogs/                  # 14 focused config dialogs, all compose AppDialog
└── lib/
    ├── rpc/                      # RPCClient, TypedRPC, subscriptions.svelte.ts
    ├── stores/                   # hud, connection-ux, layout-mode (Svelte 5 runes)
    └── components/
        ├── dialogs/              # AppDialog.svelte — shared responsive dialog chrome
        ├── custom/               # custom components (not shadcn-managed)
        ├── streaming/            # ValidationAdapter.ts — FE constraint adapter
        └── ui/                   # shadcn-svelte primitives (bits-ui v2) — CLI-managed
```

## Key Conventions

- **Update startup refusal**: the RPC envelope preserves optional retryability;
  Updates shows translated initialising/retry-shortly copy for the distinct
  startup code. "Not started" needs positive pre-dispatch evidence (that
  envelope, a request never sent while disconnected, or a `{ success: false }`
  reply no start evidence preceded). A lost reply or an error the device raised
  while handling the request reads "Outcome not confirmed" until a changed
  phase or a fresh details read settles it, including the read made when a
  dropped session is restored on the same phase. Each action keeps its own band
  and stays busy until its whole chain of requests settles. The legacy Packages
  Update runs through the same machine; settings saves own their controls until
  they settle and a lost save reply is "not confirmed"; "No newer system image"
  needs a check the dialog saw complete on its current link (and leaves the
  screen when that link drops); a restored session re-reads the image's
  capabilities (a failed read is unknown, never legacy); a terminal install
  result releases the update takeover at once and is announced once per
  outcome; a failed add-on
  list read says so with a retry ([contract](docs/agents/an-update-action-outcome-is-decided-by-evidence.md)).
  No raw backend message or new OS-stage reason is rendered. A `streaming`
  refusal says the stream is running OR its state is unconfirmed, through the
  additive key `general.updateReasonStreamingUnconfirmed`; the frozen
  `general.updateReasonStreaming` keeps the rendered oracle's text.

- **Unresolved Live Stop**: each press of the unconfirmed-state Stop owns its
  claim; a reply settles only its own press, and a pending retry is confirmed
  only by current-link idle evidence: a push received after the press, or a pull
  DISPATCHED after it and after the newest stream-fact observation. Only
  `is_streaming`, `stream_lifecycle` and unclassified field names advance that
  atomic horizon; telemetry/Wi-Fi/modem/SSH-only pushes do not. Unrelated fields
  from a successful snapshot merge independently, unless a newer push carried
  that same field or a newer read already applied it. Reconnect answers
  are consumed independently, carrying dispatch and receipt (not computation or
  later ingestion time). Superseded pulls permit one fresh read, never a loop.
  Settled watchdogs cannot act on the next session; unknown never dispatches Stop
  ([START-LIFECYCLE](../../docs/START-LIFECYCLE.md)).

- **Exhausted Start recovery**: after the current watchdog's bounded evidence
  is exhausted (failed or twice stream-superseded reads), retain a generation-owned
  recovery-unknown entry in the existing unresolved-action store. The existing
  unconfirmed band offers one explicit operator Stop; Start optimism and held
  lifecycle are not fabricated into idle. Navigation, remount and reconnect do
  not clear it. Later admissible live/idle evidence after its mark, or that Stop
  owner's acknowledgement, settles only the matching attempt. The latest owner's
  acknowledged Stop also settles its captured, still-current starting attempt
  before exhaustion, revoking pending watchdog continuations without requiring a
  recovery record. Retain both Stop-owner and Start-generation fences; operation
  confirmation still requires post-press idle lifecycle evidence. Other fields are
  unrelated to **stream settlement**, not every decision: `updating` still gates
  power and `network_ingest` still gates Start configuration. Host tests prove
  scripted carrier behavior; browser scheduling, geometry and integrated
  backend/engine incidence of the lost-confirmation transcript remain UNKNOWN.

- **Stop settlement ordering**: acknowledgement by the latest owner revokes its
  captured Start whether or not admissible settlement already closed the Stop
  claim. Idle confirms the operation but does not end acknowledged Start before
  recovery; failed Stop and pre-record boolean false also do not revoke it.
  Post-record facts still clear UNKNOWN, with the band's Stop as the escape and
  zero automatic Stops. The 36-cell `LiveView.real-socket-stop.test.ts` permutation
  matrix owns this contract.

- **Start reply timeout**: a dispatched Start whose 75-second client deadline
  expires stays owned by the same generation and existing 90-second watchdog.
  Only proven non-dispatch or a negative Start result permits direct retry;
  silence cannot erase recovery. Fresh facts or the latest owner's acknowledged
  Stop settle it, and exhausted evidence exposes the existing UNKNOWN band and
  explicit Stop. The additional 36 timeout cells retain the acknowledged-Start
  matrix unchanged; host proof does not qualify browser or engine incidence.

- **Dongle login**: a submission makes one verify-before-save RPC. A failed
  password remains only in the mounted dialog, is never written to Web Storage,
  and disappears on close or device change. Portal unreachability and rejected
  authentication have separate translated bands. Router Configure remains
  reachable for portal access and diagnostics even without writable settings;
  individual settings keep their own capability gates.

- **Bond membership**: HUD and Network use the backend's `netif.enabled` eligibility
  verdict plus an address and no blocking error. The exact duplicate-IPv4 warning
  is allowed only with `enabled:true`, which already includes the backend's
  mappability check; unmappable and compound-error links remain excluded.
  Idle eligibility is distinct from a running sender's mapping and telemetry.
- **RPC only**: all backend calls go through `rpc.*` or `rpcClient.onMessage`. No direct hardware access.
- **Validation bounds**: import from `ValidationAdapter.ts` (which sources from `@ceraui/rpc/schemas`). No inline numeric literals in dialog components.
- **Stores**: Svelte 5 runes only. Files named `*.svelte.ts`.
- **Standalone startup**: `index.html` owns the preloader and offline retry until `src/main.ts` signals mount. A late mount clears both, even if the device is still unreachable.
- **Reconnect UX**: `connection-ux.svelte.ts` owns the shared 3-second grace for authenticated and pre-auth connection-loss surfaces. A post-connect socket-only loss stays on the reconnect banner while the browser is online; browser-offline recovery owns the full-page takeover. Do not add component-local disconnect timers.
- **UI primitives**: add via `bunx shadcn-svelte@latest add <component>`, not by hand.
- **Custom components**: go in `lib/components/custom/`, not `lib/components/ui/`.
- **i18n**: all user-visible strings via `m["<key>"]()` from `@ceraui/i18n/svelte` (Paraglide); resolve a dynamic dot-path key through `resolveMessageKey`.
- **Design tokens**: Ground Control identity (phosphor lime primary, warm graphite background) defined in `app.css`. Read `../../.impeccable.md` before touching visuals.
- **Touch/kiosk mode**: `?mode=touch` URL flag. See `../../docs/TOUCHSCREEN.md`.
- **E2E tests**: read `tests/e2e/PLAYBOOK.md` before writing any E2E test.
- **Additional shadcn-svelte components**: [shadcn-svelte-extras.com](https://www.shadcn-svelte-extras.com/) — additional components styled to match shadcn-svelte. See `AGENTS.md` for the convention. Custom components go in `lib/components/custom/`.

## Deployment

The frontend ships as part of the `ceraui` Debian package. The backend serves the compiled `dist/` as static files. Build the `.deb` from the workspace root:

```sh
BUILD_ARCH=arm64 ./scripts/build/build-debian-package.sh
BUILD_ARCH=amd64 ./scripts/build/build-debian-package.sh
```

See [`../../docs/BUILD_PIPELINE.md`](../../docs/BUILD_PIPELINE.md) for the full build and CI reference.

## Documentation

| Document | Description |
|----------|-------------|
| [`docs/SCREENSHOTS.md`](docs/SCREENSHOTS.md) | Visual gallery — desktop and mobile, dark and light themes |
| [`docs/DEVTOOLS.md`](docs/DEVTOOLS.md) | DevTools tab reference (dev builds only) |
| [`../../docs/TOUCHSCREEN.md`](../../docs/TOUCHSCREEN.md) | Touch/kiosk layout mode |
| [`../../docs/ARCHITECTURE.md`](../../docs/ARCHITECTURE.md) | System overview and data flow |
| [`tests/e2e/PLAYBOOK.md`](tests/e2e/PLAYBOOK.md) | E2E test playbook (required reading) |

## License

GPL-3.0. See [LICENSE](LICENSE).
