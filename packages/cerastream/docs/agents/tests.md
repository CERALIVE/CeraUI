<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## TESTS

| File                                     | Guards                                                                                                                                                   |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/schema-roundtrip.test.ts`         | every envelope/message/event sample parses + re-parses stably                                                                                            |
| `tests/contract-count.test.ts`           | 8 methods + 7 events + 8/7 error codes all represented (count assertion)                                                                                 |
| `tests/cerastream-bindings-skew.test.ts` | client import contract — guards the exact import surface                                                                                 |
| `tests/ipc-conformance.test.ts`          | parses every Rust-emitted fixture against the matching Zod schema, **both directions** (decode + re-encode == engine bytes)                              |
| `tests/client-helpers.test.ts`           | path/config helper behavior + `connect` fails loud with `CerastreamConnectionError`                                                                      |
| `tests/client-live.test.ts`              | live-engine E2E: hello → subscribe → start → set-bitrate → switch → stop (requires a binary in cerastream-client-live)                                                     |
| `tests/transport-reconnect.test.ts`      | auto-reconnect re-handshakes + re-subscribes after a drop; backoff is bounded                                                                            |
| `tests/observer-disconnect.test.ts`      | `onDisconnect` once per closure before any later snapshot; events and loss bound to the acknowledged connection; topic union, status mode, restore order |

The `fixtures/ipc/` corpus is **generated** by the Rust IPC server
(`crates/cerastream-ipc/tests/conformance.rs`) and committed — never hand-edit it.
It is the shared bytes both languages round-trip; update only via `scripts/sync-fixtures.ts <commit>` from `packages/cerastream`.
