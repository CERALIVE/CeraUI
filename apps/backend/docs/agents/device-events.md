# Device events: the plain-language timeline [EXISTS]

Entry contract for the event registry, emitter and store. Each fact cites its
source; the linked contracts hold the detail.

## Pieces

| Piece | Source | Contract |
|---|---|---|
| Registry: per code a family, params schema, severity and subject | `packages/rpc/src/schemas/events.schema.ts:107`, export `./events` in `packages/rpc/package.json:21` | [Events wire contract](../../../../packages/rpc/docs/agents/device-events-wire.md) |
| Wire record, list input and output, `EVENT_PUSH`, `LOW_DISK_THRESHOLD_BYTES` | `packages/rpc/src/schemas/events-wire.schema.ts:8-83`, re-exported by `packages/rpc/src/schemas/index.ts:15` | same |
| Emitter | `src/modules/events/emit.ts` | [event-emitter.md](event-emitter.md) |
| Store: event and boot JSONL rings, and the event ring's epoch | `src/modules/events/store.ts`, `src/modules/events/epoch.ts` | [store README](../../src/modules/events/README.md) |
| `events.list`, `events.boots`, `events.clear` | `src/rpc/procedures/events.procedure.ts:19,45,49` | [event-timeline-rpc.md](event-timeline-rpc.md) |
| Producers | per family | [stream](stream-lifecycle-events.md), [network](network-events.md), [cellular](cellular-events.md), [update](update-events.md), [device](event-emitter.md#device-lifecycle-producers-exists), [capture](capture-events.md) |

Raw journal reads: [device-logs.md](device-logs.md).

## Registry counts

From `Object.keys(EVENT_REGISTRY)` grouped by `family` (Bun import of
`@ceraui/rpc/events`):

| Family | Codes |
|---|---:|
| stream | 12 |
| network | 9 |
| cellular | 7 |
| update | 23 |
| device | 10 |
| capture | 8 |
| **Total** | **69** |

22 update codes use the `update(...)` helper (`events.schema.ts:91-97`); the
other 47 use `entry(...)`. Severities: `error`, `warning`, `info`, `success`
(`events-wire.schema.ts:16`). No registry code contains `thermal` or
`voltage`.

## Emit rule

Authoring rule for producers: emit where the code already decides the fact,
or from a diff over a snapshot it already publishes; add no probe, timer,
subprocess or threshold for an event. Named exception: `disk_low` and
`disk_ok`.

| Fact | Source |
|---|---|
| The disk observer starts with `wasLow = false`, ignores readings that fail its schema, and emits when `freeBytes < LOW_DISK_THRESHOLD_BYTES` (512 MiB) changes: `disk_low` on the first such low reading and on each fall below, `disk_ok` on each return | `src/modules/events/device-disk.ts:10-19`; `events-wire.schema.ts:18` |
| It is created and called in device stats | `src/modules/system/device-stats.ts:658,666` |
| `disk_low` and `disk_ok` share the subject `device:disk` | `events.schema.ts:261-262` |
| Params that fail the code's schema are not emitted; one warning is logged | `emit.ts:169-172` |

## Coalescing

| Fact | Source |
|---|---|
| `stream_started` and `stream_stopped` flush any open stream window first, then publish immediately at their emission timestamps without opening or joining a window | [Emitter contract](event-emitter.md) |
| Other non-update events use a 30 s subject window; repeats inside it replace the pending state and increment `suppressed`, which is published when the window closes | `emit.ts:67,253-280,159-164` |
| Update family: one emission per subject per boot in this process; the set is seeded once per boot from stored events | `emit.ts:228-249` |
| At most 1024 subjects per collection; new subjects past that are dropped | `emit.ts:69,248,264` |
| A keyed event (`emitEventOnce`) first publishes its subject's folded window, is never folded itself, and is stored at most once per key in the ring | `emit.ts:193-216` |

## Store

| Fact | Source |
|---|---|
| Events retain at most 8 files of at most 512 KiB each. Boots retain at most 2 files of at most 128 KiB each. The active file rotates when an append would exceed its limit. | `store.ts:17-28,124-133` |
| Directory: `CERALIVE_EVENTS_DIR`, else `CERALIVE_DATA_DIR/ceralive/events`, else a dev temp dir, else `/data/ceralive/events` | `store.ts:55-66` |
| `mkdir` mode 0700, active file `fchmod` 0600 on append | `store.ts:103,137` |
| Readers skip oversized files, the unterminated last line, unparsable lines and records failing the `v: 1` schema | `store.ts:160-161,176-192` |
| Ring epoch: a UUID in `events.epoch`, created or replaced with mode 0600. A valid ID survives rotation and restarts. The backend serves a valid cached ID for the resolved store without touching disk until a clear durably removes the epoch. On a cache miss, `events.list` reads, creates or repairs the ID; if no ID can be obtained, the reply omits `epoch`. A directory at the epoch path is left untouched. | `epoch.ts:39-72,97-170`; `events.procedure.ts:34,41` |
| `events.clear` leaves every generation and the cached ID intact if unlinking `events.epoch` or syncing the directory fails. After a durable unlink it invalidates the cache, attempts every event generation and preserves the boot files. | `events.procedure.ts:51`; `store.ts:226-255` |

## Sync

| Event | `fdatasync` requested | Source |
|---|---|---|
| `shutdown_requested`, `service_stopping`, keyed events | on each published record | `emit.ts:124-127,135` |
| `device_started`, severity `error` or `warning` | at most once per second | `emit.ts:128-135` |
| Others | no | `emit.ts:133-140` |
| Boot records | yes | `store.ts:157` |

For record appends the store calls `fdatasyncSync` when `sync` is set. It
catches failures, logs a warning and reports the record unwritten or unsynced:
`appendEvent` returns `false` (`store.ts:100-164`).

Epoch writes instead `fsync` a private staging file before publishing it by
link (create) or rename (repair). The backend `fsync`s the store directory
before returning and caching the ID (`epoch.ts:97-133,158-170`).

## Adding an event

1. **Code.** Add a snake_case key to `EVENT_REGISTRY` in
   `packages/rpc/src/schemas/events.schema.ts`.
2. **Params.** A `z.strictObject` of flat values; text fields use `text`
   (`z.string().max(1024)`, `events.schema.ts:42`). Do not pass ICCID, IMEI,
   IMSI, phone numbers, passwords or stream keys.
3. **Severity.** One of the four severities, constant or computed from params.
4. **Subject.** The function that names the entity whose transitions fold
   together.
5. **Emit point.** Call `emitDeviceEvent` (`src/modules/events/device-emit.ts`)
   or `emitEvent` at the producer; add a test beside `src/tests/events-*.test.ts`
   and a line in the family contract.
6. **Copy in ten locales.** `timeline.<code>.title`, and detail keys as needed,
   in `packages/i18n/messages/<locale>.json` for en, ar, de, es, fr, hi, ja,
   ko, pt-BR and zh.
7. **Completeness test.** `apps/frontend/src/tests/timeline-copy-completeness.test.ts`
   asserts, for all ten locales (`:16-27,155-158`), non-empty keys for:
   `timeline.<code>.title` per registry code, `timeline.family.<family>`,
   `timeline.unknown.title`, `timeline.unknown.detail`, one
   `timeline.<code>.detail.<value>` per value for the codes in
   `ENUM_VARIANT_PARAMS` and `FIXED_VARIANTS`, and
   `timeline.stream_start_failed.capture.<cause>` (`:57-77,100-120`). It also
   asserts that each locale's `timeline.*` keys equal English (`:184-194`) and
   that no English code has both a plain detail and variant details
   (`:171-181`). A new enum-variant code must be added to its table to be
   checked. `packages/rpc/src/schemas/events.schema.test.ts` holds the
   registry tests.

## Not qualified on hardware

Owed measurements on a real device: emit latency, CPU cost, event volume per
day and the store's eMMC write rate.
