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

### Tests put off by a failure

When a test fails, Playwright can put off others and run them again on the
retry. The blob records such a test as skipped, without a worker or a reason.
`checkBlob()` in `e2e-receipts.mjs` accepts that only with one of these causes
in the same archive:

- An earlier member of the same serial group failed on the same retry.
- A `beforeAll` hook failed in an earlier test of the same file, in any mode.
  The blob does not name the suite of a hook. The hook step itself must have
  failed, and its place in the file must show that it covers both tests.

Anything else is rejected, and so is a test that was put off and never ran.
For a failed setup to be recognized, declare `beforeAll` in the spec file
itself, above the describes it covers, and without a title of its own.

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

The lanes run on Linux with Bun 1.5.0 (`.bun-version`, `packageManager` and
the `setup-bun` steps), Node 26 (`NODE_VERSION`) for Playwright, Playwright
1.66.1 from `bun.lock`, and `unzip`. The lane runner cleans up browser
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

## Browser image comparison (2026-12-15)

The functional lanes stay on `ubuntu-latest`. On 2026-12-15 we compared two
container images against it with ten hosted runs of a temporary trial
workflow on one branch: a native control, then three rotations of Ubuntu,
Microsoft and Chialab.

| Arm | Image | Runs passed | Median preparation | Median setup to report |
|---|---|---|---|---|
| Ubuntu | `ubuntu-latest` | 3 of 3 | 71.2 s | 725 s |
| Microsoft | `mcr.microsoft.com/playwright:v1.65.0-noble@sha256:f6fe3cf9a493670b9a20f33597a807262abb25c40c31839ba4ac1dbc51fe7366` | 0 of 3 | 64.5 s | 747 s |
| Chialab | `ghcr.io/chialab/playwright-browser:chromium-1.65.0@sha256:6a733f3fce70a892c9059e4ec6350cbc3f7eaaa5e9cb54e665f7c3b19eb3bf8c` | 0 of 3 | 65.4 s (worst 176.9 s) | 724 s |

All six image runs failed the same check:
`apps/frontend/tests/e2e/mutation-block-recovery.spec.ts:206`, where the Arabic Cancel
button measured 42 x 44 px instead of at least 44 x 44, on desktop shard 4
and mobile shard 3. Chialab's worst preparation came from the trial bootstrap
step, which installs missing base tools with `apt-get` and took 121 s on the
slowest shard. One Ubuntu run passed with two tests recovered on retry.

Neither image qualifies under the plan's rule: both added failures, Chialab
also exceeded the 90 s preparation cap, and Microsoft's median setup to
report was more than 20 s above Ubuntu's. Ubuntu is kept. These numbers are
not a speedup or latency result.

The formal selector, `bun scripts/ci/pr-timing.mjs trials INPUT.json`,
refused the dataset with `Invalid Ubuntu control 49469588112: eligibility`.
The native control had a recovered failure (a Device Health test passed on
a Playwright retry), so no arm matched its attempt history exactly. No data
was edited or excluded. The comparison input was derived from the
unmodified lane receipts and runner timings of all ten runs, which are kept
with the review evidence:

- Native: 49467620050
- Ubuntu: 49469588112, 49479606479, 49483771463
- Microsoft: 49471416296, 49475825513, 49485806297
- Chialab: 49473933541, 49477709673, 49481853119

The trial tooling is temporary and is not part of the merged change.
Revisit only if a future image renders those layout checks within their
limits, for example by carrying the fonts they measure, and compare it with
`pr-timing.mjs` `trials` mode.

## Rollback

The workspace CI manifest models this workflow's jobs and run steps. Roll
back the CeraUI workflow, its `scripts/ci` helpers and `test:build-check-shape`
together with the matching workspace manifest change, not one side alone.
Verify the restored pair with the workspace's Build Check manifest and
execution contract tests.

## After merge: triage and rollback

Tell a spec failure from a verifier or machinery failure by the job, step
and message. The functions named here are the authority for exact
behaviour.

