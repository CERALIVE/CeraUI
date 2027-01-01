# CeraUI Backend

The backend runs on the streaming device. It serves the web app over HTTP and handles device commands over WebSocket using oRPC.
It controls `cerastream` and supervises the separate `srtla_send` process.

[Stream health](docs/agents/raw-active-encode-bridge-session-vs-connection-lifetime.md)
allows one output frame interval before treating a repeated count as a stall.

[Run locally](#development) · [Find the code](#structure) · [Test safely](#tests) · [Diagnose a failed start](#start-failure-diagnostics) · [System Logs](docs/agents/device-logs.md)

## Development

### Prerequisites

- Use [Bun](https://bun.sh/docs/installation) 1.5.0, not just the package minimum of 1.3.0.
- Work in a disposable checkout on a trusted network, never on a device.
- Follow [shared setup and sender preparation](../../README.md#quick-start) before either launch. Even mocks check `srtla_send` before binding. Neither the private helper nor the frozen install supplies it.

From the checkout root:

```bash
bun install --frozen-lockfile
```

### Run in development

Run `bun run dev` from the checkout root for both apps via mprocs. For the server alone, work in `apps/backend` instead. This starts Bun in watch mode with `NODE_ENV=development`; it does not run the root dotenv wrapper. Use matching build IDs for paired Live writes.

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

`MOCK_SCENARIO` selects fixtures, not a sandbox. [Development seams](docs/agents/dev-mock-seams.md) require initialized mocks for providers and guard power operations separately.

### Bluetooth on the device

The following Bluetooth rules describe device behavior, not a requirement to install services locally. BlueALSA is a legacy path; current PipeWire images do not ship it.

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

Run the complete suite from a full Git checkout. The historical source-routing
guard needs the commit that introduced `sources.ts` and its parent, so a shallow
clone cannot run that assertion. Build Check's backend job and the release/package
contract job both fetch full history; Git failures remain test failures, never an
empty diff. Local stability runs do not establish PR readiness: every hosted check
on the current PR revision must succeed before the change is handed off.

Run only in an isolated full checkout with Linux prerequisites for the relevant fixtures. Review [namespace and timing limits](../../docs/BACKEND-CI-STABILITY.md) before the full backend suite from `apps/backend`.

```bash
bun run test
```

The suite runs files in parallel. Worker globals are isolated, but files share the filesystem.
Use a separate `mkdtemp` root per file and the existing path setters such as `setConfigFilePath`.

See [parallel test isolation](docs/TESTING.md#parallel-test-isolation), [modem fixtures](docs/TESTING.md#modem-fixtures) and [OS staging evidence](docs/TESTING.md#os-staging-evidence). Replaying device output checks the parser, not the hardware.

## Overview

`bun build --compile` produces one Bun/TypeScript binary, `ceralive`.

| Connection | Responsibility |
| --- | --- |
| Browser to backend | `@orpc/server` and Zod use schemas from `@ceraui/rpc` in `packages/rpc/`. |
| Backend to engine | `@ceraui/cerastream` sends JSON-RPC over a Unix socket to the Rust engine. It is the only engine; ceracoder retired on 2026-06-11. |
| Backend to sender | Streamloop supervises `srtla_send` through `@ceraui/srtla-send` (`packages/srtla-send`, `workspace:*`). |

Both the engine client and sender helper are private workspace packages.

### Remote access

Remote configuration [EXISTS]: config responses and results withhold only the
internal `pairing_secret`. SSH passwords, APN credentials, media stream IDs and
the live hotspot password are sent to the authenticated remote again, allowing
owner control and trusted delegates to read credentials.

Local payloads and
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

The backend pins `@ceralive/modem-control` at `1.4.0` EXACTLY. The SMS port, the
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
The 1.3.0 cutover introduced its read-only `resolveRuntimeCompositionCapability`
candidate retained in 1.4.0; a boundary test proves the package function is selected and remains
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
│   ├── remote-control/      # Device control channel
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

## Build

Check [packaging prerequisites](../../docs/BUILD_PIPELINE.md#prerequisites) first. From `apps/backend`, `build` replaces the checkout’s `dist/` and also builds the frontend. For the binary alone use `bun run build:backend` from the checkout root. Neither installs a device package.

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
plane.

And `postinst` re-enables the unit unconditionally with `systemctl enable`,
because `deb-systemd-helper enable` is a silent no-op once its own installation state
exists and therefore cannot repair a unit the old `prerm` disabled. Both are pinned by
`scripts/build/deb-maintainer-scripts.test.sh`, run from
`scripts/build/release-package-contracts.sh`.

`postinst configure` also repairs the persistent frontend link before that
restart ladder, moving non-link entries aside and warning rather than failing
if repair is impossible. Failed link creation attempts to restore the displaced
entry; a racing directory cannot silently receive a nested symlink.

ASCII-only
backup names qualify for retention: at most three previous real directories plus
the just-displaced entry, with highest-plus-one collision suffixes. Pruning stays
on one filesystem, but does not exclude same-filesystem bind mounts. The fake-root
package contract covers this path;
[backup retention and remaining board proof](../../docs/BUILD_PIPELINE.md#frontend-link-repair-exists-host-tested-board-proof-owed)
are separate from the backend unit tests.

## RPC Architecture

For Start and Stop follow the [session lifecycle](../../docs/START-LIFECYCLE.md) and [projection rules](docs/agents/lifecycle-projection-hard-rules.md). For updates read [D8 admission](../../docs/DEVICE-UPDATES.md#d8-stream-admission) and [recovery rules](docs/agents/update-orchestrator-hard-rules.md) before changing the RPCs.

Device state has no REST endpoints. The browser calls procedures over WebSocket and receives events on the same connection.

### Procedures

`src/rpc/router.ts` registers handlers from `src/rpc/procedures/<domain>.procedure.ts`.
The frontend and backend share validation rules in `packages/rpc/`.

- [Streaming procedures](docs/DEVICE-RPC.md#streaming-procedures) cover configuration, starting and stopping.
- [Network settings and dongle login](docs/DEVICE-RPC.md#network-settings-and-dongle-login) cover verification and bond changes.

### Cellular activation

Cellular status polling is observation-only. NetworkManager owns automatic GSM
activation and its retry budget; a refused APN no longer causes CeraUI to issue
another explicit activation every 30 seconds. Profile creation and operator
configuration remain unchanged, and status still reports the modem's live state.

### Software update admission

A dispatch acknowledgement is not an installation result. See [capability and idle checks](docs/UPDATE-DECISIONS.md#capabilities-and-idle-checks), [package selection](docs/UPDATE-DECISIONS.md#package-selection) and [startup recovery](docs/UPDATE-DECISIONS.md#retry-and-reconciliation).

### Broadcast Events

Clients receive a snapshot after authentication. See [event sources and intervals](docs/DEVICE-RPC.md#broadcast-events) and the [wire protocol](../../docs/RPC_COMMUNICATION.md).

<a id="usb-devices"></a>

**USB devices [EXISTS].** The Settings > USB devices dialog reads the local `usb_devices` status field
(`src/modules/devices/`). The backend requests a walk of `/sys/bus/usb/devices`
at startup, every 30 s, when the USB network scan commits a change,
when the udev child starts and on each USB device add or remove.
Requests during a walk share one follow-up. If two consecutive polls find
the same walk still running, the dialog reports unavailable. Its late
result is discarded and the follow-up runs once it finishes. The walk
does not wait for or look up a streaming link.
It reads `USB_DEVICE_ATTRIBUTE_ALLOWLIST` on devices and
`bInterfaceClass` on interfaces. It sends
changed snapshots to local clients. `projectRemoteStatus` removes the tree
for the gateway relay and the legacy remote socket. A signed-in browser gets
the latest published snapshot. Until then, the dialog shows that it is checking.
After a successful login reply, the backend sends stream state first.
If it cannot build the initial inventory, it sends only the cached
`usb_devices` and `usb_events` fields to that signed-in client, if available. This includes
an unavailable snapshot. It logs the error without a second login reply.
The mock backend uses a synthetic tree, not the host USB bus. To exercise
the reader with a synthetic sysfs fixture instead,
`CERAUI_USB_KEEP=<new path> bun test src/modules/devices/usb-tree.test.ts`
writes a synthetic USB tree, and `CERAUI_USB_SYSFS=<that path>` points the
mock-mode backend at it. Neither mock infers a board.

`usb_events` stays in memory and off both remote transports. The existing
udev child feeds a synchronous observer after modem handling. It records each connection
as events arrive, using the controller, kernel path, bus and device number
and USB vendor and product IDs. The live indicator turns off when the child
exits. Buffered events can still match scan results until stdout drains.
The reader samples `/sys/kernel/uevent_seqnum` before listing devices and
again after reading them. A delayed add can match a device seen during that
interval. If the monitor restarts, a short connection seen by a scan before
exit can still be counted twice. A device can also appear before the
kernel numbers its add. An add alone never records an unplug.
If the counter is unavailable, an open connection remains eligible for a match.
The sequence numbers stay local.
The first walk seeds existing devices silently.
Later walks repair missed changes. Only a connection known at the start of a
walk can be closed by it. A listed but unreadable path or a changed `devnum`
during the read is not evidence of departure. Board paths and reciprocal
links label groups, never decide whether a change happened.

History counts a hub by its USB 2 half. It keeps up to 512 open connections,
the 200 most recent departures and 100 older group totals. Departure order,
not plug time, determines which records remain available for matching. Beyond that
window very late events can no longer be matched. The same path, number and
model reused during a monitor outage can hide a replug. No second watcher,
timer or disk storage is involved.

`readUsbTree` matches the exact RAUC compatible value to a registered
profile. The ROCK 5B+ and Orange Pi 5 Plus have
[verified socket positions](../../packages/rpc/README.md#usb-devices-exists).
Reciprocal kernel
peers on opposite roots use the mapped socket even if only its unlisted
half is occupied. Explicit mappings take precedence. Without a mapping,
reciprocal peers use the USB 2 address.
Without a board mapping or reciprocal peers, same-numbered ports on
opposite roots stay separate. An explicit board path without `rootSide`
covers both matching sides unless peer evidence contradicts it.

Ambiguous pairs stay separate and the reader omits the ambiguous empty
socket. For recording and naming paths, see the
[board guide](../../packages/rpc/src/boards/README.md).

A missing root leaves the root speed unknown,
regardless of the speed negotiated by a device. The reader derives labels
from recognized controller addresses or host instance numbers in the
sysfs ancestry. Unknown or conflicting labels fall back to temporary bus
numbers. Raw paths stay private. The device path uses the canonical modem
format only for recognized hosts. Otherwise it is null.

Video class `0e` on any interface identifies a camera even under `usbfs`.
Each walk matches visible network names against the current router markers
before masking names. An isolated router dongle with no visible interface
or modem driver remains `other`. No scan or modem state changes here.

Only a complete binary `bos_descriptors` record can establish SuperSpeed
support. A missing or malformed record means unknown, regardless of USB
version. The reader never opens a separate serial or MAC attribute. It
keeps identifier-like text in the product name. `cleanUsbName` strips
controls and trims whitespace. Empty products and products over 80 code
units are omitted. The browser matches carriers from its current modem
roster. The USB reader does not collect them.

### Shared-client uplink steering

Only traffic from registered hotspot or shared-LAN clients enters [steering rules](docs/DEVICE-RPC.md#shared-client-uplink-steering).

### Streaming-first uplink shaping

[Shaping](docs/DEVICE-RPC.md#streaming-first-uplink-shaping) limits client traffic during a stream. Locally generated traffic stays uncapped.

## Conventions

### Runtime and device control

- **Runtime**: Bun only. No Node-specific APIs (`node:path`, `node:os`, `node:fs/promises` are fine).
- **Process spawning**: `Bun.spawn()` / `Bun.$` shell — not `node:child_process`.
- **File I/O**: `Bun.file().text()` / `Bun.write()` — not `fs.readFileSync`.
- **Error handling**: `invariant` from `helpers/invariant.ts` — not `process.exit`.
- **All device control**: oRPC over WebSocket — no new HTTP REST endpoints.

### Commands and network ownership

- `execFileP` and `run` use `bounded-spawn.ts`. A timeout or abort counts as failure even if TERM yields exit code zero. A zero observed before cancellation during output collection remains valid.
- Keep partial output and runner errors. The add-on validator uses the same collector and treats timeouts as validation failures that trigger auto-disable. These are host tests, not board qualification.
- A helper exiting does not prove its descendants stopped. Read [helper retirement](docs/PROCESS-OWNERSHIP.md#helper-retirement) before changing dispatch or cleanup.
- Unknown probe results cannot release an owned route. See [host uplink election](docs/PROCESS-OWNERSHIP.md#host-uplink-election).

### Preferences and authority

- Read and write preferences with `helpers/config-loader.ts`. Validate safety fields first, then salvage ordinary preferences from the same parsed bytes. Invalid authority blocks reads and saves until a valid reload. Never silently erase a bond opt-out or admit a modem or add-on.
- Use the bounded stored-state reader with strict JSON for setup opt-outs, idle state, auth-token membership, modem recovery, FCC opt-in, add-on descriptors and qdisc ownership. These files confer authority. They are not caches.
- An absent Bluetooth preference leaves services alone. An unreadable or ambiguous preference blocks boot reconciliation without enabling, disabling or stopping services.
- Reject duplicate state members in runtime dongle metadata rather than using the last `up` value. Neither this nor Bluetooth reconciliation changes stored formats or qualifies hardware.

## Start-failure diagnostics

Terminal start failures retain the engine's original diagnostic `message` beside
the typed class/code. It is logged and carried in notification params, so JSON-RPC
reasons such as an unavailable ALSA capture device are not reduced to `-32602`
alone and stay readable in the device log.

That detail lands in the **log**, not the operator's toast. CeraLive operators
have no console, so the failure toast renders the localized class + retry state
only and points at Settings → System Logs; the verbatim engine string (and any
shell command or systemd unit name) never appears in user-facing copy.

## License

GPL-3.0. See the [LICENSE](LICENSE) file for details.
