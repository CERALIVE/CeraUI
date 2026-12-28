# Frontend testing

[Frontend setup](../README.md#development) · [Visual CI](../../../docs/VISUAL-CI.md) · [E2E playbook](../tests/e2e/PLAYBOOK.md)

Use a disposable checkout. Visual setup overwrites backend configuration and authentication files.

## E2E isolation

Functional E2E pages use separate worker-scoped
31xx backends, re-seeded on each test's backend acquisition so process and disk
state cannot leak to the next test. The scenario remains worker-scoped.
The Linux local runner leases available 31xx ports across processes and requires
readiness from its own child; an unrelated listener is never a ready backend.

Each acquisition keeps its own state directory and mock-preview listener. Its
update orchestrator uses a private agent file and the explicit backend test CONTROL
lease before server boot; IPC readiness follows that real startup completion.
No production readiness flag or disruptive-action predicate is bypassed, and this
fake lease is not installed OS-update qualification.

See
[`E2E backend isolation`](../tests/e2e/PLAYBOOK.md#per-test-backend-state-exists)
for lifecycle and deliberate shared-browser sequence rules. Run from the workspace root.

Direct backend concurrency checks [EXISTS] request OS-assigned RPC ports while
retaining a fixture-owned backend, and verify independent state and listeners.
The shared E2E configuration seed is published by sibling-file rename with
exception cleanup. Its regression imports the real bootstrap into private test
state, leaving local configuration, auth and report files untouched.

## Notification coverage

Production notification coverage [EXISTS]: every SPA build executes the emitted
namespace functions for all backend notification keys in all ten locales. The
notification resolver also has real-facade unit coverage, without an injected
translation map. Cached packaging builds must pass the same artifact guard.
See [the guard contract](../../../scripts/ci/NOTIFICATION-BUNDLE.md).

The download-hold visual/functional matrix in
`tests/e2e/visual/download-paused-notice.visual.spec.ts` exercises the actual
notification panel, Updates action and dismissal with the keyed backend frame in
all ten locales, light/dark themes and 390/1440 widths. It writes repo-local
evidence, not regression baselines. This proves rendering over the host mock
backend; real interruption, durable acknowledgement and replay are owned by the
backend runtime/ledger tests, and installed-board qualification remains separate.

## Unit-test projects [EXISTS]

Unhandled errors fail the run without filtering. Frontend tests enable Biome's
floating-promise error rule and missing-await warning rule. The bounded suite
audit, timer regression and mutation receipts are documented in
[frontend test reliability audit](../../../docs/FRONTEND-PHANTOM-GREEN-AUDIT.md).

Vitest is pinned exactly to `5.1.2`, with jsdom `^31.3.0`. The test and shard
scripts retain `bun --bun vitest`: the executable's Node shebang otherwise
selects Node even when invoked through `bun run`.

`bun run --filter frontend test` runs both Vitest projects. The import-graph
classifier in `scripts/ci/vitest-classify.mjs` assigns source tests automatically:
`pure` uses Vitest’s `node` environment with `isolate: false`; `components` uses isolated jsdom. Browser
globals and transitive Svelte imports select components, except tests explicitly
requiring the no-window Node fallback. No filename allowlist is maintained.

Both projects load `vitest.storage.setup.ts` for fresh in-memory Web Storage and
per-test clearing. Only jsdom loads `vitest.components.setup.ts` for catalog
registration, `matchMedia`, and the retained 50 ms bits-ui teardown wait. The
separate federation harness explicitly loads both files too. Classifier checks:
`bun test scripts/ci/vitest-classify.test.mjs` from the repository root.


### Locale loading

The ordinary suite lets Bun load the already-compiled i18n ESM natively, keeping
the catalog registry and its locale runtime in one graph per isolated worker.
Svelte, the reactive locale facade, application modules and test-generated
registries still use Vite transforms. Catalog registration is idempotent within
each module graph; fresh workers still receive the complete catalog. No lazy-key
scanner, dependency optimizer or filesystem module cache is enabled. The
measurements and rejected alternatives are in
[frontend test setup measurements](../../../docs/FRONTEND-SETUP-COST.md).


### Workers and CI shards

Worker concurrency is capped at the runtime's available CPU allocation, up to
16 workers on larger hosts. This respects CPU affinity and cgroup quotas rather
than assuming the development workstation's capacity on a hosted runner. CI
prints the selected CPU/worker budget. Test timeouts and component isolation are
unchanged; reducing contention must not be replaced by longer timeout allowances.

CI keeps the same two projects and their setup files inside the four-way
`test:ci-shard` lane (`VITEST_SHARD=1/4` through `4/4`); `test:ci-merge` merges
their blob reports. The ordinary `test` command still runs the whole suite and
hardware preflight without a shard environment variable.
