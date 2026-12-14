# Device event emitter [EXISTS]

`src/modules/events/emit.ts` owns the synchronous `emitEvent(code, params)`
pipeline. Producer params come from `@ceraui/rpc/events`; the registry validates
them and supplies severity and subject. Invalid params produce one static warning
without storing or echoing their contents. Call sites and startup wiring belong
to the event producers; this module detects nothing.

Each emitted record uses `currentBootId()` in journal form, a sequence seeded
once from `tailSeq()`, an ID formed from the first eight boot ID characters and
sequence, and the emission clock. An unreadable boot ID drops the event rather
than inventing one. `logRedact` runs before storage, the one structured journal
line and the sink registered with `setEventSink(fn | null)`. Failures in those
outputs are contained independently so one failed output does not stop the next.
No UI, socket or RPC module is imported.

`stream_started` and `stream_stopped` first close any open stream window,
publishing its pending row at the flush time if there is one. They then publish
immediately at their emission timestamps without opening or joining a window.
They record distinct transitions, not updates to the same state. Start retries
before going live still emit folded diagnostic rows; adopting an already-live
stream emits no Start. In an engine crash/restore loop, a failed restore cannot
rearm the marker; a successful restore can. The shipped cerastream service
waits at least 5 seconds before restarting and limits admissions to 5 per
60-second systemd window. Even ignoring that burst limit, at most 12 new engine
instances plus one carried-in session can contribute to a half-open minute:
at most 26 Start/Stop rows for the automatic loop (one pair per instance).

Update subjects emit at most once per boot. For other events, the first
occurrence publishes immediately and opens a 30-second window for its subject.
Later occurrences in the window fold into the latest state. The window's
single unreferenced one-shot timer emits that latest state with the number of
folded occurrences in `suppressed`, then releases the subject. An occurrence at
or after the deadline closes a delayed timer before opening another window.
Publishing the trailing event can re-enter emission through the sink; the outer
occurrence folds into any window that call opened for the same subject.
Reset and boot changes cancel retained timers; stale callbacks cannot publish.
Each subject collection holds at most 1024 identities. New subjects beyond that
bound are dropped; normal windows release capacity at expiry, while update
identities remain until the boot changes so overflow cannot re-admit duplicates.

The first valid update emission in each boot lazily seeds its subject collection
from `readEvents()`. Only records matching the current boot and a known registry
code in the update family participate. The registry derives stored subjects from
their params with the same code-specific function used for live emissions,
including `update_failed`'s stage and attempt ID when supplied, otherwise its
stage and reason. This suppresses already persisted
subjects after a backend process restart in the same OS boot. Unknown future
codes and non-update codes consume no update capacity. Seeding stops at 1024
unique subjects and uses the existing store's eight 512 KiB file bounds.
There is no read at import time or for non-update emission. A seed failure logs
one warning, falls back to an empty collection and does not retry in that boot;
emission remains synchronous and never throws. As with the bounded event history,
records removed by clearing or rotation cannot seed a later process.

Errors, warnings and `device_started` request sync at most once per second.
`shutdown_requested` and `service_stopping` always request sync. Other events
append without sync and do not consume that allowance. Journal levels are
error, warn and info (for both info and success).

`emitEventOnce(code, params, key)` stores at most one record per key in the
ring. Its ID is the code and a SHA-256 digest of the key, so the key (a stream
or boot ID) never enters the record. The stored row is its own receipt: the emitter
reads the ring for that ID first, so a crash between appending and
remembering can neither duplicate nor lose it. It first publishes any open
window for its subject, is never folded itself, takes the next sequence
number and always requests sync. It returns `true` once the row is stored,
now or earlier, and `false` when the store reports the write failed, so the
caller can retry. `stream_config_change_ended` (keyed by stream) and
`previous_boot_unclean` (keyed by the previous boot) are its producers.

`resetEventEmitterForTest(overrides?)` cancels timers, clears the sink and state,
and provides clock, scheduler, boot reader, store and logger seams. The tests
in `src/tests/events-emit.test.ts` drive expiry without sleeps and round-trip
every registry code and declared key through redaction and the real store.
`src/tests/events-emit-restart.test.ts` covers real separate backend processes
sharing one boot and store, plus injected seed failures, identity filtering,
boot changes, lazy initialization and the existing subject bound.
Physical device latency, CPU cost and journal volume remain unmeasured.

## Device lifecycle producers [EXISTS]

After the guarded boot version log, `device-start.ts` collects the version
context, appends it as an object to the boot ring, and emits flat
`device_started` params. The classified boot list's journal `index === -1`
supplies the previous identity, shutdown classification and unclean evidence.
`device_started` records every backend start; `previous_boot_unclean` goes
through the keyed path with the previous boot ID, so backend restarts within
one boot report it once. An unavailable list leaves the previous fields null; a failed boot append
does not suppress the independent events. Version collection failure remains
owned by the noncritical boot guard.

Power submission records a refusal at admission or a shutdown request after
the planned-shutdown marker and before the runner. `origin: "local"` identifies
the local system RPC, the only caller of this submission path. The first
SIGTERM/SIGINT records service stopping after latching termination.
Config damage, positively detected hardware drift and a failed enabled
bootloader update emit at their existing decision points.

`device-disk.ts` observes completed /data samples in the existing stats tick.
It admits only nonnegative safe integer byte counts with used no greater than
total. Invalid or unavailable samples preserve the prior state. The first low
sample emits; subsequent strict crossings below 512 MiB and back emit once.
Equality is healthy. The latch advances before publishing so throwing or
reentrant consumers cannot replay the edge.

All these producers use the typed `device-emit.ts` boundary. A throwing
emitter cannot interrupt their control paths. No probe, timer or subprocess
is added. `events-device-emits.test.ts` and `events-device-lifecycle.test.ts`
exercise the real producers and typed store path; `events-device-wiring.test.ts`
executes the actual composition nodes with recording ports, without starting
host services.