- **Spec failure.** A lane job, `E2E (<project> shard <n>/<total>)`, fails
  in **Run accessibility then planned functional passes** with Playwright
  output naming a spec and test, followed by
  `<pass>-<project>-<shard>-of-<total> failed: exit <code>, status <status>`
  (`execute()` in `run-e2e-lane.mjs`). **Merge E2E blob reports** then
  normally fails too, in **Replay available reports and verify complete
  membership**, for example with `... pass status mismatch` and
  `receipt verification failed`. That merge failure follows from the lane
  failure; fix the test or the product.
- **Verifier or machinery failure.** A lane fails in **Check lane against
  independent E2E census** with `Census or plan mismatch: ...`
  (`checkLane()` in `build-check-contract.mjs`), or a lane or merge step
  prints a runner or verifier error followed by `Re-run all jobs in a single
  full attempt. Do not mix artifacts.` with no failing test, or merge fails
  while every lane passed. Messages come from the `import.meta.main` blocks
  of `run-e2e-lane.mjs` and `e2e-receipts.mjs`.

Where to look: the lane step logs, the `e2e-timing-<project>-<shard>`
artifacts, `e2e-html-report` when merge replayed the blobs, and
`e2e-merge-diagnostic-<run_attempt>` when merge wrote a diagnostic.

First response to a suspected machinery failure: use **Re-run all jobs**
once. Never use **Re-run failed jobs**. If the same machinery failure
repeats, treat it as a defect and open an issue with the run IDs.

Rollback trigger: roll back if, among the first ten code pull requests
after this change merges, verifier or machinery failures (not spec
failures) turn two Build Checks red, or if any false green is found (a
passing Build Check that skipped or dropped a test it should have run).
Use the prepared paired inverse described under Rollback, the CeraUI
workflow set and the workspace mirror together, and open an issue with the
run IDs.

## Timing reports

`bun scripts/ci/pr-timing.mjs INPUT.json` reduces a sealed snapshot of
first-attempt runs into a green count, median, nearest-rank p90, the job that
finished last and the worst run, and lists excluded attempts.
`scripts/ci/collect-pr-timing.mjs` collects a snapshot through a GitHub API
client supplied by the caller; see `collect()`. The frozen 2026-12-14 window
and image comparison (`trials` mode) have separate contracts. Neither is a
candidate result.

Pre-change baseline, measured 2026-12-14 over 31 green first attempts: median
846 s and p90 1081 s from run creation to the `Test (unit + E2E guardrails)`
summary.

### Offline candidate v1

From the repository root, supply a sanitized `source.json` as described
below. No GitHub access, logs or credentials are needed for replay. Use a
fresh output path. Keep evidence out of Git.

```bash
mkdir -p .ci-evidence
bun -e 'import { collectCandidate } from "./scripts/ci/collect-pr-timing.mjs";
  const source = await Bun.file(".ci-evidence/source.json").json();
  console.log(JSON.stringify(collectCandidate(source)))' > .ci-evidence/candidate.json
bun scripts/ci/pr-timing.mjs .ci-evidence/candidate.json
```

The collector and CLI use the same validation. The seal covers the inventory
and SHA-256 of compact JSON in captured key order. It detects edits, not
fabricated provenance. Preserve the original exports and independently
check their hashes before reduction. Do not regenerate a ledger from a
filtered or edited attempt list.

* Use `origin: "hosted"` for natural PR runs only. `query` identifies
  `CERALIVE/CeraUI`, workflow `build-check.yml`, event `pull_request`,
  `created: ">=2026-12-14"`. Retain `total_count`, `truncated: false`,
  `listing` and `confirmation` from two complete captures. `listingPages()`
  flattens ordered `{page,total_count,workflow_runs}` pages. Retain the
  latest id, head_sha, created_at, run_started_at, updated_at, event, path,
  run_attempt, status and conclusion. Use UTC ISO timestamps. `allEvents`
  is a separate contiguous number/id/event audit from workflow number 2323
  through the cutoff, including pushes for reconciliation only. Set
  `coverage: {through,complete}` only after checking both overlap boundaries.
