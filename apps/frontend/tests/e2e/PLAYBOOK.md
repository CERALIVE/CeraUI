# E2E Playwright Testing Playbook

> **REQUIRED reading before writing any E2E test in this repo.**
> Use a separate disposable checkout without personal state. Playwright 1.66.1 (lockfile). Test runner: `bun run --filter frontend test:e2e`.

The local Playwright web server builds the production frontend before
starting Vite. The language transfer and offline upgrade specs need the same
`dist/public` files as an installed device. CI uses the frontend artifact
from the setup job instead. Listing tests does not run a build.

---

## Why Screenshots Are Token-Expensive

Screenshots are the worst default for LLM-driven test authoring. A single PNG from a 1280×720 viewport is 50–200 KB of raw pixel data — the equivalent of thousands of tokens just to describe what a button looks like. An ARIA snapshot of the same view is a compact YAML tree, typically 10–50x smaller, and it carries semantic meaning the model can reason about directly.

ARIA snapshots are also cross-browser stable. A PNG changes with every font-rendering tweak, anti-aliasing difference, or animation frame. The ARIA tree doesn't. It supports partial matching and regex patterns, so you can pin the structure you care about and ignore the parts that legitimately vary (live telemetry, timestamps, dynamic IDs).

Screenshots belong in exactly one place: visual regression tests for graphic refactors, where pixel fidelity is the actual thing being tested. Everywhere else, they're noise.

---

## Assertion Decision Tree

Pick the first branch that fits your assertion. Work top-down.

```
1. Interactive control (button, link, input)
   → getByRole + toBeEnabled() / toBeDisabled() / toBeVisible()

2. Form field value
   → getByLabel + toHaveValue('expected')

3. Status indicator or ARIA attribute
   → toHaveAttribute('aria-*', 'value')  OR  toHaveText('Expected label')

4. Dialog or modal structure
   → getByRole('dialog', { name: '...' }) + toMatchAriaSnapshot(...)
     EXCLUDE dynamic text (bitrate numbers, dBm, temperatures) from the snapshot

5. Navigation / active destination
   → toHaveAttribute('aria-current', 'page')

6. Visual regression of a graphic refactor
   → toHaveScreenshot()  — ONLY in tests/e2e/visual/*.visual.spec.ts tagged @visual
```

If you're reaching for `toHaveScreenshot()` outside a `@visual` file, go back to step 1.

---

## Hard Rules

These are enforced by fixture throws and a CI grep gate. Violations fail the build.

- **No `page.screenshot()` or `toHaveScreenshot()` in functional specs.** The screenshot fixture throws unless the test is tagged `@visual` (visual-regression baselines) or `@gallery` (the docs screenshot gallery). CI also greps for these calls and fails the run for any file without a `.visual.spec.ts` suffix.
- **No `waitForTimeout()` anywhere.** It's a sleep. Sleeps are races. Use web-first assertions (`toBeVisible`, `toHaveAttribute`, `expect.poll`) — they auto-retry until the condition is true or the timeout expires.
- **No hardcoded `#nav-tab-*` selectors in specs.** Use `navigateTo()` from `helpers/index.ts`. It handles both the desktop rail (`#nav-tab-*`) and the mobile dock (`#mobile-nav-tab-*`) by checking which is visible.
- **Never put HUD live values in ARIA snapshots.** Bitrate numbers, signal dBm, temperatures, and timestamps change on every render. Snapshots that include them will flake immediately. Exclude them with `...` or regex patterns.
- **`field-lock.spec.ts` is the model spec for complex WebSocket-driven behavioral tests.** Read it before writing anything that involves WebSocket state, optimistic UI, or reconnect behavior. Do not modify it.

---

## Standard Password and Auth Reset

**Test password:** `12345678` (8 characters, satisfies the Zod `min(8)` constraint).

Configured via the `E2E_PASSWORD` environment variable. The default is set in `helpers/index.ts`:

```typescript
const password = process.env.E2E_PASSWORD ?? '12345678';
```

**Auth reset** (required before deterministic set-password tests): only in a disposable checkout. This deletes local authentication files.

```bash
# Option 1: dedicated script
bun run --filter frontend test:e2e:reset

# Option 2: direct file removal
rm -f apps/backend/auth_tokens.json apps/backend/.e2e-auth-token
```

