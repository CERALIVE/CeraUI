# Superseded instructions

2026-12-28. Historical sections only. These are superseded by the [current rules](../../AGENTS.md) and [active contracts](README.md). Paths in examples refer to the original directory. Do not follow old setup, test or publication instructions.

## COMMANDS
Root: `bun run --filter backend check`, `bun run lint`,
`bun run --filter backend test`, `bun run build:backend`.
Full PR gate: `bun run test`, `bun run test:e2e`, `bun run check:tech-debt`,
`bun run build` (parent rules/CI; reader sweep first).

## WHERE TO LOOK
| Code path or task | Contract |
|---|---|
| Before changes, read the owning contract | [Index](../../docs/agents/README.md) |
| Versions | [Contract](../../docs/agents/a-version-an-operator-reads-must-be-a-live-read.md) |
| Events | [Registry](../../docs/agents/device-events.md), [capture](../../docs/agents/capture-events.md) |
| Device logs | [Contract](../../docs/agents/device-logs.md) |
| Projection, modem roster and first-sight USB bond admission | [Contract](../../docs/agents/an-isolated-dongle-is-surfaced-without-entering-the-bond.md) |
| Cellular composition and wire projection | [the-cellular-subsystem-one-composition-root-one-wire.md](../../docs/agents/the-cellular-subsystem-one-composition-root-one-wire.md) |
| Modem presence and exact-identity admission | [a-device-is-announced-before-any-modem-service-can-descri.md](../../docs/agents/a-device-is-announced-before-any-modem-service-can-descri.md) |
| Modem mutation leases, journal and rollback | [the-modem-mutation-safety-contract.md](../../docs/agents/the-modem-mutation-safety-contract.md) |
| Modem configuration normalization and applied receipts | [Contract](../../docs/agents/a-modem-save-spends-a-reconnect-only-when-it-must.md) |
| Modem feature gates | [the-capability-feature-gate-framework.md](../../docs/agents/the-capability-feature-gate-framework.md) |
| Shared-client flow-sticky steering | [flow-sticky-shared-client-steering.md](../../docs/agents/flow-sticky-shared-client-steering.md) |
| Streaming-first shaping and read-only NAT diagnostics | [streaming-first-uplink-shaping.md](../../docs/agents/streaming-first-uplink-shaping.md) |
| Exact-name update roster and installation | [software-update-start-contract.md](../../docs/agents/software-update-start-contract.md) |
| Update discovery and actionable entries | [software-update-check-contract.md](../../docs/agents/software-update-check-contract.md) |
| Update orchestrator, D8, OS staging and slot mirroring | [the-update-orchestrator-and-d8-admission.md](../../docs/agents/the-update-orchestrator-and-d8-admission.md) |
| Streaming RPC, lifecycle, audio inputs | [Contract](../../docs/agents/streaming-rpc-procedures.md) |
| Apply-now candidates, negotiated capture clears and applied-only persistence | [Staged persistence](../../docs/agents/apply-now-config-change-transaction-staged-persistence.md) |
| Saved capture modes and automatic defaults | [Per-device modes](../../docs/agents/one-row-per-physical-camera-per-device-mode-selection.md) |
| Live capture and audio visibility | [Contract](../../docs/agents/a-live-capture-device-is-never-silently-dropped.md) |
| Audio | [Identity/names](../../docs/agents/audio-device-naming.md), [Auto](../../docs/agents/auto-audio-same-physical-device-only.md), [backend override](../../docs/agents/the-audio-backend-is-an-override-and-absent-is-not-a-defa.md) |
| Preview origin and auth | [preview-websocket-proxy-single-origin-task-20.md](../../docs/agents/preview-websocket-proxy-single-origin-task-20.md) |
| Engine IPC ownership | [Seam](../../docs/agents/streaming-engine-seam.md) |
| Hotplug and cleanup | [sigusr2-udev-hotplug-hook.md](../../docs/agents/sigusr2-udev-hotplug-hook.md) |
| Wi-Fi mutation locking, credentials | [every-wifi-mutation-shares-one-adapter-lock.md](../../docs/agents/every-wifi-mutation-shares-one-adapter-lock.md) |
| Wi-Fi identity, logical-owner reconciliation, bounded restore, lifetime tokens and captured frame correlation | [wifi-adapter-identity-is-the-permanent-mac.md](../../docs/agents/wifi-adapter-identity-is-the-permanent-mac.md); [additive protocol](../../../../docs/WIFI-INCARNATION-PROTOCOL.md) |
| Notifications and scoped retraction | [a-persistent-notification-must-be-retractable.md](../../docs/agents/a-persistent-notification-must-be-retractable.md) |
| Test fixtures and forbidden patterns | [anti-patterns.md](../../docs/agents/anti-patterns.md) |
| Start failures and camera-change retry | [start-failure-diagnostics.md](../../docs/agents/start-failure-diagnostics.md) |
| Update, recovery, D8 stream-admission, disruptive-action, OS-stage and add-on helper hard rules | [update-orchestrator-hard-rules.md](../../docs/agents/update-orchestrator-hard-rules.md) |
