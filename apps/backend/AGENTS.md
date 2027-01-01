# CeraUI Backend — Agent Routing

Parent: [workspace rules](https://github.com/CERALIVE/ceralive/blob/master/AGENTS.md); [CeraUI rules](../../AGENTS.md).

## ROLE
Bun/TypeScript device control plane: HTTP, WebSocket, oRPC and engine/sender bindings.
Capture identity is engine-owned and preserved on the wire.

## STRUCTURE
- `src/` — entrypoint, domain modules, RPC, helpers, mocks and tests.
- `scripts/` — backend guards and bench harnesses.
- `docs/` — preserved backend subsystem contracts.

## COMMANDS

Use a disposable checkout for E2E. Follow [shared mock setup](../../README.md#quick-start) first. From `apps/backend`, `bun run dev` starts only the server. See [test isolation](README.md#tests) before running tests. From the checkout root use `bun run --filter backend check`, `bun run lint`, `bun run --filter backend test` or `bun run build:backend`. The reader sweep must precede the full PR gate: `bun run test`, `bun run test:e2e`, `bun run check:tech-debt`, `bun run build`.

## WHERE TO LOOK

For other modem, WiFi and network policies read the relevant index row and its full contract.

| Task | Contract |
|---|---|
| Settings > USB devices: local reader, interface classification and BOS evidence | [USB contract](README.md#usb-devices) |
| Before changes, read the owning contract | [Index](docs/agents/README.md) |
| Versions | [Contract](docs/agents/a-version-an-operator-reads-must-be-a-live-read.md) |
| Events | [Registry](docs/agents/device-events.md), [capture](docs/agents/capture-events.md) |
| Stream health and frame timing | [Raw encode bridge](docs/agents/raw-active-encode-bridge-session-vs-connection-lifetime.md) |
| Device logs | [Contract](docs/agents/device-logs.md) |
| SIM profile creation, APN Help and Save | [Profile selection and lock order](docs/agents/a-modem-save-spends-a-reconnect-only-when-it-must.md), [copy notice across bus restarts](../../docs/DBUS-OBSERVATION-CONTRACT.md#copied-apn-notice) |

- Local fixtures: [development seams](docs/agents/dev-mock-seams.md). Never use a scenario as permission for a device action. Gate mock providers on `shouldUseMocks()` and real power suppression on `isDevelopment()`.
- Streaming: [Start, Stop and restart](../../docs/START-LIFECYCLE.md), [IPC](docs/agents/streaming-engine-seam.md), [failure diagnostics](docs/agents/start-failure-diagnostics.md), [Apply recovery](docs/agents/apply-now-config-change-transaction-staged-persistence.md).
- Audio: [identity](docs/agents/audio-device-naming.md), [Auto](docs/agents/auto-audio-same-physical-device-only.md), [backend override](docs/agents/the-audio-backend-is-an-override-and-absent-is-not-a-defa.md).
- Updates: [device eligibility](../../docs/DEVICE-UPDATES.md#d8-stream-admission), [orchestrator and D8](docs/agents/the-update-orchestrator-and-d8-admission.md), [discovery](docs/agents/software-update-check-contract.md), [installation](docs/agents/software-update-start-contract.md).
- Device changes: [modem leases](docs/agents/the-modem-mutation-safety-contract.md), [WiFi identity](docs/agents/wifi-adapter-identity-is-the-permanent-mac.md), [additive protocol](../../docs/WIFI-INCARNATION-PROTOCOL.md), [test restrictions](docs/agents/anti-patterns.md).

Use the relevant reference alongside the contracts above: [device RPC](docs/DEVICE-RPC.md), [update recovery](docs/UPDATE-DECISIONS.md) or [helper and route ownership](docs/PROCESS-OWNERSHIP.md).

## HARD RULES
- Update, recovery, D8, disruptive-action, OS-stage, journal and add-on helper rules are binding: read [the contract](docs/agents/update-orchestrator-hard-rules.md) before touching those paths.
- Wire projection preserves producer identity and schema. Follow the binding [lifecycle seeding and runtime-evidence rules](docs/agents/lifecycle-projection-hard-rules.md).
- Streaming-first uplink shaping caps only shared clients; local stream egress stays uncapped. Foreign roots fail closed.
- The two NAT layers are watched, never arbitrated: diagnostics are read-only, tri-state, and never gate streaming or mutate either layer.
- Modem roster: exact triplets; RNDIS e0/01/03 admits; e0/01/01, e0/01/04 veto; ID_MM_DEVICE_IGNORE=1 excludes; weak retires, strong stays undriveable.
- Update roster uses exact package names, never prefixes; unknown names default to platform. Install only actionable entries.
- Every modem mutation uses the identity-resolved lifecycle lease; connectivity mutations arm the durable journal before writing; retain rollback.
- Capability feature gates are default-absent; absent/false is inert. Mutations use the shared gate helper and modem safety contract.
- Live capture and audio devices are never silently dropped: emit honest unavailable entries when a pipeline or route cannot honor them.
