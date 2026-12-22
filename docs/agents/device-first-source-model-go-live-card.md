<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## DEVICE-FIRST SOURCE MODEL + GO LIVE CARD [EXISTS]

The Live destination was rebuilt (experience-simplification plan, Tasks 1-20)
around ONE device-first source list and ONE adaptive Go-Live surface, replacing a
scattered pipeline picker + device list + onboarding checklist + server-readiness
card + stream-settings card.

### `config.source` + the unified `sources` broadcast

`apps/backend/src/modules/streaming/sources.ts` is the single builder. It folds
the coarse pipeline registry, the engine's `list-devices` result, and the
network-ingest gateway status into ONE ordered `StreamSource[]` list
(`getSourcesMessage()` = `{hardware, sources}`, broadcast as `sources` — rides the
existing bus, no new endpoint). Every row is one of four `origin` variants
(`capture`/`coarse`/`virtual`/`network`), each carrying its own `modes`
(per-device Tier-2 caps when known), `audioKind`, and availability —
`packages/rpc/src/schemas/sources.schema.ts` is the schema source of truth
(`StreamSource`, `sourcesMessageSchema`).

- **`config.source`** persists the operator's pick as a single id (an `input_id`
  for capture, a pipeline id for coarse/virtual, `rtmp`/`srt` for network).
  Legacy configs (no `source` field) are coerced once at load
  (`coerceLegacySource`, `apps/backend/src/helpers/config-schemas.ts`) from
  whatever combination of `selected_video_input`/`pipeline` they already have —
  idempotent, never throws, logs once.
- **`deriveEngineRouting(sourceId, sources)`** (`sources.ts`) resolves a source id
  to the wire pair the engine needs: `{pipeline, selected_video_input}`. A
  capture id routes to its bridged pipeline + its own `input_id`;
  coarse/virtual/network route to their pipeline id with `selected_video_input`
  explicitly `undefined` (clearing a stale capture selection — the engine's
  existing `config.selected_video_input ?? getActiveInput()` fallback fills it).
  `resolveSourceRouting()` wraps this with the `unknown_source` rejection and is
  the seam both `streaming.setConfig` and `streaming.start` call BEFORE any
  config mutation or engine dispatch — `cerastream-backend.ts` is untouched by
  this entire model (verified by a `git diff`-based regression test).
- **Shim policy**: the legacy `pipelines`/`devices` broadcasts and the coarse
  `capabilities.device_modes` field are kept running unmodified as a rollback
  safety net. `EncoderDialog.svelte`, `AudioDialog.svelte`, `LiveView.svelte`,
  and `StreamingStateManager.svelte.ts` have migrated off the legacy getters and
  now use `getSources()`-derived data. The legacy getter definitions and
  compatibility/comment references remain, but there are no direct consumer
  call sites in these four files. The producers stay in place for the rollback
  net; the real exit condition is ship one release with no rollback needed,
  THEN delete the producers. Tracked as
  `TD-legacy-source-broadcasts` in `docs/TECHNICAL_DEBT.md`; do not delete the
  producers until that entry's exit condition is met.

### StreamSetupChain / IdleCockpit / LiveCockpit

`apps/frontend/src/main/live/` now holds the Live destination's cockpit split.
**`GoLiveCard.svelte` no longer mounts anywhere** — a subsequent
live-experience-refinement pass merged its gates + config rows into
`StreamSetupChain.svelte`, which is the component actually rendered today (see
`docs/TECHNICAL_DEBT.md` → `TD-unmounted-source-shims` for the up-to-date shim
list, which already reflects this):

