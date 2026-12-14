<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## HARDWARE PREVIEW ENCODE [EXISTS]

RK3588's platform HAL descriptor publishes a preview-hardware-encoder option
(`mpph264enc`), and CeraUI now exposes it as an operator-facing toggle. Three
independent facts travel this contract, none of which may be normalized into
one another (four distinct readings — see `cerastream/AGENTS.md`'s "four
readings" rule for the full statement):

1. **Capability** (idle-safe, platform fact) — `preview_hw_capability` inside
   the `capabilities` broadcast's `preview` block. `undefined` (legacy engine)
   and `false` (board publishes no preview encoder) both hide the toggle, but
   are not the same fact.
2. **Requested** — CeraUI's own persisted config, `previewEncode?: "software"
   | "hardware"` (camelCase; NOT an engine fact). Rides `streaming.setConfig` /
   `getConfig`. Applies to the NEXT stream session — the preview encoder is
   fixed at graph-build time, so it can never apply-now to a live session.
3. **Realized** (session-scoped) — `status.preview_encoder_realized`: `{
   selected_element?, realized_element, mode: "software"|"hardware",
   fallback_reason? }`. `mode` is the ACTIVE mode; there is no `requested`
   field here on purpose.

The two surfaces are split by what they show. The **request** is a setting:
`apps/frontend/src/main/settings/PreviewEncodeSetting.svelte`, a switch row
(`preview-encode-control`) in Settings → Streaming. A refused write leaves the
switch where it was and shows "Failed to save"; a write in flight keeps it
disabled even if the operator leaves Settings and returns. The **realized** state
is a read-only notice on Live:
`apps/frontend/src/main/live/PreviewEncodeNotice.svelte`, beside the toggle in the
preview row of `PreviewDisclosure.svelte`. While a session runs it says "Preview encoder:
Hardware" or "Software" (`preview-encode-active` with `data-mode`); with nothing
realized it draws nothing. On a fallback a warning (`preview-encode-fallback`)
replaces that line, keyed on `fallback_reason.code` (`factory-missing` |
`property-failure`, the latter naming the refused property verbatim), inside a
status region that stays mounted so it is announced. When folded, the summary
shows a warning triangle with the localized fallback title for screen readers.
Intentional software encoding shows no warning. Both surfaces render only when
capability is `=== true`. Never show the request on Live as if it were running.

A start-choke-point FENCE
(`streamloop/start-stream.ts`, the sole `start()` dispatch site) replays the
persisted `previewEncode` mode to the engine before every stream start —
stateless, not a dirty flag, so an engine restarted mid-idle by systemd still
gets re-told the operator's preference on the next start.

**None of this has been validated against a real hardware-preview session on
board yet.** See leg (iii) of
[`docs/DEVICE-STATS-VALIDATION.md`](../DEVICE-STATS-VALIDATION.md) for the
outstanding hardware-active / concurrent-utilization / CPU-drop legs, and leg
(iv) for the fallback-path legs. No leg has passed — this doc records what the
code does, not what a board has confirmed.

