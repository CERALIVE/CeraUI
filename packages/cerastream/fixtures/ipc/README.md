# IPC corpus

cerastream generates these files. Never edit or format them. Land wire changes in cerastream first: update the serde types, `docs/adr/schema.md` and generated fixtures. Then run `bun scripts/sync-fixtures.ts <commit>` from `packages/cerastream` and update the Zod schemas in the same CeraUI PR.