* `runs` contains one record per attempt from 49316071409 onward plus any
  older runs still active at the boundary. Retain the historical collector's
  job and step fields, run identity, actual attempt conclusion, `latest`
  pair and `run_started_at`. `ledger` independently records id, run_attempt,
  conclusion and `jobsSha256` from the complete sanitized job pages for
  each attempt. Include cancellations, failures, missing summaries and
  every rerun, including partial reruns with carried jobs. First start
  cannot predate creation or follow executed jobs. A rerun starts after
  the preceding attempt. Successful reruns must pass the same job, step,
  dependency and scope checks, with a fresh summary. Earlier job spans
  must match earlier work by name, timestamps, outcome and steps. They
  count as prerequisites but not new cost, attempts or lane receipts.
  On either graph, failed or cancelled attempts must still match the
  observed steps and include the required work of successful jobs.
  Cancellation does not require steps that never ran. Change detection
  does not require conditional impact steps without evidence of code work.
* Add `tested_sha` separately from PR head, `code` and `visual` from scope
  results, and `environment` (same canonical runner, image, version and
  toolchain SHA-256). Compare measured `workflowSha256`, `runnerSha256`
  and `plannerSha256` against `pr-timing-inventory.mjs`, not the current
  checkout. The 23-job control used inline commands, so both script hashes
  are null. The 24-job candidate includes independent package contracts,
  census, combined browser passes and verified merge. Do not pool versions.
  Where present, job `checkoutSha` must match the tested commit, not
  merely the PR head.
* Per-run `evidence` repeats id, run_attempt and tested_sha. `logs` and
  `json` are sanitized source digests. `retryOnly` and `infrastructure`
  are attempt-level booleans, not counts. Optional `functional` holds
  `reports`, `recovered`, `firstExecutedMs` and `firstUnexpectedEndMs`.
  Times are nonnegative integer milliseconds relative to creation and
  must fall within executed browser steps for that attempt. First execution
  cannot follow a covered lane's first relevant start or first functional
  failure end, even without an aggregate failure time. An earlier
  accessibility failure does not set this limit.
  If available, supply `missing` as lane names such as `desktop-2` and
  `mobile-1`. Otherwise one subset of the reported size must explain
  **both** the times and the counts. A partial minimum can omit an earlier
  lane. The report shows the earliest failure observed across both sources.
  A partial positive is observable; a partial negative is unknown.
* Compare each executed browser step with its own receipt even if another
  job, the summary or the workflow failed or was cancelled. Successful
  browser steps cannot contain unrecovered failures or final unexpected
  outcomes. `observedFlaky` and `observedUnexpected` count distinct test
  outcomes, bounded together by functional failure attempts in covered
  lanes. Each lane with a confirmed functional recovery accounts for at
  least one flaky test. `observedRetries` counts executions, not tests.
  It must cover the recoveries but can be higher, including when serial
  peers rerun. Functional recoveries alone do not establish whole-suite
  rates or infrastructure cause.
* For candidate `evidence.lanes`, join one receipt per executed lane by
  `jobId`. Record project `planDigest`, fallback `reason`, `predicted`
  array or null, independent sorted test ID hashes `assigned` and `observed`,
  `a11y` pass count (one on desktop 1 only), `recovered`, `firstRelevant`
  start and `firstFailure` end (UTC or null), functional unexpected attempt
  counts `failures`, `hits` and `misses`. An unknown prediction has no
  credited hits or misses. A hit requires a relevant start; if all failures
  are hits, the first functional failure cannot end before that start.
  `firstFailure` includes accessibility. When desktop 1 fails accessibility
  before a functional failure, supply the latter's `firstFunctionalFailure`
  separately in UTC. Accessibility alone earns no functional hit, miss
  or recovery. Step failures are timed separately.