Why this matters: the backend persists auth tokens in `apps/backend/auth_tokens.json`. If that file exists with a valid token, the app skips the set-password flow and goes straight to login. Tests that need to exercise the first-run "set password" branch must clear this file first so the branch is reachable.

The backend stores only `sha256(token)`, so that file cannot hand a harness a usable credential. The RAW token lives beside it in `apps/backend/.e2e-auth-token` — written by `scripts/ci/seed-e2e-auth.ts` in CI and seeded by `playwright.config.ts` before local spec discovery. Local global setup performs a real remember-me login, verifies its issued token, and then admits the pre-discovery token's digest for the per-test backends without rotating the raw token the specs already read. The two files must be cleared together.

---

## Reporters

| Context | Reporter | Why |
|---------|----------|-----|
| CI (`CI=true`) | `line` | Terse, token-efficient. Set automatically. |
| Local dev | `list` | Human-readable per-test output. |
| Reviewing failures | `html` | Rich trace viewer. Use interactively only. |

Avoid committing `html` reporter config. It generates large artifacts and is not useful in automated runs.

## Source component prerequisites

The WiFi loading case in `network-staleness.spec.ts` holds the dialog's opening
`wifi.scan` request on its WebSocket route. The manual tap promotes that pending
scan; release the real request only after observing both the spinner and disabled
button. An unheld mock scan can finish between those assertions. Keep the final
hidden-spinner and enabled-button assertions after release. The capture
expectation names the awaited request and reports the last observed socket state;
release the captured request in `finally`, including on assertion failure.

`pull-to-refresh.component.spec.ts` mounts the real component on a private
ephemeral component server. The main E2E application still runs from the
production build through `vite preview`; its `dist/public` artifact does not
contain the source facade's generated registry.

Each E2E shard runs `bun run --filter @ceraui/i18n generate:i18n` once, after
dependency installation and before starting its servers or workers. This creates
both Paraglide output and the custom `generated/registry.js`; the Vite Paraglide
plugin creates only the former. Keep generation outside individual tests so
workers cannot race a shared generated directory. Local CI-mode runs use the same
prerequisite.

The isolated refresh fixture loads only the `pwa` namespace used by its real
component. Loading the application shell catalog delays this small fixture behind
thousands of unrelated cold module requests and can exhaust the unchanged test
timeout under constrained runners. Keep fixture namespace activation aligned with
the component's actual copy dependencies.

The hotspot toggle fixture commits its AP credentials and active mode through
the worker's `backendRpc` before injecting the confirming status. A `dev.emit`
snapshot changes only the calling socket; it does not change mock state, so the
next real Wi-Fi feedback tick would otherwise restore the inactive radio. Keep
the page's fake start armed while testing pending behavior; commit backend state
only when the helper releases that pending window.

## Real-hardware gates

Mock seams may retain deterministic negative-path coverage, but they never
replace a real-device success, hotplug, or latency claim. Hardware cases carry
`@hardware`, remain visible in the normal PR report as an explicit prerequisite
skip, while the dedicated hardware config exits nonzero if any prerequisite is
absent or malformed. A skipped `@hardware` case is not a pass.

The input-picker gate and its mandatory physical evidence are documented
in [`INPUT_PICKER_HARDWARE_QA.md`](INPUT_PICKER_HARDWARE_QA.md). It uses the
device-hosted production frontend/backend, passively verifies the RPC WebSocket
origin, and permits no frame interception or mock attach/detach call. Its
dedicated `playwright.hardware.config.ts` starts no local frontend, mock backend,
or auth bootstrap. The test password, auth reset, injected frames and mock
fixtures in this playbook do not apply. Use the device's existing credentials.

The renamed `@hardware` case needs a fresh [CI census and lane receipts](../../../../docs/E2E-CI.md)
for the reviewed revision. Do not reuse previous test IDs, reports or skips.
For physical signoff collect `input-picker-hardware.json` and
`input-picker-hardware-report.json` plus the operator bundle. Keep the deployed
product revision separate from the workstation runner revision. The automated
receipt requires the original primary active again, not just standby. Require
independent receiver records of uninterrupted output and moving A, B, then A
before signing off. Device status alone cannot establish this. `deviceClass`
is the reported source family, not a model. Verify the actual device, boot,
build and capture implementation separately. Repeat the complete physical
run for each distinct capture path. No result qualifies an untested device.