- **`StreamSetupChain.svelte`** — ONE "Stream setup" card of THREE
  always-visible rows in signal order (Encoder → Destination → Network) — no
  collapse state; every row is rendered at all times. Encoder + Destination form
  the titled Output group (`output-card`), Network the Connections group
  (`connections-card`), and Start sits in the `LiveBar` (`live-bar`, fixed to the
  viewport bottom above the mobile dock) beside a compact readiness status and
  fixes. “Show all” discloses every simultaneous issue without growing the
  closed bar; see [live-screen.md](live-screen.md). `LiveView` owns `assessStart()`
  and feeds the same verdict into the setup presentation and Start dispatch.
  It checks the effective source, network, destination, capabilities, applicable
  audio and the assembled payload against current-link evidence; unknown is
  not Ready and busy lifecycle has priority. Each row fuses a readiness-state dot with the migrated
  config-row summary/edit affordance (same testids/lock semantics as the retired
  `StreamSettingsCard`) in one pattern: dot, title, one summary line, one
  trailing action. The Destination row also carries the traffic-light chip (fed
  by the destination-validation store, below), and its dot stays hollow until
  that check passes; the Encoder row's summary ends with the bitrate ceiling,
  which is itself the tap-to-edit bitrate-ceiling chip. Audio is deliberately NOT a row (live-correctness-pass
  Todo #11 — see "LIVE-CORRECTNESS-PASS FIXES" below); the ENGINE gate is also not
  a row (owned by the `CapabilityTierBanner` + the Start button's disabled
  reason). The assessment folds the implicit sole-camera id into the Start payload
  WITHOUT writing config. The row only shows a "Change" affordance. A managed
  slot is not a usable destination until the saved address or relay can be
  assembled into the Start payload. The chain owns NO RPC and writes NO config itself; every
  action is a callback prop from `LiveView`.
- **`IdleCockpit.svelte`** — pre-stream wrapper, in the Live screen contract's
  order ([live-screen.md](live-screen.md)): `ProgramDesk` (`program-desk`: the
  Preview `<details>` disclosure, open by default from 768 px with the operator's
  choice kept in `localStorage` `ceraui.live.previewOpen`, then `layout-controls`
  while the engine advertises composition) → `SourceSection` (framed source options,
  the selected one holding its summary, then `audio-card`) → `StreamSetupChain` (readiness rows + the Live bar with Start,
  mounted exactly once) → a collapsed Roadmap `<details>` disclosure (the
  relocated `TD-pip`/`TD-mode-fallback`/`TD-embedded-audio` "coming soon" pills).
  From 1024 px the desk and, under it, the stream setup and roadmap fill the
  wider inline-start column, and the source card is the panel beside them (grid
  placement; the DOM order is unchanged). Pure prop pass-through — no `$state`,
  no RPC.
- **`LiveCockpit.svelte`** — streaming wrapper: the status banners → the
  measured Stream glance below 1024 px →
  `ProgramDesk` (preview → `LiveSummaryStrip` → `LiveSourceSwitch` →
  `layout-controls`) → Audio when supported → `telemetry-card` (telemetry
  strip + `IngestStats`, folded under Details below 1024 px) → the fixed Live
  bar with Stop and one bitrate-limit adjuster (in a sheet below 640 px, inline
  otherwise), or Done in the post-stream summary window. Details opens in that
  window without remounting `IngestStats`. See [the Live layout contract](live-screen.md).
- **`LiveView.svelte`** switches between the two on the OPTIMISTIC streaming edge
  (`isStreaming || streamingOptimismState === 'starting'`) — never on the raw
  `is_streaming` flag alone, so Start never flickers back to idle mid-launch.
- **`SourceSection.svelte`** (`lib/components/custom/`) renders the single
  `getSources()` list as one `<ul>` (every origin as a row; broadcast order — the
  Todo #10 reorder UI is removed, see below) filtered to `visibleSources` (an
  operator-disabled network row hides UNLESS it is the currently-selected
  source). It owns the `config.source` write itself
  (`rpc.streaming.setConfig({source})`) and is the sole audio-configuration
  surface (Todo #11) — it is no longer a purely presentational component.

### Deprecation shims kept-but-unmounted (registered, not deleted)

`StreamSettingsCard.svelte`, `OnboardingChecklist.svelte`, `ServerReadiness.svelte`
(all `main/live/`), `GoLiveCard.svelte` (`main/live/`), and
`NetworkIngestSection.svelte` (`lib/components/custom/`) are no longer mounted
anywhere — `StreamSetupChain`/`IdleCockpit`/`SourceSection` absorbed every
responsibility they used to own in `LiveView`. The files are kept (not deleted) as
a one-release rollback safety net; only `StreamSettingsCard`'s `ConfigRow` type is
still imported (now by `StreamSetupChain`/`IdleCockpit`). Tracked as
`TD-unmounted-source-shims` in `docs/TECHNICAL_DEBT.md` — do not delete these
files until that entry's exit condition is met, and do not re-mount them either.

### Engine-truth-clears-on-stop contract

`getStatus()?.active_encode` obeys the same never-stale-past-stop rule as the
link telemetry below. It is stronger than a cosmetic staleness issue:
`deriveActiveSummary` reads `live = Boolean(activeEncode)` and then prefers
`activeEncode.active_input` over the fresh `config.source`, so a retained object
claims the device is LIVE on a device that has stopped — observed on a board as
a stopped session still labelled `"● Live RØDE HDMI to USB-C … H.265"` after the
operator had already picked a different source. Guaranteed on both ends:
`cerastream-backend.ts` drops `active_encode` from telemetry when the engine
reports it is not streaming AND on `stop()` (a crashed engine sends no final idle
frame), and every status nudge now carries the field explicitly rather than only
when it exists; `subscriptions.svelte.ts` additionally clears it on the
`wasStreaming && !isStreamingState` edge, because the status merge preserves an
omitted field — the same raise-but-never-retract latch that bit
`policy_route_missing`.

### Telemetry-clears-on-stop contract

`getLinkTelemetry()` is guaranteed `null` (never a stale object) on the
streaming→stopped transition edge — belt-and-braces on both ends: the backend's
5 s heartbeat emits exactly one `{linkTelemetry: null}` frame after
`stopLinkTelemetry()` clears the source state (dedupe cache is deliberately NOT
reset in the stop path, so the null frame broadcasts once, not forever), and the
frontend additionally clears `linkTelemetryState` on the `wasStreaming &&
!isStreamingState` edge as a second guarantee even if a stop frame omits the
field. The tri-state distinction is load-bearing: `undefined` = pre-first-status
(skeleton), `null` = delivered-empty/stopped (dashes), object = live values. HUD
bitrate (`bitrateKbps: isStreaming ? config?.max_br ?? null : null`) and
per-interface throughput (`buildLinks(..., isStreaming)`) follow the same
never-stale-past-stop rule.

### HUD 4-fact scope

The persistent HUD strip (`HudBar.svelte`) surfaces exactly FOUR facts at a
glance: the lifecycle/state badge (live/idle/unknown/offline), the health verdict dot,
the bitrate, and ONE temperature chip. Voltage/current, per-link RTT/NAK/weight,
and the bond constellation live ONLY in the expanded Sheet — adding a fifth
compact-strip fact is a deliberate UX regression, not a tweak.

The existing bonded-link badges may show `+N` when there is room for only a
prefix or none of the badges. This counts badges hidden by layout, not links
down, and the expanded Status sheet still lists all HUD links. When active
buffering is compacted on phones, that sheet keeps its label and queued amount
readable without a tooltip.

The full strip is a native clickable label for its details button. The button's
accessible name references the visible lifecycle and distinct health verdict;
an idle lifecycle plus idle health is named Idle once. Link/bitrate/sensor
readings and the reason remain separately accessible outside that button.
The localized Expand details description, keyboard activation and full-row
activation are retained without folding every telemetry update into the name.

### BondedLinks-owns-telemetry rule

`apps/frontend/src/main/network/BondedLinksSection.svelte` is the documented SOLE
owner of live per-link telemetry (RTT/NAK/weight) on the Network destination. The
per-interface WiFi/Cellular/Ethernet section rows do NOT render their own
signal-%/speed-Badge telemetry clusters — that would duplicate numbers already
shown once, correctly, in `BondedLinksSection`. Do not re-add per-link numbers to
the per-interface sections.