* `mixed.native` and `mixed.ordered` each carry the same `appTree` Git SHA,
  `membership` and `affected` set digests, distinct source `sha256` and
  `firstRelevantMs`. If supplied, run IDs must differ. The ordered trial
  must start earlier. `review` records
  `newFlake`, `lostSignal`, `investigated` and attribution evidence `sha256`.
  Investigate increased retry-only or infrastructure rates before accepting.
  Use null for unavailable evidence. Do not infer negatives from absent logs.

The immediate control is frozen at 42 first attempts ending before #885
run 49603487855 (workflow number 2383). Starting there, take the first 31
compatible green code first attempts by creation then numeric ID, not
distinct SHA. A PR can run the new workflow before other PRs inherit it.
Keep both listings, the event audit and the attempt ledger unfiltered.
Never move the delivery boundary to remove older workflows.

* `intervening.attempts` lists excluded PR attempts in creation, ID and
  attempt order. `older-workflow` means the pinned 23-job workflow ran
  **after** delivery, with both inline script hashes null. Its own jobs,
  steps, docs skips and summaries are checked against that inventory.
  It is not an additional control. An intervening older workflow holds
  qualification unless the exact transition below is verified.
* `unverified-version` means a prospective candidate lacks version,
  tested commit or environment evidence. It holds qualification and
  consumes no slot. All attempts of a run stay together. Unknown hashes,
  contradictory inventories, version changes on rerun and inconsistent
  roster entries invalidate replay. A missing field cannot hide a rescue.
* Neither exclusion contributes to cohort timings, costs or rates.
  Read `firstOutcomes`, `latest`, `missingSummary`, `unfinishedSummary`
  and each attempt's `summaryJob`, `summary`, `summarySeconds` and
  `overlap` for the audit. A successful older check is not a candidate
  success. Older PR intervals still contribute to observed overlap,
  including docs runs. Pushes are for number reconciliation only.

Later runs only inform overlap. Intervals are half-open, creation (rerun
start for retries) to last active job completion. No observed overlap is
not evidence about organization capacity. Visual work counts toward cost,
not the eight functional gaps. Cost sums active job spans, not billing.

**The #885 transition.** Eleven older PR runs finished before the rollout
push: workflow numbers 2384 through 2390, 2393, 2394, 2396 and 2397.
The reducer recomputes a fingerprint for each from both listing rows,
the event identity, the complete attempt (including tested commit, version,
scope, jobs and evidence) and its ledger entry. It verifies the ordered
set together with push 2398, run 49652924054 at 2026-12-15T21:34:03Z.
The pinned event identifies squash `6dbe5da148f7c996bc538ebd8a704c65a185aac7`;
the v1 audit itself does not supply a push head.

Only this exact set gets `auditOnly: true` in the report. Its missing
environment and reliability sources remain visible in `comparisonGaps`
instead of blocking a comparison it does not enter. Do not supply an
override or fill unknowns. Missing or changed proof, a rerun of a pinned
record or additional older work still blocks qualification. No summary,
overlap, control, candidate or performance requirement is waived.

Require median latency at most 720 s, nearest-rank p90 at most 840 s,
median runner-minutes at most 110% of control, and p90 of each run's
last functional start minus setup completion at most control plus 10 s.
Also compare pooled starts and hold if the decisions differ. Short cohorts,
missing observations and unresolved attribution cannot qualify.

A failed candidate first attempt followed by any successful workflow
rerun in the selected cohort is a missed target, even with fewer than
31 green firsts or when 31 other firsts succeeded. The report names the
failed and rescuing attempts and retains both outside successful latency.
This rule does not apply to cancellations, control attempts or a test
passing on retry inside an attempt.

Exit 0: `qualified` for complete hosted evidence or `fixture-pass` for a
synthetic logic check (`qualified: false`). Check the JSON `qualified`
flag, not just exit zero. Exit 1: invalid input on stderr. Exit 2:
`pending`. Exit 3: `missed-target`. None grants merge approval.
