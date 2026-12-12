<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## INGEST HARDENING [EXISTS]

Quality improvements to the ingest pipeline landed across Tasks 6, 19, and 23.

### Export-failure handling

`IngestStats.svelte` catches `URL.createObjectURL` / `Blob` failures during JSON/CSV
export and renders a calm amber bordered band (`ingest-export-error`) instead of
silently swallowing the error. The error state is driven by a local `exportError`
slot and clears on the next successful export.

### Sparkline memoization (`lib/components/custom/ingest-link-view.ts`)

The per-link SVG sparkline computation is extracted into a pure rune-free module.
`createLinkViewCache()` keeps a `Map<conn_id, {ref, view}>` and recomputes only when
the samples-buffer reference differs from the last call for that `conn_id`. The ring
effect allocates a fresh array only on append (`[...prev, sample]`), so a stable
reference means unchanged samples and a memo hit; a genuinely new sample swaps the
reference and triggers exactly one recompute. The cache is per-component-instance
(freed on unmount) — no module-global state, no unbounded growth.

`EMPTY_SAMPLES` is a shared stable empty buffer so a link awaiting its first frame
is also a memo hit. `RING_CAPACITY` (60 samples), `SPARK_W`, `SPARK_H`, and the
`Sample` / `LinkViewComputed` types are all exported from this module — never
duplicated in the component.

### Visual/UX polish (Task 23)

`IngestStats.svelte` markup was polished without changing any data logic, thresholds,
or `Props`:

- Header: phosphor-lime icon chip + count/sample pill. The live **Ingest Stats**
  badge counts link rows in the current telemetry, not all enabled network links.
  After the stream ends, the badge counts telemetry samples captured for the
  session summary. Pass each numeric count to its whole localized message; see
  [i18n conventions](../../packages/i18n/docs/agents/conventions-anti-patterns.md).
- Per-link table: spectral identity dot (CSS `--link-1..6` ramp) before each iface;
  column headers aligned past the dot.
- Sparkline strip: leading `Trend` micro-label (i18n key `live.ingest.trend`, added
  to all 10 locales), taller `h-6`, neutral baseline `<line>` (NOT a second
  `<polyline>` — keeps `spark.locator("polyline").toHaveCount(1)` valid).
- Health verdict: pill with a leading dot (lime healthy, amber degraded).
- Alert + export-error: calm amber bands with icon.
- Summary: stat tiles with icons; drops value goes amber when `> 0`; per-link uptime
  rows gain a `--primary` progress bar.

### @visual spec (`tests/e2e/visual/ingest-states.visual.spec.ts`)

5 desktop visual tests (tag `@visual`): idle / streaming / summary / health-alert /
export-error. Each captures one PNG to `apps/frontend/test-results/`. The export-error
state is driven by overriding `URL.createObjectURL` via `page.evaluate` at click time.

### Ring-buffer lifecycle

The 60-sample ring is per-component-instance `$state<Record<conn_id, Sample[]>>` —
NOT module-global. Verified: fill → unmount → remount starts at 1 sample, not 61.
Per-`conn_id` rings bound independently: two `conn_id`s fed 99 frames each both cap
at exactly 60.

### Session link identity and names

Session contribution, uptime, drops and sampled names use telemetry `link_id`.
An observation without it uses the ifname as an explicitly weaker key and is
never merged into an identified row. An ifname can therefore appear twice if
it was reused, while a single identified link can survive an ifname change.
Confirm a sender kind only when its first observation is fresh and has matching
evidence: a modem marker or roster entry, or an exact Wi-Fi roster claim without
a competing sender. Keep confirmed kind by `link_id` until the session ends.
`conn_id` is a slot, not evidence of continuity. Neither Ethernet role nor the
Network Ingest listener identifies an outgoing sender link.

A fresh, non-retained Ethernet health observation can label a unique current
sender row when that interface is also present and enabled in the current
connection's netif roster. The health observation must be delivered on that
socket after the fresh sender appears. Replaying an unchanged observation in
another uplink's update does not make it new. Health is keyed by interface name,
not sender ID, so this label cannot classify ended history.

An exact Wi-Fi claim that arrives late can name a fresh, unambiguous active row
but cannot classify earlier samples. A stale current modem may still display its
carrier and model without classifying the sender. Known Wi-Fi without current
radio metadata displays “Wi-Fi.” Otherwise an unclassified row uses the localized
“Link” label. Wi-Fi and unclassified interface identifiers are available in
folded Ingest Details, never in the phone Glance. The ended view uses labels
sampled with confirmed kind, not the current roster; an unclassified summary row
has the same Details policy. A caller that explicitly supplies `IngestStats`
its own names (rather than preprojected Live rows) retains those display labels
and their sampled label sequence without assigning a sender kind. Roster, health
and locale updates never add a telemetry sample.
Renamed histories wrap on their own line. JSON and CSV retain raw interface
names and the existing export format.

