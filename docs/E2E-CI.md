# Functional E2E lanes [EXISTS]

Build Check runs the functional Playwright suite in eight `test-e2e` lanes,
desktop shards 1 to 5 and mobile shards 1 to 3. Desktop 1 also runs the
accessibility spec. The visual subset is a separate job; see
[Visual CI](VISUAL-CI.md).

The design has two goals: spread measured work evenly across the lanes, and
prove from an independent census that no test was dropped. The source files
and their tests are the authority for exact behaviour. This page covers what
each tool is for and how to operate it.

## Tools

| File | Purpose | Tests |
|---|---|---|
| `scripts/ci/run-e2e-lane.mjs` | Lane runner: `list`, `run` and `merge` | `run-e2e-lane.test.mjs` |
| `scripts/ci/e2e-receipts.mjs` | Census format and the `verify` membership check | `e2e-receipts.test.mjs` |
| `scripts/ci/e2e-plan.mjs` | Impact paths, lane planning, shadow scoring, `calibrate`, `replay` | `e2e-plan.test.mjs` |
| `scripts/ci/e2e-costs.json` | Reviewed per-spec cost data used by the planner | `e2e-plan.test.mjs` |
| `scripts/ci/build-check-contract.mjs` | Workflow shape contract and the `--lane` preflight | `build-check-shape.test.mjs` |
| `scripts/ci/pr-timing.mjs` | Offline timing reducer | `pr-timing.test.mjs` |

`bun run test:build-check-shape` runs these tests together with the other
Build Check contract tests.

## How a run fits together

1. The `changes` job records the pull request's changed paths with
   `bun scripts/ci/e2e-plan.mjs impact`. The planner uses them to order likely
   affected specs first. They are not used to choose which tests run.
2. `setup-e2e` runs `bun scripts/ci/run-e2e-lane.mjs list`, which lists the
   census and plans the lanes, and uploads the result as
   `e2e-expected-<run_attempt>`.
3. Each lane lists its own project, compares it with that census through
   `bun scripts/ci/build-check-contract.mjs --lane`, then runs its planned
   passes with `bun scripts/ci/run-e2e-lane.mjs run`.
4. `merge-e2e-reports` runs `bun scripts/ci/run-e2e-lane.mjs merge`. It
   replays the lane blobs into the HTML report and, when the archives are
   accepted, checks membership with
   `bun scripts/ci/e2e-receipts.mjs verify DIR EXPECTED.json`. The verifier
   needs `unzip` and the GitHub run identity variables. See `verify()` and
   `inspect()` for what it compares.

`run-e2e-lane.mjs` checks for `CI=true`, and `list` and `run` also check for
`CERAUI_E2E_ISOLATED=1`; see its `import.meta.main` block.

## Recovery

Incomplete or mixed evidence cannot pass. `verify` needs setup's census and
the receipts of all eight lanes from the same run and attempt
(`GITHUB_SHA`, `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`); a missing lane or a
different attempt makes it exit 1. See `inspect()` in `e2e-receipts.mjs` and
the test `strict CLI and current attempt binding` in
`e2e-receipts.test.mjs`. A merged HTML report, if one exists, is a
diagnostic aid and not a pass.

If the census or plan check refuses a lane or the merge, use **Re-run all
jobs** in one attempt, or push a new commit. Never mix artifacts from
different attempts. No job reruns automatically; Playwright's configured
test retries are a separate mechanism.

Before rerunning, read the failing step's log. When merge rejects lane
archives it may also write `verified/diagnostic.json`, uploaded as
`e2e-merge-diagnostic-<run_attempt>` when present. A real test failure needs a
fix, not a rerun.

## Priority ordering and shadow reports

The prediction maps changed spec files and application source paths to
specs; `predict()` in `e2e-plan.mjs` holds the rules. When the paths are
missing, ambiguous or unmapped, the prediction is unknown and no spec is
prioritized. Predictions change the order of passes, not the census that
merge verifies.

A lane that finishes its passes writes
`shadow-<project>-<shard>-of-<total>.json` into its `e2e-timing-*` artifact.
It exists to judge the prediction, not the gate. For field meanings, read
`shadow()` in `e2e-plan.mjs` and the writer in `runLane()` in
`run-e2e-lane.mjs`.

