# @ceraui/cerastream

## ROLE

Private IPC client for CeraUI. Never publish it or add a registry pin.

## STRUCTURE

`src/` owns the client and schemas. `tests/` checks wire compatibility.
See [contracts](docs/agents/README.md) and [commands](docs/agents/commands.md).

## HARD RULES

- Keep fixtures byte-exact. Only `scripts/sync-fixtures.ts` may replace cerastream-generated files. Never format or hand-edit them.
- Consume new fields only after the producer commit lands on cerastream main. Re-pin `fixtures/SOURCE.json` in the same PR.
- Never shadow exported types. Backend import changes require backend tests and the binding-skew guard.
