<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

# packages/cerastream

Package `2026.9.11` / schema `0.21.0` (published 2026-09-23) [PARTIAL]: `captureStatusSchema` is an
optional status child with open output-token strings and `.catch(undefined)` to
retain the event when the block is malformed. Its known-value tuples and guards
are exported, while `failoverRatePolicyInputSchema` closes the sender's policy
selection. Switch targets carry optional real-source geometry/rate; the 65 s
internal transition bound mirrors IPC. `tests/capture-status-skew.test.ts` freezes
the pre-change schemas and checks unknown tokens/invalid blocks.

Package `2026.9.10` / schema `0.20.0` (published 2026-09-20) additionally carries optional
`ActiveEncode.skip_to_live`: session-cumulative age-based RAM backlog discards,
including passthrough. Never default absence to zero or treat zero as loss-free
delivery. Reconnect preserves it, session replacement resets it. Tests:
`tests/skip-to-live.test.ts`; full contract in `docs/notes/skip-to-live-observability.md`
in cerastream.

Parent: [package rules](../../AGENTS.md)