With a known prediction, a shadow miss is a functional attempt whose result
did not match its expected status (skips aside) for a test outside the
project's priority set. Attempts are scored one by one, so a failure that
passes on retry still counts as a miss, and its lane can exit 0 with the
miss recorded. A miss is diagnostic only: it does not change which tests
run or what merge verifies. With an unknown (`null`) prediction, nothing is
scored as a hit or a miss. The test `report unexpected attempts including a
recovered failure and a retry failure, unknown is not a hit` in
`e2e-plan.test.mjs` shows these cases.

## Cost calibration

The planner reads `scripts/ci/e2e-costs.json`, which also records
fingerprints of `bun.lock` and `apps/frontend/playwright.config.ts`. When the
file is missing, invalid or fingerprinted for a different lock or config, or
a project has fewer specs than lanes, the planner falls back to Playwright's
native `--shard` split and logs the reason. The cost model is a heuristic and
can lose to native sharding on a given run, which is why `replay` checks a
holdout before new costs are adopted.

Recalibrate after a `bun.lock` or Playwright config change, after a
Playwright, browser or runner image change, or when lane durations stay
uneven:

1. Collect the `e2e-timing-*` artifacts of ten complete, green, first-attempt
   pull request runs on the current lock and config, and of five later runs.
   Treat them as data only.
2. Reduce them into `TRAINING/runs.json` (ten runs) and `HOLDOUT/runs.json`
   (five runs). Each file is `{manifest, runs}`; `snapshot()` in
   `e2e-plan.mjs` defines what it accepts. No checked-in script does this
   step.
3. From the repository root, save and format the calibration. `calibrate`
   prints JSON to standard output:

   ```bash
   bun scripts/ci/e2e-plan.mjs calibrate TRAINING > scripts/ci/e2e-costs.json
   bunx biome format --write scripts/ci/e2e-costs.json
   ```

4. Run `bun scripts/ci/e2e-plan.mjs replay HOLDOUT`. It reads the saved
   `scripts/ci/e2e-costs.json` and exits nonzero unless the holdout model
   improves.
5. Commit the reviewed `e2e-costs.json` in a pull request. CI must not write
   this file.

The replay result is a model, not a CI timing.

## Environment pins and upgrades

The lanes run on Linux with Bun 1.4.5 (`.bun-version`, `packageManager` and
the `setup-bun` steps), Node 26 (`NODE_VERSION`) for Playwright, Playwright
1.65.0 from `bun.lock`, and `unzip`. The lane runner cleans up browser
processes through `libc.so.6` and `/proc/self/task/<pid>/children` and
refuses to start without them. The `guardrails` job runs the lane runner
tests with `zip`, `unzip` and headless Chromium installed.

When upgrading Bun, Node, Playwright, the browser or the runner image:

- Update the pins together and keep `bun run test:build-check-shape` green.
- Recalibrate and replay as described above.
- Check that one full hosted run passes merge verification.
- Check that lanes leave no browser processes behind on the new image.
- Keep the visual image in step with the Playwright version; see
  [Visual CI](VISUAL-CI.md).

## Rollback

The workspace CI manifest models this workflow's jobs and run steps. Roll
back the CeraUI workflow, its `scripts/ci` helpers and `test:build-check-shape`
together with the matching workspace manifest change, not one side alone.
Verify the restored pair with the workspace's Build Check manifest and
execution contract tests.

## Timing reports

`bun scripts/ci/pr-timing.mjs INPUT.json` reduces a sealed snapshot of
first-attempt runs into a green count, median, nearest-rank p90, the job that
finished last and the worst run, and lists excluded attempts.
`scripts/ci/collect-pr-timing.mjs` collects a snapshot through a GitHub API
client supplied by the caller; see `collect()`. The reducer currently accepts the frozen 2026-12-14 window and
the image trial input (`trials` mode). Measuring the new lane layout needs a
new frozen window.

Pre-change baseline, measured 2026-12-14 over 31 green first attempts: median
846 s and p90 1081 s from run creation to the `Test (unit + E2E guardrails)`
summary.
