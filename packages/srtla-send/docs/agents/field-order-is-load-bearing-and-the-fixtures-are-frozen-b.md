<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## FIELD ORDER IS LOAD-BEARING, AND THE FIXTURES ARE FROZEN BYTES

`telemetry-roundtrip.test.ts` asserts
`JSON.stringify(telemetrySchema.parse(bytes)) === bytes` for the producer-ordered
fixtures. That works only because `connectionTelemetrySchema` and
`telemetrySchema` declare their keys in the Rust producer's own emission order.
Reordering either object literal breaks byte parity — that alarm is the point:
fix the order, never downgrade the assertion to `toEqual`.

The suite exists because a Zod object strips undeclared keys *silently and
successfully*. A reader that has never heard of `iface`/`link_id` parses a mapped
snapshot with no error and hands the consumer a document with both twin modems'
identities deleted. "Does it parse?" cannot see that; re-serializing and
comparing bytes can. The falsifiability control
(`a stripped identity field falsifies the byte-parity assertion`) deletes exactly
what a stripping parser would and REQUIRES the comparison to fail — without it,
byte parity would also pass for a reader that strips fields the producer never
emitted.

`tests/fixtures/*.json` are Rust-producer output, single-line and newline-free
(the ADR-001 atomic-publish shape). Biome would pretty-print them, which breaks
the byte comparison, so they are excluded twice over: `!tests/fixtures` in this
package's `biome.json` and `!packages/srtla-send/tests/fixtures` in the root
config. **Never run `biome check --write` over them**, and never regenerate
`telemetry-legacy-producer.json` — it is the frozen pre-ADR-003 document that
forms the old-shape half of the compatibility proof.

## `bind_observation` and `sender_pid` [PARTIAL]

The optional per-link `bind_observation` follows `link_id` in both the file
record and `get_stats`, with keys in producer order: `generation`, `dev`,
`inode`, `ifindex`, then optional `birth_map`, all decimal strings. It is the
sender's record of the adapter proc entry its socket bound to and that
interface's number, plus the sidecar generation the link was admitted under. `get_stats` also names the
answering process in `sender_pid`, because the control socket path is reused
across launches. Both are evidence, not identity: a malformed value decodes as
absent and never drops the metric row, and an absent value means the sender
could not prove the bind. The producer side is unreleased; do not merge a
consumer of these fields until the sender release that emits them is published.

