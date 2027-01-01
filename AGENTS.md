# CeraUI — Agent Knowledge Base

Parent: [Workspace rules](https://github.com/CERALIVE/ceralive/blob/master/AGENTS.md).

<!-- workspace-hard-rules:begin -->
## Workspace hard rules (identical in every CeraLive AGENTS.md)
- Commits and PRs carry the human author only: no Co-authored-by, no AI attribution.
- Start from the updated canonical branch; rebase to update; never `reset --hard` or discard others' work.
- One focused PR per repo, opened against CERALIVE/<repo>; the root policy PR merges first.
- A repo is self-contained: no path above its root; consume @ceralive packages from the registry, never link:/file:.
- Never delete, skip or weaken a test; every behavior change ships with a test.
- A user-visible change updates docs.ceralive.tv in English and Spanish (es-419), and any ceralive.tv claim it touches, in the same release.
- AGENTS.md holds rules and routing only, within budget; contracts and history live in docs/agents/.
- Full canon: https://github.com/CERALIVE/ceralive/blob/master/AGENTS.md
<!-- workspace-hard-rules:end -->

## ROLE

On-device control plane: Bun monorepo with backend, Svelte frontend and shared RPC/i18n/sender helpers.

## STRUCTURE

```text
apps/ — device backend and frontend
packages/ — shared contracts and helpers
scripts/ — build, CI and release tooling
deployment/ — device payload
docs/ — engineering contracts
.github/ — CI and review policy
```
Use a disposable checkout on a trusted development host, not a board. Visual setup overwrites backend configuration and auth files. Start here: [mock setup](README.md#quick-start). Use Node 26 for tooling. Choose [tests](README.md#development) or [packaging](README.md#debian-package) separately; the command list is not a startup sequence.
For screen behavior, see [device controls](docs/DEVICE-CONTROLS.md).
For the modem panel, evidence lifetime and transport boundary, see [radio health](docs/RADIO-HEALTH.md).

## COMMANDS

Run from the CeraUI checkout root:

Use exact Bun 1.5.0 from `.bun-version`, `packageManager`, `mise.toml` and CI.

```bash
bun install --frozen-lockfile
bun run lint
bun run test
bun run check:tech-debt
bun run test:e2e
bun run build
bun run test:release-package-contracts
```

## WHERE TO LOOK

Read the full contracts for your task. For other topics use the [contract index](docs/agents/README.md).

### Local development

- [Backend](apps/backend/AGENTS.md), [frontend](apps/frontend/AGENTS.md), [mocks](docs/agents/mock-subsystem.md), [sign-in](docs/agents/auth-state-connection-store-consolidation.md).
- Clients: [engine](packages/cerastream/AGENTS.md), [sender](packages/srtla-send/AGENTS.md), [RPC](packages/rpc/AGENTS.md), [i18n](packages/i18n/AGENTS.md).
- Check the [registry boundary](docs/agents/role-in-the-group.md) before changing pins.

### Streaming and updates

- Start, Stop, restart holds and automatic waits: [lifecycle](docs/START-LIFECYCLE.md), [indicators](docs/LIFECYCLE-INDICATORS.md).
- Live changes: [messages](docs/agents/apply-now-config-change-frontend-half.md), [staged persistence](apps/backend/docs/agents/apply-now-config-change-transaction-staged-persistence.md).
- Live resolution and frame rate versus saved camera presets: [temporary program output](docs/agents/apply-now-config-change-frontend-half.md#temporary-program-output-partial).
- Eligibility: [D8 limits](docs/agents/the-device-update-system.md), [admission](docs/DEVICE-UPDATES.md#d8-stream-admission), [compact dialog](docs/DEVICE-UPDATES.md#compact-software-updates-dialog-exists).
- Kernel: [staging](docs/DEVICE-UPDATES.md#kernel-contract-partial----backend-host-proof), [dialog](docs/DEVICE-UPDATES.md#kernel-update-dialog-exists----browser-tested).

### Diagnostics and verification

- System Logs: [privacy](apps/backend/docs/agents/device-logs.md), [events](apps/backend/docs/agents/device-events.md), [view](apps/frontend/docs/agents/system-logs-view.md).
- [Journal conformance](apps/backend/test-harness/journal-conformance/README.md) requires disposable containers.
- Tests: [visual gates](docs/VISUAL-CI.md), [functional lanes and receipts](docs/E2E-CI.md).
- Release: [preflight](docs/BUILD_PIPELINE.md#jobs), [federation](docs/agents/federation-producer-pipeline.md).

### Radio and microphone contracts

The radio determines the WiFi controls. Check Bluetooth support before offering a microphone.

| Subject | Original contract references |
|---|---|
| THE WI-FI OFFERING IS DERIVED FROM THE RADIO / THE BLUETOOTH FOUNDATION | [Contract 33](docs/agents/the-wi-fi-offering-is-derived-from-the-radio.md); [Contract 34](docs/agents/the-bluetooth-foundation.md) |
| THE BT MICROPHONE IS A SOURCE, NOT A SPECIAL CASE / ANTI-PATTERNS | [Contract 35](docs/agents/the-bt-microphone-is-a-source-not-a-special-case.md); [Contract 36](docs/agents/anti-patterns.md) |

### Brand assets

Use `brand-assets.lock.json`, `scripts/sync-brand-assets.ts`, `apps/frontend/src/lib/components/icons/Logo.svelte` and `BRAND-ASSETS-NOTICE.md`.
Keep `apps/frontend/brand.config.ts` equal to `src/lib/config/branding.ts` per `src/tests/brand-identity.test.ts`.

## HARD RULES

- R1: Every commit passes lint, typecheck and Tier-1 unit tests (DB-free); PRs add integration, Playwright e2e and backend tests.
- R1: check:tech-debt is CeraUI-only; platform PRs also run bun run build. Tier-3 is release/manual, not a PR gate; never weaken tests.
- R2: One integration branch and one PR per repo; merge root policy -> ceralive-platform -> CeraUI. Rebase between waves; stop on conflicts.
- Federation: bun run build:federation, GPG-sign via bun run sign:federation, then publish-federation; serve signed bundles for 6 months.
- Never shadow wire types. The private `@ceraui/cerastream` client lives in `packages/cerastream`. Land producer changes on cerastream main first and update its fixture pin with the client.
- Other npm producers stay pinned to published registry versions. Publish before consumption. Never use sibling link: or file: paths.
- cerastream is the sole engine; preserve typed capture/start/preview failures and never invent hardware capabilities or fallback support.
- Rule A: update affected authoritative docs in the same PR for every behavior or structure change. Review README.md and AGENTS.md; edit only affected claims, navigation or instructions. Keep architecture, pins, specs and status labels current. Rule G applies to user-visible changes.
- Never expose device credentials, bypass authentication, force a reboot during streaming, or replace an explicit unknown with success.
