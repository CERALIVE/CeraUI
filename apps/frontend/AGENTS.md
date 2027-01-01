# CeraUI Frontend — Agent Knowledge Base

Parent: [Workspace rules](https://github.com/CERALIVE/ceralive/blob/master/AGENTS.md).

## ROLE

Svelte device control UI, subscription state, operator dialogs and signed federation bundles.

## STRUCTURE

```text
src/ — UI and subscription state
tests/ — E2E suites
scripts/ — build guards
docs/ — routed contracts
```

## COMMANDS

Follow [shared setup](../../README.md#quick-start) on a trusted development host.
Here `bun run dev` starts only Vite. For both apps run it from the checkout root.

Use a separate disposable checkout for browser tests. The host visual helper overwrites backend setup and auth files. Choose checks from the checkout root:

- `bun run lint` runs Biome and type checks.
- `bun run --filter frontend check` checks Svelte and test types.
- `bun run --filter frontend test` runs Vitest and hardware preflight.
- `bun run test:e2e` runs functional browser tests.
- `bun run build:frontend` builds the SPA.
- `bun run test:federation-abi` checks the built dialogs.

## WHERE TO LOOK

For the tasks listed by name, go straight to the linked contract. For other work read the relevant index row and its full contract. Numbers below preserve earlier references.

| Task | Contract |
|---|---|
| Live Encoder Settings | [Live program output](docs/agents/conventions.md#live-program-output) |
| Settings > USB devices: local names, carrier freshness, hubs and speeds | [USB contract](README.md#usb-devices) |
| Before changing anything else here, open docs/agents/README.md and read the contract for the subsystem you touch | [Contract index](docs/agents/README.md) |
| Preamble / ROLE | [Contract 1](docs/agents/overview.md); [Contract 2](docs/agents/role.md) |
| STRUCTURE / CRITICAL: initSubscriptions() must be called at startup | [Contract 3](docs/agents/structure.md); [Contract 4](docs/agents/critical-initsubscriptions-must-be-called-at-startup.md) |
| Tests | [Projects](docs/TESTING.md#unit-test-projects-exists), [E2E playbook](tests/e2e/PLAYBOOK.md), [visual gates](../../docs/VISUAL-CI.md) |
| Connection | [RPC](docs/agents/rpc-pattern.md), [sign-in](../../docs/agents/auth-state-connection-store-consolidation.md), [recovery](docs/agents/connection-reliability.md) |
| Live and Settings | [Stream recovery](../../docs/START-LIFECYCLE.md), [updates](../../docs/DEVICE-UPDATES.md#compact-software-updates-dialog-exists), [kernel](../../docs/DEVICE-UPDATES.md#kernel-update-dialog-exists----browser-tested) |
| COMMANDS / FEDERATION LIB BUILD (Task 39) | [Contract 7](docs/agents/commands.md); [Contract 8](docs/agents/federation-lib-build-task-39.md) |
| FEDERATION SIGNING (Task 40) / FEDERATION PUBLISH (Task 41) | [Contract 9](docs/agents/federation-signing-task-40.md); [Contract 10](docs/agents/federation-publish-task-41.md) |
| Views | [components and telemetry](docs/agents/conventions.md), [network](docs/agents/network-view-structure.md), [hotspot consent](../../docs/HOTSPOT-DRAFT-BINDING.md), [System Logs](docs/agents/system-logs-view.md), [event feed](docs/agents/event-timeline-feed.md). |

## HARD RULES

- Call initSubscriptions() before mount; its handlers feed every subscription getter. Never create a second socket consumer.
- Import wire contracts from @ceraui/rpc and producer exports; never shadow a wire type or fabricate an advertised mode.
- Unknown, absent and explicit unsupported are distinct states; render typed refusals through keyed localized copy, never raw tokens.
- The update-evidence, Start/Stop settlement, SSH and add-on/kiosk disruptive-refusal hard rules are binding and live verbatim in [evidence rules](docs/agents/update-and-stream-evidence-hard-rules.md); read it before touching those paths.
- Preserve authentication ownership, lazy dialog loading and bounded persistent notifications; read the routed subsystem before editing.
- Use the Paraglide facade; namespace activation owns boot/destination loading. Never import /eager in app code.
- Never hand-edit CLI-managed shadcn primitives; retain accessibility, focus and clipped-disclosure behavior.
- Federation builds/signatures/publish must agree with the hosted bundle graph and support window; read all three federation contracts.
