<a id="frontend"></a>

# CeraUI Frontend

The CeraUI frontend is a Svelte 5 web app for controlling a streaming device. It never accesses hardware directly.
It sends commands to the [backend](../backend/README.md) over WebSocket RPC (`@ceraui/rpc`) and downloads logs over HTTP with a ticket.

**[EXISTS]** Part of the `ceralive-workspace` Bun monorepo, in active development.

Use [Live, Network and Settings](../../README.md#features) to control streams, connections and device settings.


[Run locally](#development) · [Find the code](#structure) · [Debug with DevTools](docs/DEVTOOLS.md) · [Test the UI](#unit-test-projects-exists)

## Development

### Prerequisites

Use Bun 1.5.0 for this workspace, not npm, yarn or pnpm. Follow [shared setup](../../README.md#quick-start) in a disposable checkout on a trusted network, never on a device. Paired development requires the external sender. Vite alone defaults to localhost; leave `VITE_DEVICE_HOST` unset for mocks.

### Install

Run from the `CeraUI/` workspace root:

```sh
bun install --frozen-lockfile
```

This installs all workspaces and resolves all registry deps (no sibling checkout required).

### Dev Server

From the checkout root, run:

```sh
bun run dev
```

This starts Vite on port 6173 and the local backend on port 3002 via mprocs.
Functional E2E pages use [worker-specific backends on 31xx ports](docs/TESTING.md#e2e-isolation).

For Vite alone use `bun run dev` in `apps/frontend`, or run this from the checkout root:

```sh
bun run --filter frontend dev
```

### Mock Scenarios

Run one of these from the checkout root. The backend selects the mock fixture, not Vite:

```sh
bun run dev                                   # default: multi-modem + WiFi
MOCK_SCENARIO=single-modem bun run dev        # 1 modem, no WiFi
MOCK_SCENARIO=streaming-active bun run dev    # active streaming simulation
MOCK_SCENARIO=modem-pin-locked bun run dev    # 2 modems, modem 0 SIM PIN-locked (PIN 0000)
```

### Build

Run the following commands from the checkout root. The full build replaces `dist/`.

```sh
bun run build
```

Or frontend only:

```sh
bun run --filter frontend build
```

Vite writes the SPA to `dist/public/`.

Each production build checks notification translations in all ten locales. See [notification coverage and its limits](docs/TESTING.md#notification-coverage).

### Other Commands

Use a separate disposable checkout without personal backend data. The host visual helper overwrites `apps/backend/setup.json`, `config.json`, `auth_tokens.json` and `.e2e-auth-token` in that directory without restoring them, even when snapshot updates are off.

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
| `bun run lint` (from workspace root) | Biome and workspace type checks |
| `bun run --filter frontend preview` | Preview production build locally |

### Unit-test projects [EXISTS]

`bun run --filter frontend test` runs both projects. Unhandled errors fail the run.

- `pure` uses Vitest’s `node` environment without isolation.
- `components` runs in isolated jsdom for browser and Svelte code.

See [test classification and setup](docs/TESTING.md#unit-test-projects-exists) or [CI sharding](docs/TESTING.md#workers-and-ci-shards).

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

## Operator surfaces

**Live Encoder Settings [EXISTS, unreleased].** On a supported live re-encode,
the operator can change the program size or frame rate without picking another
camera. Output settings the camera cannot capture require Apply now and do not
replace the next Start preset. See [the live output contract](docs/agents/conventions.md#live-program-output).

<a id="usb-devices"></a>

**USB devices [EXISTS].** Settings > USB devices shows a controller label
beside the basic port name. A bus number is temporary. Its heading warns
that the label may change after reboot. Details uses the device's own USB
port path, even when the heading uses a companion path. It shows the USB vendor and product
IDs only as a complete pair, never an ID from the streaming bond. Without
a board map, the dialog counts devices and hubs but not ports, and warns
that built-in parts may appear. Only named sockets can appear empty.
Matching numbers alone do not join ports. A board map can cover both
sides unless kernel peers show different pairs. If the map leaves the
pair ambiguous, keep the pairs separate, use generic labels even behind
hubs and omit the ambiguous empty socket.
Unlisted devices behind a built-in hub keep their own groups and children.
Two hubs share one row only when the profile or reciprocal kernel peers
identify one socket on opposite USB 2 and USB 3 roots. Both branches
retain their own speeds. When both branches use the same port path,
the row and its Details button identify the USB 2 or USB 3 side.
A speed describes the device's connection, not
the port's capacity. Only a capture device with proven USB 3 support
and a known slower link (480, 12 or 1.5 Mb/s) gets a warning.

For a detected modem, match its nonblank `path` exactly to `stable_key`
in `getModems(true)`. Require one modem node and one current row with a
nonblank interface name before checking `no_sim` and `modemCarrier`.
Use the current network, then the SIM network. Never infer a device kind
or substitute the row name, model, link ID or interface. This works
without a stream. After reconnect, a status-only update cannot confirm
an old path. Wait for that modem's descriptor on the new connection.
Other views keep the existing `getModems()` behavior.

Signed-in local users and their screenshots can see full product and
carrier names, including serial-like text or MAC addresses in them.
Render names as isolated text. The USB tree stays off both remote transports.

Recent changes shows local `usb_events` independently of the current tree.
It lists the last time and count for each port, device kind and change
since CeraUI started. The newest group comes first. Plug and unplug rows
show measured USB rates, most recent measurement first. Earlier distinct
rates belong to the group, not necessarily to the same physical device.
A visit too brief to measure contributes no speed. History counts a USB 3
hub only on its USB 2 side, independently of inventory grouping. A warning explains
when brief dropouts cannot be recorded. Copy history copies the visible
history, not the device inventory. Older backends omit the panel.

**System Logs Storage [EXISTS, unreleased].** The Storage region owns its RPC
reads, explicit retention Save, and confirmed raw-log/event cleanup. Unknown
usage and device ceilings remain unknown; cleanup reports observed results.
See the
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
│   └── dialogs/                  # focused config dialogs, all compose AppDialog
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

### Updates and streaming

- **Not started** requires proof that dispatch never happened: a startup refusal, an unsent request while disconnected, or `{ success: false }` without prior start evidence. Preserve optional retryability and translate the startup code as initialising or retry shortly.
- **Outcome not confirmed** covers lost replies and device errors during handling. Wait for a changed phase or a fresh details read, including after reconnecting on the same phase.
- Keep each action busy until its requests settle. Give each its own message, including legacy Packages Update. Lock settings controls during a save and treat a lost save reply as unconfirmed.
- Show **No newer system image** only after a check completes on the current connection. Clear it on disconnect. Read capabilities again after reconnecting. A failed read means unknown, not legacy.
- Release the update screen at a terminal install result and announce each outcome once. Offer retry when the add-on list fails. See the [update evidence contract](docs/agents/an-update-action-outcome-is-decided-by-evidence.md).
- Never display raw backend messages or new OS-stage reasons. Use `general.updateReasonStreamingUnconfirmed` for a `streaming` refusal: the stream is running or its state is unknown. Keep `general.updateReasonStreaming` unchanged for the rendered oracle.

### Unconfirmed Start or Stop

Use evidence from the current link, press and generation. The 75-second timeout preserves the 90-second watchdog.
If recovery fails, offer Stop. Never stop automatically.

The latest Stop acknowledgement revokes only the Start it captured. Confirm Stop only after observing idle after the press.
See [observation order and host-only checks](../../docs/START-LIFECYCLE.md#operator-escape-from-an-unconfirmed-state-exists-host-tested-board-drill-owed) and [binding evidence rules](docs/agents/update-and-stream-evidence-hard-rules.md).

### Network and credentials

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

### Components and state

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
- **Additional shadcn-svelte components**: [shadcn-svelte-extras.com](https://www.shadcn-svelte-extras.com/) — additional components styled to match shadcn-svelte. See [component conventions](docs/agents/conventions.md#conventions). Custom components go in `lib/components/custom/`.

## Deployment

The frontend ships in the `ceralive-device` Debian package. The backend serves the compiled SPA from the package. Review [build prerequisites](../../docs/BUILD_PIPELINE.md#prerequisites) before preparing a `.deb` at the checkout root. Choose one architecture. This does not install or publish it:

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
