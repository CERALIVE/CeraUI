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
- **A submission is not saved config.** Reopen from saved settings for next
  Start and fresh program status for live resolution and frame rate. Never
  seed from a submitted edit, including one interrupted by Stop. A federated
  mount seeds from its host's config.
- **Pending dispatch and admitted work are distinct.** The current socket's
  `reconfiguring` lifecycle covers local dispatch and locks competing composition
  writes. Before admission, Live says it is waiting for the engine to accept the
  change, including on passive tabs. Only the `config-change` stream can show
  the **Applying…** banner, after the producer reports `applying` for that
  attempt. It never claims a restart: many changes keep the stream running, and
  the phase does not say which rebuild it.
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
  For a persistent edit, a receipted `applied` result confirms **Saved**, not
  that the settings are still live. If recovery retires a receipt it can
  never establish, the notice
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

### Temporary program output [PARTIAL]

Require `live-program-output` on the current engine connection for a
nonnative Apply now. Without it, keep the native checks. Verify the device
is re-encoding a live camera and the platform, encoder and serving pipeline
support the requested pair. Refuse the change if no camera is supplying
video or passthrough is incompatible. Never silently change routes.

Switch changes which camera is on air. A subsequent Apply must keep that
camera, even if another camera offers the requested mode. Scale or retime
the program, not the camera input. Use fresh `active_encode` values for the
live edit. Changing just one value keeps the other running value.

After a Switch is answered, Encoder Settings, Match and the Switch that swaps a
waiting layout stay hidden until the device shows what is on air since
(`awaitCut` in `live-change.svelte.ts`). It withdraws `active_encode` with every
cut, so any proven camera after that ends the wait, also the old one after
another browser cut back. An old camera that was never withdrawn is a stale
report, not proof. A Stop, a lost link, a new stream and 95 seconds end it too.
A wait like this must not depend on a mounted page: navigation unmounts Live.

Before dispatch, a live output refusal returns `configChange.result: rejected`
with a reason and no attempt ID. Missing program, camera, format, output or
capability evidence is not a hardware verdict. A mode the device cannot do
returns only `error: device_mode_unsupported`. A native edit then shows the
camera advice, a temporary one says the device couldn't use those settings.
`live_session_mismatch` means the edit is no longer a temporary change of that
program: another stream, a Stop, lost support or a pair that is native by now.
The device keeps the stream and preset unchanged. A displayed size can outlive permission to edit it.
Never show the raw reason or retry. `configChangeReport` words every refusal:

- `busy`: **Device is busy, try again in a moment**.
- `live_session_mismatch`, `live_program_unconfirmed`: the device never judged
  the settings, and another browser can have put the same ones on air. Say the
  device is busy while another change is known to run, otherwise **Change not
  confirmed.** After a mismatch the page also reads the status again.
- Every other reason: the device looked and refused, and nothing was applied or
  saved. Only these are the localized save failure.

Idle and next Start saves still require a compatible camera preset. Keep
the native save path only when the camera and pipeline match and the edit
is compatible with both the running and saved pairs. Otherwise a supported
output-only change needs explicit `apply_now: true`, `temporary_output_for`
from `status.program_session` and only the axes that changed (`resolution`,
`framerate` or both). Encoder Settings and Match use the same binding.
Reject stale or mixed edits rather than saving them for next Start. An omitted
`relay_protocol` stays absent from `setConfig` and its `applied` reply.
Temporary success saves neither value and must not be reported as **Saved**.

A browser runs one live change at a time (`live-change.svelte.ts`), saved or
temporary, because the device refuses a second one meanwhile. From the press
until its result is shown, Match stays in place as an inert `aria-disabled`
button described by **Applying…**, and Encoder Settings opens with Save locked
and the reason beside it. The Switch that swaps a waiting layout is held like
Match. Leaving Live changes neither the lock nor the result. Every other Switch,
Stop and Audio Settings are not part of it, and a change from another browser does
not start it.

If `program_session` becomes null meanwhile, the result waits until the device
identifies the program again. Show it once, on whatever page the operator is by
then. A Stop, a disconnect or a different program ends the lock and discards the
result of a temporary change, except that the change itself stopped the stream.
A saved change still reports its own result. After 95 seconds without an answer
or a named program, say **Change not confirmed.** and unlock. A lost answer says
the same, never that the save failed. Never resend the request.

The device can still refuse because of another browser's change, which can be the
same one. It announces that change before it refuses, so the page can name it. A
refusal for a program that was replaced meanwhile stays silent.

The stream keeps its live resolution and frame rate when a camera rejoins
or CeraUI adopts that same stream. Read both values again after reconnecting.
After Stop, the next Start uses compatible saved settings. So does an
automatic Start after an engine crash. Never replay the temporary edit.