Run `bun run --filter frontend test:hardware-preflight` to enforce dedicated
fail-closed prerequisites, discovery and stale pass/report cleanup without
device hardware. The preflight tests back up and restore existing default
artifacts, including the previous names. Restored files are not new proof.
Archive results first and never overlap this command with a physical run.

---

## How to Read UI State Without Screenshots

```typescript
// Read the ARIA tree — best for dialog and region structure
const yaml = await locator.ariaSnapshot();

// Read text content
const text = await locator.textContent();

// Read an ARIA attribute
const expanded = await button.getAttribute('aria-expanded');

// Web-first assertions — auto-wait and auto-retry
await expect(locator).toBeVisible();
await expect(locator).toHaveText('Expected');
await expect(locator).toMatchAriaSnapshot('- dialog "Dialog Title"');

// Poll for async state (use when no DOM signal exists yet)
await expect.poll(
  async () => page.evaluate(() => window.__cera.lastSetBitrate),
  { timeout: 5000, message: 'setBitrate should fire' }
).toBeGreaterThan(0);
```

`toMatchAriaSnapshot` supports partial matching: you only need to include the nodes you care about. Omit dynamic children with `...`.

---

## When Screenshots ARE Allowed

Screenshots are permitted only in two places, both requiring the `.visual.spec.ts` suffix (the CI grep guardrail's "allowed to screenshot" marker):

```
tests/e2e/visual/*.visual.spec.ts     — tag @visual  (visual-regression baselines)
tests/e2e/gallery/*.visual.spec.ts    — tag @gallery (docs screenshot gallery)
```

`@visual` files use `toHaveScreenshot()` with committed baseline images. `@gallery` files use raw `page.screenshot()` to write documentation PNGs and are NOT a regression gate — they run only via `bun run screenshots` and are grep-inverted out of every functional entrypoint. The fixture screenshot guard permits BOTH tags; every other test gets a throwing screenshot stub.

Use a separate disposable checkout without personal backend data. The host visual helper overwrites `apps/backend/setup.json`, `config.json`, `auth_tokens.json` and `.e2e-auth-token` in that directory without restoring them, even when snapshot updates are off. Follow [Visual CI](../../../../docs/VISUAL-CI.md) for the required preparation.

```bash
# Host-owned visual specs, from the repository root
bun run test:e2e:visual

# The six container-owned files, after preparing the CI artifacts
bun run test:e2e:visual:container
```

Baseline images are committed to the repo, the mobile project's `*-mobile-linux.png` included. A PR that changes them requires a deliberate `--update-snapshots` run and a reviewer sign-off that the visual change was intentional.

The required PR subset uses a digest-pinned Linux amd64 container. Its six files
and any changed snapshot's owning spec run through `bun run test:e2e:visual:pr`
after the CI servers start. Record these baselines in that same container, not
with a workstation browser; follow [Visual CI](../../../../docs/VISUAL-CI.md).
The host command excludes exactly that six-file list through Playwright
`testIgnore`; complete local coverage requires both environments. The raw
frontend `test:e2e` command does not select a baseline environment.

Record baselines against the built preview (`bun run build:frontend`), with `CI=true` exported before the preview and the backend start, as the visual gate runs. The Vite dev server adds dev-only navigation (Identity, Dev Tools) and the Svelte inspector button, so a baseline recorded there fails against the built app.

For an alternate preview port, set `E2E_PORT` before starting Playwright and start
the preview on that same port. Socket interception uses `helpers/backend-socket.ts`
so the RPC, sharing, Bluetooth, update and visual fixtures follow `E2E_PORT`
instead of silently missing the socket. The existing direct-backend ports remain
supported.

The exception is a test tagged `@dev-only`: it opens the Identity or Dev Tools destination, which `import.meta.env.DEV` compiles out of the built app. Only the `desktop-dev` and `mobile-dev` projects list it, and they run it on a Vite dev server: in CI mode, when the run selects a `-dev` project (no `--project`, a `-dev` name or a `*` pattern), Playwright starts one on `E2E_PORT + 1` (6174) beside the preview, whose proxy still routes the page's socket to its worker backend. Record its baselines (`*-desktop-dev-linux.png`, `*-mobile-dev-linux.png`) with `--project=desktop-dev --project=mobile-dev`.

---

## One Layout Only

A test that proves only one layout carries the tag `@desktop-only` or `@mobile-only` (on the test or its `describe`). `playwright.config.ts` gives each project a `grepInvert` for the other tag, so the other project never lists the test, instead of skipping it at run time by project name.

---

## Page Object and Fixture Usage

Always import `test` and `expect` from the local fixtures, not directly from `@playwright/test`. The fixtures wire up `authedPage`, the screenshot guard, and other shared setup.

```typescript
// Always import from fixtures, not @playwright/test directly
import { test, expect } from '../fixtures/index.js';
import { ShellPage } from '../pages/shell.js';
import { navigateTo } from '../helpers/index.js';

test('live destination loads', async ({ authedPage: page }) => {
  const shell = new ShellPage(page);
  await shell.navigate('live');
  await shell.assertAuthedShell();

  // Verify by role — NOT screenshot
  await expect(page.getByRole('main')).toBeVisible();
});
```

The `authedPage` fixture handles the full auth flow (first-run set-password or returning login) via `ensureAuthenticated()` from `helpers/index.ts`. Don't replicate that logic in individual tests.

---

## Per-Worker Backend Scenario Override

### Per-test backend state [EXISTS]

`workerBackend` and `backendRpc` are test-scoped. The worker-scoped
`backendHost` stops the previous process before calling the existing
`startWorkerBackend()` seed/start helper on each acquisition. This resets both
CWD-relative persisted files and all process-owned state (mock providers, live
modem caches, notification membership and timers), before page navigation or a
backend-only RPC test. Clearing browser storage alone does not reset a device.

The host retains its last process until the next acquisition or worker teardown.
This preserves the explicit serial remember-me flow in `auth.spec.ts`, whose
second leg keeps its own browser and requests no fresh backend/page fixture.
Ordinary tests must request the shared fixtures rather than retain those handles.
Do not add a product reset endpoint or per-notification suppression for isolation.
`resetMockState()` remains an in-process unit-test helper, not a whole-running-
backend reset: it does not clear the live modem cache or notification store.

`backend-isolation.spec.ts` runs successive tests on one worker, leaving real
roaming/notification and persisted-config mutations behind and asserting fresh
baselines through RPC and the rendered panel. Scenario selection and per-worker
port isolation below are unchanged.

### Backend listener ownership [EXISTS]

On Linux, local acquisitions lease an available RPC port in 3100–3149 using a
kernel-held abstract Unix socket, and reject slots already bound by another
service. Leases are shared across processes/checkouts in the same network
namespace, held until child teardown, and disappear when their owner exits.
There are no stale lockfiles to delete. Local allocation requires Linux; CI keeps
its fixed parallel-index ports on isolated runners and its existing proxy policy.
Explicit `port` requests are never silently relocated.

Every acquisition uses a fresh `mkdtemp` state directory under
`test-results/worker-backends/`; it never deletes another acquisition's files.
The visual runner instead sets `CERAUI_VISUAL_WORKERS` to a private temporary
directory because the container user does not own the hosted checkout.
The OTA marker and launch record stay with their worker. On exit the runner
moves the run directory into `test-results/worker-backends/`, including on failure.
The shared CI `config.json` seed is published by sibling-file rename: worker
configuration modules may initialize it concurrently while fixtures copy it.
`backend-config-seed.spec.ts` reads the shared seed at the write's truncation
boundary and requires complete JSON throughout publication. It imports a
test-owned copy of the bootstrap and cleanup helpers, with private configuration,
auth seed and report paths, so local developer state is never rewritten.
Failed writes or renames remove the unpublished sibling in `finally`; the
regression forces a rename failure and requires the published seed to stay
unchanged with no pending sibling left behind.

`CERALIVE_STREAMING_MARKER` is always overridden with a path inside that same
acquisition directory, even when the runner inherits a host override. Concurrent
mock devices must not share the installed device's `/run/ceralive/streaming` guard: a
sibling Start would otherwise block an idle device with `START_IN_PROGRESS`, and
a sibling Stop could clear another stream's protection. The production gate stays
unchanged. `backend-streaming-isolation.spec.ts` holds two streams live in a
controlled order and verifies an inherited foreign marker remains untouched.

The mock preview asks the OS for its own port (`PREVIEW_PORT=0`). The private
`backend-entry.ts` launcher reports both actual listener ports over child IPC
after boot. Only that message establishes readiness: a TCP connection to the
requested port proves nothing about which process owns it. Child exit/error,
missing readiness, or a different bound RPC port fails startup with its log path.
Losing the parent IPC channel terminates the child rather than orphaning it.
Test reports annotate the assigned `backend-port` without recording credentials.

The child starts the update orchestrator through its explicit test CONTROL lease
port and an `update-agent.json` inside that same private working directory before
booting the server. It awaits actual startup completion, not a delay or a forced
readiness flag. This avoids a missing installed `/run` helper or unwritable
`/data` state keeping the mock backend's real disruptive-action gate busy forever.
The disposable lease is the backend unit fixture's lifetime-tracking fake; these
browser runs do not qualify kernel flock, OS recovery or installed updater startup.
Production admission, startup retries and the SSH RPC remain unchanged.

`backend-startup.spec.ts` holds a foreign listener open and requires startup
rejection, then retains a fixture-owned backend while booting simultaneous direct
RPC backends on OS-assigned ports (`port: 0`). Those clients do not use the preview
proxy's fixed CI port range and must not compete with the retained worker slot.
The test verifies distinct RPC/preview
listeners and independent configuration. No login assertions, retries, timeouts,
or worker counts are relaxed. Diagnosis receipts: [`E2E-BACKEND-OWNERSHIP.md`](../../../../docs/E2E-BACKEND-OWNERSHIP.md).

This does not namespace the run-wide Vite/reference-backend setup. Do not run two
whole local suites against the same frontend/reference ports; those remain a
separate runner-level resource boundary.

Local Playwright owns its Vite server on 6173 and reference backend on 3003;
neither may reuse a foreign listener. A developer's ordinary backend on 3002
is not an E2E reference backend. The raw token sidecar is seeded at config-load
time because several specs capture it during discovery, before global setup;
global setup completes the real password/remember-me flow, verifies the issued
token was persisted, then adds the preselected sidecar's digest for the freshly
booted worker backends. Never rotate that sidecar in global setup: the already
collected specs would send a token the workers cannot recognise.

Local Vite-dev runs use one worker: all 448 applicable functional cases passed
under that budget, while four local workers left cold Vite mounts timing out
under the unchanged 30-second test deadline. CI's prebuilt-preview lanes retain
four workers. Each test pays backend startup; use the CLI `--workers` override
for a deliberately sized diagnostic run without changing test deadlines or skips.

By default every worker backend boots on `MOCK_SCENARIO=multi-modem-wifi` (see `fixtures/backend.ts`). Worker state explicitly selects `modem_backend: "mmcli"` because scenario mutations such as PIN retry/unlock live in the legacy mock modem state machine; production configs still default to D-Bus. Modem-config refusal fakes use the lowercase RPC enum (`device_busy`), not the WiFi async-operation token (`DEVICE_BUSY`), because the dialog resolves `network.modem.saveRefused.<enum>` verbatim. A spec that needs a *different* backend state — a PIN-locked modem, an engine-unavailable snapshot, etc. — opts in with the worker-scoped `backendScenario` option, set at **file top level**:

```typescript
import { test, expect } from './fixtures/index.js';

// MUST be top-level — a worker-scoped option applies to the whole file.
test.use({ backendScenario: 'modem-pin-locked' });

test('modem 0 is PIN-locked', async ({ page }) => {
  // this worker's backend booted with MOCK_SCENARIO=modem-pin-locked
});
```

- **`test.use({ backendScenario })` CANNOT go inside a `test.describe` block.** Because it is a *worker*-scoped option, Playwright forces a new worker and rejects a describe-level override (`"Cannot use({ backendScenario }) in a describe group"`). Put it at the top of the file (it then applies to every test in that file). A single file therefore hosts exactly ONE scenario — if you need a second scenario (e.g. a default-worker negative control), put it in a second file.
- **The scenario is part of the worker key.** Because `backendScenario` is a worker-scoped option, Playwright allocates a *separate* worker for each distinct value — so a `modem-pin-locked` spec never shares a backend with a default-scenario spec running in parallel. Per-worker port + CWD-state isolation is unchanged.
- **Use it when WS-proxy state injection can't help.** RPC-handler-owned state (e.g. the mock SIM lock state machine behind `unlockSim`/`unlockSimPuk`) cannot be faked by intercepting the page WebSocket — the real handler owns it. A genuinely-booted backend scenario is the only way to drive those paths end-to-end.
- **Leave the reference-backend default untouched.** `playwright.config.ts`'s `MOCK_SCENARIO: 'multi-modem-wifi'` webServer env is for the lane-wide `:3002` reference backend used by setup, not the worker-scoped functional backends — don't change it.
- **CI runs the production bundle.** Functional lanes serve the prebuilt frontend with `vite preview` on `:6173`. The lane seeds the reference backend's password and persistent token before server startup, so global setup does not need a missing-cookie proxy fallback. Before each test navigation, the fixture installs an HttpOnly SameSite=Strict cookie containing its 3100-3199 worker port plus a random per-worker proxy secret. Only a literal raw `/ws` or `/preview` request target, optionally followed by a query, reaches the preview proxy; dot-segment, encoded-path, authority-like, fragment, and child-path forms are destroyed before URL normalization. The proxy consumes and strips the routing value, then sends the secret in a proxy-only backend admission header. Missing, malformed, duplicate, encoded, or out-of-range routing values and explicit query/header steering fail closed. Worker backends require the exact header in E2E mode, so a browser cannot connect directly to another worker. The cookie is removed at fixture teardown. Do not switch CI to `vite dev`.
- **Do not import `/src` at runtime.** Production preview does not serve source modules. Use `backendRpc` for an independent supported RPC call, or `pageRpc` when a dev-only broadcast must be delivered on the app's authenticated socket. Request `pageRpc` in a `beforeEach` that runs before `page.goto()` so its WebSocket route is installed before app boot.
- **No production test backdoors.** Worker selection is fixture-owned, CI-preview-gated, and absent from the production application bundle. Do not add worker-routing logic, a global, or a test-only API to application source. Local Vite dev retains the existing `window.__ceraSocketPort` override and does not accept the routing cookie.
- **Real System Logs downloads.** The built preview forwards exactly `/api/logs/export` and `/api/logs/bundle` to the backend that issued the ticket. In CI, both requests use the same admitted worker as the WebSocket, including the backend's proxy-secret check. The functional suite saves the files in Chromium and inspects the filtered text and gzip NDJSON.
- **Self-test:** `backend-scenario-fixture.spec.ts` (the positive: a `modem-pin-locked` worker reports `sim_lock.required === 'sim-pin'` in the modems broadcast) plus `backend-scenario-default.spec.ts` (the negative: a default worker does not) prove the override actually changes backend state. The two live in separate files by necessity (one scenario per file, per the rule above); shared page-WS capture is in `helpers/modem-capture.ts`. Extend that pattern rather than re-deriving the WS capture.

Valid scenarios are the `MockScenario` union in `apps/backend/src/mocks/mock-config.ts`: `multi-modem-wifi`, `single-modem`, `streaming-active`, `modem-pin-locked`, `bt-mic-paired`, `caps-full`, `pocket3`, `feed-4x3`, `engine-starting`, `engine-unavailable`, `wifi-limited`. The last seeds an unidentified radio with a live hotspot for `hotspot-limited-mode.spec.ts`.

**A scenario only reaches the wire if the device consults its provider.** `bt-mic-paired` is the current counter-example and is worth knowing before you write a Bluetooth spec: the scenario boots, `apps/backend/src/mocks/providers/bluetooth.ts` seeds its roster, and nothing reads it — `modules/bluetooth/bluetooth-runtime.ts` builds the `bluetooth` broadcast straight from the real `BluetoothStack`, so a worker on that scenario still publishes the dev host's honest `{enabled:false}`. `bluetooth.spec.ts` therefore keeps the scenario AND injects the payload over the page socket (`helpers/bluetooth-wire.ts`), the same drop-and-inject shape `modem-ux.visual.spec.ts` uses for its roster. Delete the injection, not the scenario, once the device seam lands.

---

## Dialog Testing Pattern

Use `openDialog` and `closeDialog` from `helpers/aria.js` to open and close dialogs by accessible name. Assert structure with `toMatchAriaSnapshot` — not screenshots.

```typescript
import { openDialog, closeDialog } from '../helpers/aria.js';

test('encoder dialog opens and closes', async ({ authedPage: page }) => {
  await navigateTo(page, 'live');

  // Find the trigger by role and accessible name
  const trigger = page.getByRole('button', { name: /encoder/i });
  await openDialog(page, trigger, 'Encoder Settings');

  // Assert dialog structure — no form submission, no screenshot
  await expect(page.getByRole('dialog', { name: 'Encoder Settings' })).toBeVisible();

  await closeDialog(page, 'Encoder Settings');
  await expect(page.getByRole('dialog', { name: 'Encoder Settings' })).toBeHidden();
});
```

All 14 config dialogs in this app compose `AppDialog.svelte`, which renders as a Dialog on desktop and a Sheet on mobile. The accessible name is always the dialog title string. Test against that name, not an ID or class.

---

## Model Spec: `field-lock.spec.ts`

`tests/e2e/field-lock.spec.ts` is the canonical example for complex, WebSocket-driven behavioral tests. Read it before writing anything that involves:

- Optimistic UI (field locks, pending states)
- WebSocket state injection or interception
- Reconnect and replay behavior
- `dev.emit` broadcast-driven assertions

Key patterns it demonstrates:

- **`addInitScript`** to install a WebSocket harness before the page loads, without touching app source code
- **Token rewrite** to authenticate without knowing the device password (reads the raw token from `.e2e-auth-token` at test startup)
- **`expect.poll`** instead of `waitForTimeout` for async state that has no immediate DOM signal
- **`emit(page, type, payload)`** to inject server echoes at known times, making timing deterministic
- **Serial test ordering** (`test.describe.configure({ mode: 'serial' })`) for stateful integration sequences
- **Evidence files** written to the repo-local `test-results/` (gitignored) via `evidencePath()` from `helpers/index.ts`

Do not modify `field-lock.spec.ts`. It is a deterministic integration proof and a reference implementation.

---

## Accessibility Gate (`a11y.spec.ts`)

`a11y.spec.ts` is the axe-core CI gate. It runs `@axe-core/playwright` on the live/network/settings destinations and fails the build ONLY on `critical` + `serious` impact violations. Pre-existing violations are baselined per-page in `a11y-baseline.json` (a rule-id allowlist), so the gate never breaks CI on day one — only a NEW critical/serious rule fails it.

- Runs serial + desktop-only (one worker owns the shared evidence/allowlist files).
- Helper: `helpers/axe.ts` `runAxe(page)` returns only the gated (critical/serious) violations.
- Refresh the baseline after an intentional change: `UPDATE_A11Y_BASELINE=1 bun run --filter frontend test:e2e -- a11y.spec.ts --project=desktop -g "axe gate"`. Capture mode rewrites the allowlist and `test-results/task-7-a11y-baseline.json` and never fails. A normal run writes `test-results/task-7-a11y-gate.json` and enforces.
- All three tests are tagged `@a11y`; the dedicated CI step runs them and the broad Functional E2E step grep-inverts `@a11y` to avoid duplicate coverage against the same preview server.
- To prove the gate works, seed a violation with a rule id NOT already baselined (e.g. an `<img>` without `alt` → `image-alt`). Seeding more `color-contrast` will be tolerated — it is the baselined rule.

`live-design-a11y.spec.ts` measures keyboard stops against the fixed Live bar in
idle and live layouts. Before each viewport's Tab traversal, it waits for the
main landmark to be visible and carry `tabindex="-1"`, then gives focus five
seconds and verifies that it actually reached the landmark. Only a focus
timeout is caught and rethrown, with `main-focus-state` attached. First,
one-second JavaScript, animation-frame and DOM probes run concurrently and record
whether the page answers. The attachment includes the configuration,
active element, target, ancestors, centre hit-test stack, viewport/scroll offsets,
Live bar and offline/update/boot surfaces. Each DOM capture has its own
one-second deadline; if the renderer cannot answer, the attachment retains the
pre-focus state and marks the unavailable reads. The error names failed probes.
The actual `[data-boot-shell]` overlay has a named `bootShell` record with its
presence, state, computed display/position/z-index, bounds and centre-hit-stack
membership, and is identified in both the surface and hit-test lists.
This bounds and diagnoses recurrence of the unresolved hosted stall; it does
not prove its cause.

The same timeout path also records `outOfPage` evidence, with a shared 2.5-second
collection deadline and at most 450 ms for best-effort debugger resume, disable
and session detach. A fresh page CDP session requests a V8 pause and records only
the reason and call-frame names, sanitized script URLs and source coordinates;
it never records scope objects, locals or source. `pauseRequested` distinguishes
a new pause request from observing an existing pause. A missing pause is explicitly
timed out. Browser CDP process CPU times and Linux `/proc` thread states/ticks
are sampled consecutively before either debugger command, without a sleep. The
`cpuInterval` records the difference between the second and first process-reply
timestamps, its calculation and ordering, and zero overlap with the collector's
own pause. These are cumulative process observations, not an inferred stall cause.
Each sample also retains its monotonic reply timestamp, and `processDeltas`
derives CPU seconds for PIDs present in both samples. Zero measured deltas remain
valid; unavailable sample pairs do not invent deltas.
A short
browser trace retains only the exact main-frame-to-renderer PID mapping; all
renderer candidates remain visible if that mapping is unavailable. Missing CDP
or `/proc` data stays unavailable. No command line, environment or trace payload
is attached. URLs omit credentials, queries and fragments.

`Page.captureScreenshot` is requested directly over CDP under its own bound
before the collector enables/pauses the debugger,
with a successful PNG attached as `main-focus-cdp-screenshot`; this is stall
evidence, not a screenshot assertion or baseline. Captures above 256 KiB are
omitted before decoding/attachment and recorded as `truncated`, with their
original size, zero attached bytes and the ceiling. Successful capture and
failed attachment are separate outcomes; attachment failure records its class
and never reports successful delivery. Each attachment is also bounded, and
failures always rethrow the original focus timeout.
`cleanup` retains resume, disable and detach outcomes per session, including
timeouts when the page cannot answer. This is an acknowledgement record, not a
claim that a timed-out detach completed within its budget.
`main-focus-a11y.spec.ts` retains the public CDP event/function breakpoints and
modal-dialog stand-in. It also covers a collector-initiated pause in a yielding
animation-frame callback, a rejected screenshot attachment and an oversized
capture. Before the observer is disabled, every case proves that both collector
sessions reject commands as closed and that JavaScript and the focus event
progress. The modal case first releases its intentional dialog block, allowing
an already-requested detach to finish; it does not use observer debugger teardown
to establish this proof. `main-focus-cleanup-witness` records the independent
closure/responsiveness proof and whether the modal was released first. These
controls validate the diagnostic, not the hosted stall's cause.

The stand-in/session setup is owned by `fixtures/focus-stall.ts`; delivered
artifact and cleanup assertions remain in the spec. The CPU assertions in
`helpers/focus-stall-cpu.ts` compare both delivered samples with independently
cloned real browser replies, require positive intervals and nonzero real
browser/renderer counters, recompute deltas, and observe that both replies
precede every collector debugger request. Labels alone cannot satisfy them.
`main-focus-cpu-witness` retains those independent replies and request times
for review, separately from the collector's derived fields.
A seventh control rejects the JSON attachment itself and requires the original
focus error to report its delivery status and error class.

## navigateTo Helper

`navigateTo(page, destination)` from `helpers/index.ts` is the only correct way to navigate between the three primary destinations in specs.

```typescript
import { navigateTo } from './helpers/index.js';

// Valid destinations: 'live' | 'network' | 'settings'
await navigateTo(page, 'live');
await navigateTo(page, 'network');
await navigateTo(page, 'settings');
```

It clicks whichever nav control is currently visible (desktop rail or mobile dock) and asserts `aria-current="page"` before returning. This means the navigation is confirmed before your next assertion runs — no extra `toBeVisible` needed.

Never hardcode `#nav-tab-live` or `#mobile-nav-tab-live` in a spec. The helper exists precisely to abstract that detail.

The rail and dock accept successive different destinations without an elapsed-time
gate. A former 50 ms click throttle silently discarded a different destination
while its button remained enabled (#418); waiting longer for `aria-current`
could not recover that click. Keep synchronization on active navigation and
mounted destination content rather than adding sleeps or retrying lost clicks.
`src/main/navigation/Navigation.test.ts` holds the clock fixed while driving both
real controls through Network, Settings and Live, so this regression does not
depend on test-runner speed.
