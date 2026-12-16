<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## PUBLIC API SURFACE

`requestKeyframeResultSchema.applied` is a boolean: `true` means the upstream
force-key-unit event sent into the encoder's src pad was accepted, `false` means
refused. Neither is an IDR-production acknowledgement. The former `z.literal(true)`
rejected honest refusal replies; `tests/request-keyframe.test.ts` covers both
outcomes and rejects missing/non-boolean values. Historical package 2026.9.6 rejects them.
Package 2026.9.7 carries this correction without changing schema 0.18.0.

Schema **0.18.0** belongs to package **2026.9.6** (engine release **2026.9.3**).
`session-switch.ts` exports `sessionSwitchTargetKindSchema`,
`sessionSwitchTargetSchema`, `listSwitchTargetsParamsSchema`,
`listSwitchTargetsResultSchema` and their inferred types through the package root
and `@ceraui/cerastream/session-switch`. `client.listSwitchTargets()` queries the
current graph; `activeEncodeSchema.switch_targets` preserves its optional roster.
Missing means unknown/legacy, `[]` means no targets. Passthrough/composition must
never derive synthetic targets from the idle catalog. Verify the producer commit and fixtures before use.

Schema 0.17.0 / package 2026.9.5 introduced HDMI-RX capture causes
`unsupported-format`, `interlaced-unsupported`, and `source-changed` in
`captureCauseSchema`. No new process-error code or event topic was introduced.
The last value identifies a source-event-triggered bounded capture renegotiation.

Full enumeration: [`API.md`](../../API.md) (the F1 audit reference). Summary:

| Module         | Exports                                                                                                                                                        |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `constants.ts` | protocol/socket/version constants, config defaults, 1 MiB line cap                                                                                             |
| `errors.ts`    | `NotImplementedError`, `CerastreamRpcError`/`CerastreamConnectionError`/`CerastreamTimeoutError`, typed capture causes, Tier 1 RPC codes, Tier 2 runtime codes |
| `envelope.ts`  | JSON-RPC request/response/error/event + `hello` schemas                                                                                                        |
| `types.ts`     | domain enums, unified `cerastreamConfigSchema`, device/stats                                                                                                   |
| `messages.ts`  | the 8 v1 methods (params + result), the additive `switch-audio` / `get-capabilities` / `change-config` schemas, `requestSchemas`, `V1_METHODS`                 |
| `events.ts`    | the 9 event payloads (incl. additive `audio-level`, `config-change`), `eventParamsSchema`, `EVENT_TOPICS`                                                      |
| `paths.ts`     | socket-path + engine-exec helpers                                                                                                                              |
| `config.ts`    | persisted-config write/read/serialize/migrate helpers                                                                                                          |
| `client.ts`    | `CerastreamClient` interface + `connect()` factory (Bun-native UDS)                                                                                            |
| `transport.ts` | internal NDJSON/UDS line framing (not exported from index)                                                                                                     |
