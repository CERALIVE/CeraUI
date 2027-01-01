# Device procedures and events

[Backend overview](../README.md#rpc-architecture) · [Wire protocol](../../../docs/RPC_COMMUNICATION.md) · [Update decisions](UPDATE-DECISIONS.md)

All device control goes through oRPC over WebSocket. There are no HTTP REST endpoints for device state.

Procedures live in `src/rpc/procedures/<domain>.procedure.ts` and are wired into `src/rpc/router.ts`. The shared schema types and validation constants are defined in `@ceraui/rpc` (`packages/rpc/`) and consumed by both the backend and frontend.

## Streaming procedures

Key streaming procedures:

| Procedure | Purpose |
|-----------|---------|
| `streaming.start(config)` | Overlay optional fields on saved stream config, then validate and admit one lifecycle attempt; concurrent/cancelled admission resolves as typed `busy`/`cancelled` plus `attemptId` |
| `streaming.stop()` | Cancel/stop the active lifecycle generation and return a typed stop result |
| `streaming.setConfig(fields)` | Persist config fields without starting the stream |
| `streaming.setBitrate({ max_br })` | Hot-adjust bitrate while streaming |
| `streaming.getPipelines()` | List available GStreamer pipelines |
| `streaming.getAudioCodecs()` | List available audio codecs |
| `streaming.getConfig()` | Return current config snapshot |

All setters return `{ success: boolean, applied: <fields> }`. The `applied` object reflects post-validation values actually written to config. Clients must lock their UI to `applied`, not to the raw input.

## Network settings and dongle login

Dongle login submission verifies before saving to the existing mode-0600 atomic
credential store. Failed submissions and failed re-verification preserve any
previously saved credential; forgetting cancels pending verification as well.
The RPC distinguishes portal unreachability from rejected authentication without
returning a password. See [`CONFIG_PERSISTENCE.md`](../../../docs/CONFIG_PERSISTENCE.md)
for the at-rest mechanism and the still-unsupported ZTE/UFI operator-login paths.

The `netif.router_cellular` status marker exposes only vendor, model, USB
vendor:product, classification, and duplicate-model status. USB serials remain
in the internal scan cache for existing identity logic and are excluded from
this marker by the wire projection and shared schema.

`network.configure` follows the same rule for bond toggles: it reads the
post-mutation `netif` projection back and returns that result, never the requested
boolean. Duplicate-IP links use one eligibility predicate for both the displayed
Included/Excluded state and SRTLA IP-list/bind-map admission. A link with a valid
physical bind row can be included; one that cannot be mapped is refused with
`bond_unmappable`. Operator exclusions persist in `config.json` under canonical
physical link IDs, so they survive backend restarts and interface renames.

## Starting a stream

`streaming.start` accepts a partial config. An empty `{}` starts from the complete
persisted stream configuration; defined fields override only their saved counterparts.
A manual address/port switches away from both saved managed-relay fields, while a
managed relay server switches away from the saved manual address/port. An omitted
audio codec remains omitted and uses cerastream's engine default; only an explicitly
stated codec is registry-validated.
The merge occurs in the shared streamloop update seam, so UI starts and control-channel
reconnects have the same semantics.

When Auto cannot yet identify one microphone on the selected USB camera,
Start allows up to four seconds for the device list to settle. Stop cancels
the wait. With no mix and no unique match, the stream starts in silence.
An engine restart preserves that silence.

A late device listing or a save
for next time cannot change the running route or its label. See the
[Auto audio contract](agents/auto-audio-same-physical-device-only.md).
Live mixer controls use the public input IDs from the admitted session,
including in mock mode. See [confirmed audio](agents/streaming-rpc-procedures.md).

All start origins share `stream-session-orchestrator.ts`; UI, autostart, remote
control, and set-profile cannot launch parallel engine sessions. The backend
publishes additive `status.stream_lifecycle` transitions and keeps legacy
`is_streaming=false` until the engine confirms the stream. Boot/reconnect
reconciliation adopts a stream that survived a backend process restart. A timeout,
query error, or contradictory engine status stays `reconciling`; the reconnect-heal
path retries instead of publishing a false idle state.

## Session state and observation

Composition seeds the existing lifecycle projection from its owner before first
hydration: retained protection is `reconciling`; absent/unprotected boot is `idle`.
Until the previous sender is accounted for, that `idle` is published as `reconciling`.
This state-only initialization neither broadcasts nor awaits an engine query
before the server binds.

The first safe transition still publishes, including
same-state reconciliation. Runtime status evidence retains its producing client/epoch
predicate and is invalidated at new Start, client acquisition and Start commitment;
neither old-session idle nor pre-Start subscription replay establishes current idle.

Silence after a successful subscription is UNKNOWN, never idle. The factory's
`streamLiveness()` is the tri-state admission accessor; a failed sentinel write
also keeps protection unconfirmed and retries rather than latching success.
Possibly-effectful Start failure requires acknowledged rollback Stop before idle
settlement or retry, independently of its original typed error.

The operator's
existing Stop RPC can affirm idle on an unowned engine; passive reconciliation
must not Stop an unknown survived stream. Adopted-client status remains current
after probe expiry. See the [engine seam](agents/streaming-engine-seam.md),
including the owner-gated, out-of-scope engine-status-snapshot follow-up.

Fresh boot with an absent `/run` sentinel, an open launch guard and no surviving session is an unprotected
admission baseline: Start and update admission remain available even if the engine
is silent. Observation gates while in flight, not forever after silent completion.

A present/unreadable sentinel, adopted session or unconfirmed launch rollback retains
UNKNOWN protection until current positive idle evidence; no automatic Stop is sent.
Confirmed cleanup restores that absent-sentinel baseline at every generation, so a
later silent reconcile does not block Start or engine-death restoration.

Failed
sentinel removal keeps the leaf UNKNOWN and retries on the next affirmative idle
evidence. Cancellation preserves launch cleanup certainty and operator Stop
acknowledgement; unused probes preserve the live subscription. Update and disruptive
consumers now read the import-free `stream-liveness.ts` leaf through the synchronous
system adapter.

The initial-reconciliation latch, positive legacy live evidence
and the owner's own lifecycle projection can only withhold idle. The leaf owns
physical sentinel absence; the adapter adds no independent sentinel read or
more-permissive fallback.

## Stopping a stream

Stop also cancels a generation waiting for D8 update admission, including the
idle no-update case, before any launch or OTA marking. Each caller's Stop intent
is processed before joining or parking shared cleanup. Operator intent requests
marker disarm and immediately revokes pending commitment and delayed arming
authority; engine-loss and reconfigure retain intent.

Cancellation settlement
waits for parked Stop before cleanup, preserving engine-mutex ordering and the
physical sentinel. Successful marker removal prevents fresh-factory restoration;
marker I/O/corruption remains a separate recovery limitation. Joining operator cause
survives cancellation and parked release.

Restoration re-reads the marker after
its awaited runtime observation, so removed intent cannot authorize a new launch.
An import-free operator-intent token also fences default launch preparation and
internal Start waits before a generation exists; stale restoration settlement
cannot publish a recovery after Stop.

The token is not idle evidence.
Profile reconnect likewise captures intent before its machine Stop await and
checks before replacement Start, so a joining operator cancels the restart.
The separate OTA sentinel stays through parked or failed
stops and unknown engine state until confirmed idle/cleanup.

Submitted cleanup
owns one flight even after its caller times out; reconciliation cannot admit a
new launch while that cleanup is pending. Socket loss and incomplete launch cleanup
retain the generation and last confirmed live status. Guard rejection executes no
projection setters.

Reconciliation adopts both media truth and the OTA guard.
See [the ownership state machine](../../../docs/START-LIFECYCLE.md).

A private launch record beside the sentinel carries sender and reservation evidence
across a backend restart. Start, modem mutations and updates stay closed until that
evidence and a fresh engine read confirm release. See
[the restart hold](../../../docs/START-LIFECYCLE.md#launch-record-and-restart-hold-exists-host-tested).

Real-child subprocess regressions
reject termination-induced zero exits without losing genuine completed CLI
success during output drainage, with exact injected-clock TERM/KILL/reap/drain
budgets and independent real-child SIGKILL/reap proof. The real-child 10-second
safety detector is not an oversubscribed-host latency claim. Readiness-driven
fixture clocks tolerate delayed child scheduling. These host proofs do not qualify
kernel-uninterruptible children or either board.

Stop uses a fresh, short-lived cerastream control connection. The engine processes
one request at a time per connection, so sending stop on the session connection and
then closing it can discard an unread stop behind another RPC. The backend dispatches
stop independently, closes the old session client to interrupt pending local work,
and signals completion only after the engine replies with its idle state.

The
connect-plus-acknowledgement request is bounded at 6.5 seconds, leaving 5 seconds
for cleanup and a 0.5-second scheduling margin inside the unchanged 12-second
lifecycle bound. A connection resolving after the request deadline is closed
before it can dispatch.

If an already-dispatched request misses acknowledgement,
its outcome is unknown and the lifecycle reconciles engine truth after
`stop_failed`.

## Cellular activation

Cellular status polling is observation-only. NetworkManager owns automatic GSM
activation and its retry budget; a refused APN no longer causes CeraUI to issue
another explicit activation every 30 seconds. Profile creation and operator
configuration remain unchanged, and status still reports the modem's live state.

## Broadcast Events

The `encoder-load` collector derives MPP core count from procfs and adds
per-block raw load/utilization plus bound-session ownership. RGA scheduler load
is read independently; quantities its driver does not publish remain unknown.
Legacy percentage/clock-active/unavailable readings remain compatible. See
[`Encoder-load contract`](../../../docs/ENCODER-LOAD.md) for exact fields,
source-derived fixtures, and the clock fallback's retirement condition.

The backend pushes typed events to all connected clients via `src/rpc/events.ts`. Each event type carries a monotonic `seq` counter that resets on server restart.

| Event | Interval | Source |
|-------|----------|--------|
| `netif` | 5 s | `modules/network/network-interfaces.ts` |
| `uplinks` | 5 s / on change | `modules/network/uplink-health/` |
| `uplink-steering` | on change + post-login snapshot | Persistent steering availability/refusal state |
| `uplink-shaper` | 5 s / lifecycle edge + post-login snapshot | Priority mode, realized CAKE/HTB algorithm, or honest degraded state |
| `uplink-flows-reset` | hard-down only | Transient `{iface, linkId}` conntrack-reset notice |
| `sensors` | 1 s | `modules/system/sensors.ts` |
| `gateways` | 2 s | `modules/network/gateways.ts` |
| `modems` | 30 s | `modules/modems/modem-update-loop.ts` |
| `status` | on-change | Streaming state transitions |
| `config` | on-change | `setConfig` / `start` / `stop` |
| `wifi` | on-change | WiFi scan / connect / disconnect |
| `relays` | on-change | Relay list mutations |
| `ping` | 5 s | Heartbeat (frontend reconnects after ~15 s silence) |

After a client authenticates, the backend immediately pushes a full snapshot of every event type. Clients don't need to wait for the first periodic tick to render.

See [`docs/RPC_COMMUNICATION.md`](../../../docs/RPC_COMMUNICATION.md) for the full wire-protocol reference.

## Shared-client uplink steering

`modules/network/uplink-steering/` owns `inet ceralive_share`, stable namespaced
flow marks, per-uplink policy-route support, and the single-flight reconcile loop.
Only packets entering a registered hotspot/shared-LAN zone are eligible; local
traffic and foreign nftables tables are structurally outside the generated rules.

Hard-down removes new-flow selection before a mark-scoped conntrack flush and
route teardown. Post-commit stale-route cleanup failures retain live steering and
forwarding; the coordinator retries pending cleanup after successful or unchanged
reconciles. Full design, failure behavior, deployment dependency, and netns
coverage: [`docs/UPLINK_STEERING.md`](../../../docs/UPLINK_STEERING.md).

## Streaming-first uplink shaping

`modules/network/uplink-shaper/` consumes steering's shared-uplink set and installs
a two-band priority hierarchy while streaming. Local traffic remains uncapped;
only `CLIENT_FLOW`-marked client traffic reaches the adaptive CAKE/HTB ceiling.
Ownership, AIMD behavior, failure reporting, and real netns classification proof:
[`docs/UPLINK_SHAPING.md`](../../../docs/UPLINK_SHAPING.md).
