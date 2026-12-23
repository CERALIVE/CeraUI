<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## APPLY-NOW CONFIG CHANGE (frontend half) [EXISTS]

Changing resolution/framerate while a stream is LIVE now asks the operator when
to apply it instead of silently deferring. The backend contract (transaction,
`reconfiguring` state, queued stop, staged persistence, marker-only crash
reconciliation) is documented in
[`apps/backend/AGENTS.md`](../../apps/backend/AGENTS.md) → APPLY-NOW CONFIG CHANGE.

- **One predicate drives the badge AND the choice.** `restartChoiceRequired`
  (`lib/streaming/appliesNextStart.ts`) is defined in terms of the existing
  `appliesOnNextStart`, so the `⟳ Applies on next start` badge and the timing
  choice can never disagree. `EncoderDialog` renders the choice as a fieldset
  (`data-testid="encoder-apply-choice"`) pre-selected to `nextStart` — the
  unchanged default, so Save alone never restarts a live broadcast.
- **`apply_now` is a directive, not config.** It rides `buildEncoderSetConfig`'s
  payload but is filtered out of `LiveView`'s pending-field lock, because the
  server never echoes it back.
- **A submission is not saved config.** On the device, reopening Encoder
  Settings reads the saved config, not the last submitted edit. If Stop cuts
  Apply now short, staged settings that were not saved stay out of the reopened
  dialog. A federated mount seeds from its host's config.
- **Pending dispatch and admitted work are distinct.** The current socket's
  `reconfiguring` lifecycle covers local dispatch and locks competing composition
  writes. Before admission, Live says it is waiting for the engine to accept the
  change, including on passive tabs. Only the `config-change` stream can show
  the restart banner, after the producer reports `applying` for that attempt.
  An admitted phase stays visible while Stop owns lifecycle. `reduceConfigChange`
  (`lib/streaming/configChangePhase.ts`) drops a terminal phase that contradicts
  a KNOWN current attempt, but ADOPTS one for an unknown attempt — a client that
  connected mid-transaction never saw `applying`, and swallowing its only outcome
  is the "event fired before anyone was listening" defect class. A
  `not_streaming` refusal before admission sends no `config-change` phase; the
  initiating RPC answers `rejected` with neutral Save failed copy and there is
  no `applying` indicator for a passive tab to retire. The existing UI-build
  check still gates the same writes; it does not disconnect older observers or
  require a refresh of retained tabs. Pre-authority engines still show admitted
  progress on old tabs: the backend pairs their engine-generated phase IDs
  within one session connection. That indicator reports what the engine
  admitted, not which browser save asked for it.
- **Engine reasons are NEVER rendered raw.** `configChangeReport`
  (`lib/streaming/configChangeCopy.ts`) maps the machine-stable reason tokens to
  keyed copy in all 10 locales and falls back to a log pointer, so an unmapped
  token can never leak an ALSA path or unit name to an operator with no console.
  `change_rejected` is one of those tokens: an engine that REFUSES the parameters
  never began the transaction, so it renders as a `reverted` warning naming the
  refusal — never the `rollback_failed` "and the stream stopped" sentence, which
  would describe a healthy live stream as dead. Backend contract:
  [`apps/backend/AGENTS.md`](../../apps/backend/AGENTS.md) → "THE ENGINE SPEAKS PIXELS".
  A `rollback_failed` with `change_deadline_exceeded` or `engine_connection_lost`
  does not carry a definite engine verdict. Report **Change not confirmed.**
  with the localized reason, without claiming the stream stopped or that either
  set of settings is on air. This applies to the encoder toast and inline
  composition messages.
  Only `rollback_failed` with exactly `picture_unconfirmed_live` shows the
  standalone warning **Change not confirmed.** No stop claim, reason suffix
  or log action accompanies it. The stream can still be running on a backup
  or black, and the attempted settings were not saved.
  The status of the stream is separate. During reconciliation a retained
  `is_streaming: true` keeps the Live bar's Stop, not the “Streaming” or
  “Now streaming” labels. Live shows “Stream state not confirmed” until
  the device settles. A confirmed live session makes Audio Settings
  available again. A quarantine keeps its own restart warning.
  A receipted `applied` result confirms **Saved**, not that the settings are
  still live. If recovery retires a receipt it can never establish, the notice
  says **Your last change wasn’t confirmed. You can set it again.** It does not
  say whether the change was applied.
  A `rollback_failed` with reason `stopped` (a Stop cut the change short) has
  no report at all: the Stop is the outcome and the change was not saved, so
  the encoder save and the composition card both stay quiet.
- **The composition card is the second writer.** While live, the composition
  lane sends layout, opacity and second-input changes with `apply_now: true`,
  except edits still queued when the operator presses Stop. `CompositionCard` holds
  its controls while any change is `applying`, and renders a refused or reverted
  outcome inline through the same `configChangeReport`, in an alert below its
  controls. Turning composition on or off stays a next-start change. Contract:
  [`live-screen.md`](live-screen.md) → "The layout while live".
- **Device-UI reachability caveat:** `EncoderDialog` is mounted above the
  idle/live cockpit switch, but the `open-encoder-dialog` row lives in
  `IdleCockpit` only. So on the device the choice is reachable when the dialog is
  already open as the stream goes live, via the federated platform-dashboard
  mount, or via a direct RPC — `LiveCockpit` has no encoder affordance. Adding
  one is a deliberate UX decision, not part of this contract.

