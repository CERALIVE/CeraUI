<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## SOURCE OF TRUTH

Package **2026.11.2 / schema 0.24.0** (published 2026-11-16) adds nullable `change-config.input_mode` and
`input_id`, gated by the exported `CAPTURE_SELECTION_CLEAR_FEATURE` in the running
engine's response. Omission retains; null clears; concrete values replace.
START remains unchanged. Package `2026.11.1` remains immutable with schema
`0.23.0`, without this addition. Always check the running engine token.

Package **2026.9.8** (published 2026-09-17): `changeConfigParamsSchema.composition` accepts explicit
null as a transactional disable, distinct from omission. The generated Rust
conformance fixture and `tests/composition-disable.test.ts` preserve it. Import the exported `ChangeConfigParams`, never shadow it.

The source of truth is cerastream `docs/adr/schema.md` and its Rust serde types.
Land changes and regenerate fixtures on cerastream main first. Then run
`bun packages/cerastream/scripts/sync-fixtures.ts <commit>` from the CeraUI root
and update Zod schemas and the fixture pin in the same PR.
