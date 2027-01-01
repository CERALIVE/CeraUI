<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## ONE ROW PER PHYSICAL CAMERA + PER-DEVICE MODE SELECTION [EXISTS]

A capability source is a PIPELINE; an operator points at a DEVICE. Conflating the
two put a permanent, unactionable row in the picker — `usb_mjpeg` rendered as
"USB MJPEG · not connected" forever — and let ONE dual-format camera answer to
TWO coarse rows at once.

**`SUPPRESSED_COARSE_PIPELINE_IDS` (`sources.ts`) drops the USB-capture coarse
rows in EVERY state**, not merely when a device bridges to them: `libuvch264`,
`usb_mjpeg`, `v4l_mjpeg`, `camlink`. This hides standalone placeholders, not
the advertised pipelines used by concrete camera rows.
`hdmi` / `rtmp` / `srt` / `test` are deliberately NOT in
the set: each names a real, always-present port or capability of the board, so a
coarse row for it is truthful with nothing plugged in. The empty state is the
picker's single generic message, never a per-pipeline phantom. Board-proven A/B on
a Rock 5B+: 6 rows → 5, the phantom `libuvch264` gone, the other five byte-identical.

**A capture row carries each routable format the device advertises, with its OWN
ladder.** `captureDevice.modes[]` (cerastream schema `0.11.0`) is threaded verbatim
through `fromEngineDevice` — the one engine-authored seam — and projected onto the
row as `inputModes[]`. Three properties are load-bearing:

- **A family is published only when its pipeline is offered.** For MJPEG,
  `source-capture-modes.ts` counts exact engine offers before deduplication.
  It requires exactly one `v4l_mjpeg` (Generic, N100, Jetson) or `usb_mjpeg`
  (RK3588), not a board-name guess. The camera must list one MJPEG family
  with nonempty, consistent JPEG capabilities. V4L also requires positive
  width, height and a valid capture rate together in at least one mode.
  The rate can be a whole number or a fraction with positive integer terms
  up to 2147483647. Decimal rates still have to match an output preset.
  Older engines without per-camera families keep their existing mapping;
  CeraUI never infers V4L from the camera kind alone.
- **The ladders are never unioned** (ADR-0008 §10). Each family projects its own
  `caps` through the same `groupDeviceCaps` the flat list uses.
- **Parsing is per-FAMILY, not per-device.** An engine that reports an `InputKind`
  this build does not know drops that family; refusing the whole device would lose
  the camera.

**`config.input_mode` is a single field SCOPED to `config.source_stable_id`, not a
map.** "Per device" is satisfied by scoping: an operator pick that lands on
DIFFERENT hardware (compared by stable identity — node paths are recycled) CLEARS
the mode, so a choice made for one camera can never govern another. A keyed map
would need its own retention/eviction policy and would silently evict a stated
intent. Absent preserves the producer's automatic resolver, including its output
codec matching; CeraUI never turns it into a concrete format pick.

`buildSources` resolves `selectedSource` using `resolveSourceIdentityDetailed`,
the current selection anchor and remembered identities before projecting that
saved mode. Only the resolved capture row may inherit it, and only while the
row advertises that family. The row must have a stable identity equal to the
captured anchor: a missing stable identity or a legacy selection without an
anchor keeps the row's own default. A reused or matching node path is not
positive identity proof and cannot lend a saved format to another camera.
Every other row keeps its own engine-derived default. `source-capture-modes.ts`
owns per-family projection; missing per-device mode or kind data invents no
selector. `last_streamed_source` remains the remembered slot, never the current
selection. `getSourcesMessage` supplies current selection context from config.

An immediate, explicit format pick with an orientation can establish a missing
anchor from the selected camera's stable ID. The next source snapshot then
reports that family to the dialog and Start. Discovery never binds a carried
format. If identity is missing or mismatched, a different default family cannot
rewrite the saved oriented output.

**Routing follows the selected family.** On a dual-format camera whose
default is H.26x, `libuvch264` remains the default when offered. An explicit
MJPEG pick uses that family's `pipelineId` without changing the camera ID.
With only `v4l_mjpeg` offered, the row uses the camera's MJPEG modes and
the V4L pipeline's own override limits.

A backup camera can send 1280x720 at `15/1` while the program runs at
30 fps. CeraUI keeps 15 in `other_framerates`, not in the `framerates`
list used for presets. If the backup is on air and the engine supports
the change, Apply can retime the program to 25 fps without changing the
saved camera or its Start settings. This does not offer 15 fps for Start
or output, or imply the camera captures at 25 or 30 fps.

A missing offer, a lookalike ID alone, duplicate offers or both MJPEG IDs
leave the row without an MJPEG family. A dual-format camera can still use
an offered H.26x family. An MJPEG-only camera without a valid route stays
visible as `available: false`; `deriveEngineRouting` returns no route for it.

When an immediate `setConfig` save changes or clears `input_mode`, the backend
echoes `config` and publishes the changed `sources` snapshot before replying.
It rebuilds from cached devices and the saved selection, with the same identity
checks as a signal refresh. It does not wait for a probe or restart capture.

**A mode switch mid-stream rides the EXISTING apply-now transaction.**
`input_mode` is an `APPLY_NOW_FIELDS` member and a `StreamConfigChangeDelta` field;
the engine owns the libuvc-release → re-enumeration-barrier → open transaction and
rolls it back honestly. Do NOT build a second transaction in CeraUI.

**Oriented output uses the selected family's pipeline limits.** When the engine
takes the orientation and that family offers both, the dialog and save guard
compare canonical tiers (`4k` is `2160p`). An unrestricted output accepts the
RPC's film rates (23.98 and 24) without adding them to the capture ladder or
menu. Coverage: `picture-choices-matrix.test.ts` and `EncoderDialog.axes.test.ts`.

**Save, discovery and Start check the same capture family.** An explicit
format wins. On automatic `libuvch264`, `device-mode-guard.ts` matches the
output codec being saved or launched to the camera's H.264 or H.265 family.
Clearing the codec uses the engine's advertised default. A single family
on the pipeline needs no tie-break. The check uses that family's own modes
even when the flat list ends early. A camera listed as H.265 can therefore
keep an H.264-only 720p30 preset through Start without pinning `input_mode`.
Without a resolved family the ordinary guard retains its legacy media-type
filter. A pick is trusted only
while the device still ADVERTISES it. An EXPLICIT `input_mode` the device does not
offer is REFUSED (`input_mode_unsupported`); a merely CARRIED one is silently
dropped — a refusal answers the operator's own action, but applying it to a value
they are not touching would let a device that stopped advertising a mode block
every unrelated save.

Coverage: `tests/one-row-per-camera.test.ts`, `tests/source-mode-isolation.test.ts`,
`tests/source-mode-positive-identity.test.ts` (real builder and source-save router).
Negotiated live clears follow
[the staged-persistence contract](apply-now-config-change-transaction-staged-persistence.md).

