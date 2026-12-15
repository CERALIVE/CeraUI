# Frontend Connection Patterns

This document covers the frontend-specific connection layer: how the WebSocket client initialises, how reactive state is fed, how optimistic writes are protected from stale echoes, and how the transport self-heals after any outage.

Latest-owner Stop acknowledgement revokes its captured Start whether or not an
admissible settlement already closed the Stop claim. Idle confirms the operation,
not an acknowledged Start's termination before recovery; failed Stop and
pre-record boolean false do not revoke it. Post-record facts still settle UNKNOWN,
and the band's explicit Stop is the escape. The 36-cell real-socket S/R/E matrix
in `LiveView.real-socket-stop.test.ts` owns this contract, retaining owner/generation
fences, no replacement after revocation and zero automatic Stops. Host proof is
not browser/board qualification.

A dispatched Start whose 75-second reply deadline expires retains its generation
and the existing 90-second watchdog, just as a connection reset does. Timeout or
a handler error is not idle proof; only proven non-dispatch (`NotSentError`) or
the existing negative Start result reverts directly. Later admissible live/idle
facts settle the lost attempt, while exhausted evidence retains UNKNOWN and the
operator's explicit Stop. The timeout dimension adds 36 real-carrier cells without
altering the acknowledged-Start S/R/E cells or their C5' conservative outcome.

For the backend broadcast enumeration (which message types the server pushes and when), see [RPC_COMMUNICATION.md](RPC_COMMUNICATION.md).

---

## Table of Contents

1. [initSubscriptions() — startup requirement](#initsubscriptions--startup-requirement)
2. [Subscription getters](#subscription-getters)
3. [Dirty-registry field-lock contract](#dirty-registry-field-lock-contract)
4. [Reconnect re-auth and safety hydrate](#reconnect-re-auth-and-safety-hydrate)
5. [Infinite-retry with jittered capped backoff](#infinite-retry-with-jittered-capped-backoff)
6. [Failed-UI vs transport independence](#failed-ui-vs-transport-independence)
7. [Connection-ready gate and BootShell](#connection-ready-gate-and-bootshell)
8. [Half-open detection](#half-open-detection)
9. [Per-type sequence guard](#per-type-sequence-guard)
10. [Authoritative modem-roster merge](#authoritative-modem-roster-merge)
11. [Status-domain OS-operation transient layer](#status-domain-os-operation-transient-layer)

---

## initSubscriptions() — startup requirement

**File:** `apps/frontend/src/lib/rpc/subscriptions.svelte.ts`

`initSubscriptions()` must be called once at application startup, before any component mounts. It is called in `main.ts`.

```ts
// main.ts (simplified)
initSubscriptions();
mount(App, { target: document.getElementById('app')! });
```

The function is idempotent (guarded by `isInitialized`), but it must run before any getter is read. Calling it late means the `onMessage` and `onConnectionChange` handlers are not registered, so every getter returns its initial empty/`undefined`/`false` value for the lifetime of the page.

What `initSubscriptions()` does:

1. Registers `handleMessage` on `rpcClient.onMessage` — feeds all data getters.
2. Registers `handleConnectionChange` on `rpcClient.onConnectionChange` — updates `connectionState`, `isConnectedState`, `connectionReadyState`, and triggers reconnect re-auth.
3. Starts the dirty-field registry TTL sweep interval (every 5 s).
4. Calls `rpcClient.connect()` to open the WebSocket.

---

## Subscription getters

**File:** `apps/frontend/src/lib/rpc/subscriptions.svelte.ts`

All getters are plain functions that return Svelte 5 `$state` values. Because the backing variables are module-level `$state`, any component that reads them inside a reactive context (`$derived`, template expression, `$effect`) will re-run when the value changes.

| Getter | Type | Description |
|---|---|---|
| `getAuth()` | `{ success: boolean; auth_token?: string } \| undefined` | Last auth result |
| `getConfig()` | `ConfigMessage \| undefined` | Streaming/encoder config |
| `getStatus()` | `StatusResponse & { is_streaming, wifi, modems } \| undefined` | Aggregated device status |
| `getIsStreaming()` | `boolean` | Whether a stream is active |
| `getSsh()` | `StatusResponse["ssh"] \| undefined` | SSH service state |
| `getAvailableUpdates()` | `StatusResponse["available_updates"] \| undefined` | Pending software updates |
| `getUpdating()` | `StatusResponse["updating"]` | Update-in-progress flag |
| `getNetif()` | `NetifMessage \| undefined` | Network interface map |
| `getWifi()` | `WifiStatus \| undefined` | WiFi status |
| `getModems()` | `ModemList \| undefined` | Cellular modem list |
| `getSensors()` | `SensorsStatus \| undefined` | SoC telemetry (temp, load) |
| `getRevisions()` | `Revisions \| undefined` | Software version info |
| `getPipelines()` | `PipelinesMessage \| undefined` | Encoder pipeline list |
| `getAudioCodecs()` | `Record<string, { name: string }> \| undefined` | Available audio codecs |
| `getRelays()` | `RelayMessage \| undefined` | Relay server list |
| `getNotifications()` | `NotificationsMessage \| undefined` | Persistent notifications |
| `getConnectionState()` | `"connecting" \| "connected" \| "disconnected" \| "error"` | Raw transport state |
| `getIsConnected()` | `boolean` | `true` only when `connectionState === "connected"` |
| `getConnectionReady()` | `boolean` | Latches `true` on first connect or first inbound message; never reverts |

### Connection state vs connection ready

`getIsConnected()` tracks the live socket state — it flips back to `false` on every disconnect. `getConnectionReady()` is a one-way latch: it becomes `true` the first time the device speaks (either a `"connected"` event or any inbound message) and stays `true` for the rest of the page-load. The boot shell uses this latch; the disconnected banner uses `getIsConnected()`.

**Do not** read connection state from `lib/stores/offline-state.svelte` in authenticated components. That store only covers the browser-offline PWA case. Use `getIsConnected()` / `getConnectionState()` from `subscriptions.svelte.ts` — these survive socket replacement across reconnect cycles.

`getSessionReady()` in `session-epoch.svelte.ts` means the current socket has
passed `auth.login`. Raw's boot check, the Events history check and Layout's
heartbeat wait for this signal, not transport OPEN. It goes false on link loss
and does not wait for the safety hydrate.

---

## Dirty-registry field-lock contract

**File:** `apps/frontend/src/lib/rpc/dirty-registry.svelte.ts`

When the user edits a config field and the RPC is in flight, the server will echo the old value back in the next broadcast. Without protection, the UI would flicker back to the pre-edit value. The dirty-field registry prevents this.

### The contract

```
markPending(field, intendedValue)
  → UI shows intendedValue immediately
  → stale server echoes of the old value are ignored

onRpcResolved(field)
  → marks the RPC as resolved; lock is NOT released yet

onRpcAppliedReactive(field, appliedValue)   ← fast path (Task 15)
  → releases the lock immediately to the server-applied value
  → the applied value may differ from intendedValue (hardware clamping)

  OR: wait for the next broadcast echo
  → reconcileReactive(field, incomingValue) releases the lock
    once rpcResolved is true and the server echoes the field
```

### Release rules

The lock releases via one of three paths:

1. **Fast path — `onRpcApplied`**: the RPC resolves and returns the server-applied value. The lock releases immediately to that value. If the TTL already expired before the RPC resolved, `onRpcApplied` is a no-op (idempotent — it never resurrects a stale lock).

2. **Echo path — `reconcile`**: the RPC has resolved (`rpcResolved = true`) and the server sends a broadcast carrying that field. The lock releases and the server value is accepted as truth (any value, including a hardware-clamped one).

3. **TTL safety valve — `expire`**: if neither of the above happens within `FIELD_LOCK_TTL_MS` (10 s), the lock is force-released. This guarantees a field can never stay locked forever.

### TTL vs RPC timeout

`FIELD_LOCK_TTL_MS` (10 s) is intentionally shorter than the RPC call timeout (30 s). A slow RPC that resolves after the TTL has already released the field must not resurrect the lock. `onRpcApplied` handles this: if the field is no longer locked when the RPC resolves, it applies the value to view state and returns `{ apply: true, released: false }` — safe and idempotent.

### Architecture: pure core + reactive wrapper

The decision logic (`shouldIgnoreEcho`, `reconcile`, `onRpcApplied`, `expire`) is rune-free and fully unit-testable. The reactive layer (`createDirtyStore`) wraps these functions with `$state` and is only created lazily on first selector access. Unit tests exercise the pure core directly via `registryCore`.

### Public API (reactive selectors)

| Function | Description |
|---|---|
| `isPending(field)` | Whether the field currently holds an optimistic lock |
| `markPending(field, intendedValue)` | Record an optimistic write; resets the TTL |
| `onRpcResolved(field)` | Mark the owning RPC as resolved (does not release the lock) |
| `onRpcAppliedReactive(field, appliedValue)` | Fast-path release to the server-applied value |
| `reconcileReactive(field, incomingValue)` | Reconcile an incoming broadcast field against the registry |
| `shouldIgnoreEchoReactive(field, incomingValue)` | Whether to skip applying an incoming value |
| `expireReactive()` | Force-release all locks past their TTL |

### netif special case

The `netif` message handler guards only the `enabled` field per interface, keyed as `enabled_${ifname}`. All other netif fields (`tp`, `ip`, `error`, `mac`) flow through live without registry interaction.

---

## Reconnect re-auth and safety hydrate

**File:** `apps/frontend/src/lib/rpc/reconnect.ts`

Each replacement socket starts unauthenticated. If the shell is still signed
in when transport opens, the subscription owner attempts one remembered-token
login on that socket. This covers both interactive and saved-token sign-in;
Layout still owns initial saved-token login.

`reauthenticateAndHydrate(deps)` handles this:

1. Reads the device-issued, revocable token from `localStorage["auth"]`; the password is never persisted.
2. Calls `deps.login(token)` — wired to `rpc.auth.login({ token, persistent_token: true })`.
3. Accepts results only for the current link; a retired link cannot admit,
   sign out or hydrate its replacement.
4. On success: publishes admission and starts parallel config and status
   safety reads, consuming each independently. See the evidence-order rules
   below. Restoration is declared after both paths settle, even if one failed;
   the backend's post-login push remains a separate source of state.
5. On explicit rejection: clears the saved credential only if it is still the
   one rejected, then opens Sign in. No credential also opens Sign in without
   sending a login request. Neither case loops.
6. If login reaches its deadline on a still-live socket, the shell returns to
   the password form without deleting the saved token. If the socket drops
   before a verdict, the replacement can make its own attempt. Failure of a
   safety read after accepted login does not sign the operator out.

First-run mode is a prompt from the current socket, not persistent device
telemetry. On a new OPEN edge the subscription cache discards the previous
socket's `set_password: true`. An unconfigured device sends a fresh prompt;
a configured device does not. This lets a tab show Sign in after setup and
rejected replay, including when setup was completed in another tab before
reconnect. An unsuccessful setup on the same socket does not clear the prompt.
Confirmed local setup also clears the shared prompt before the form starts
sign-in, so unrelated status pushes cannot put the form back in setup mode.

Initial page-load restoration uses `authenticateWithToken()` in the auth store,
returning the same `AuthAttempt` variants as password login: `ok`, `rejected`, or
`unreachable` with a socket/RPC/timeout cause. Password login persists only the
issued token, before the successful auth-state flip can unmount the form; an
unchecked successful login clears any previous saved credential. Token login
returns success without a replacement and retains the existing token.
An explicit clear-saved-session action also attempts device-side revocation;
a confirmed password change clears the obsolete local token because the device
revokes all outstanding credentials.

The function is dependency-injected and rune-free, so it runs under the plain vitest environment.

### Outcomes

| Outcome | Meaning |
|---|---|
| `"no-token"` | No stored credential; no replay RPC |
| `"hydrated"` | Re-auth succeeded and both safety reads settled |
| `"expired"` | Stored credential rejected; the attempted value is cleared if still saved |
| `"unreachable"` | Current login attempt failed without a credential verdict |
| `"superseded"` | The attempt no longer owns the link or session |

### Wiring in subscriptions.svelte.ts

The seq tracker is reset on every reconnect (`seqTracker.resetOnReconnect()`) so a restarted server whose sequence numbers reset to 0 is accepted cleanly.

Status carries request-dispatch and browser-receipt provenance. An intervening
intent or newer stream fact supersedes a pull's stream group (`is_streaming`,
`stream_lifecycle` and unclassified fields), not unrelated supplied fields.
Keep newer overlapping field evidence and allow at most one fresh read. A
failed or twice-superseded read supplies no stream settlement.

Receipt is arrival at the browser; it is not device computation time. Ingestion
uses the carried receipt rather than minting a new delivery. For pulled stream
evidence, dispatch after a claim/observation is additionally required: ordinary
FIFO reply arrival after a press cannot prove a request sent before the press
took effect. The shared bounded reader is also used by both stream watchdogs;
their captured action lifetime is checked after awaits and before every effect.
A settled or superseded cycle never dispatches/reconciles/reverts a later action.
Silence is unknown, never automatic Stop permission. Scripted-socket host tests
cover these orders; real browser and board qualification remain owed.

Exhausting a current Start watchdog's bounded evidence creates generation-owned
recovery UNKNOWN in the existing unresolved-action store, not idle. The existing
unconfirmed band offers the operator's explicit Stop across navigation/remount
and reconnect. Only later admissible live/idle facts after its mark or the current
Stop owner's acknowledgement settle that attempt. The latest explicit owner's
acknowledged Stop settles its captured, still-current starting attempt before OR
after exhaustion, revoking its pending watchdog even if no recovery record exists
yet. Old Stop owners and old Start generations cannot revoke a newer attempt;
failed Stop revokes nothing. Operation confirmation still needs post-press idle
lifecycle evidence. Superseded/failed reads and non-settling lifecycle pushes do
not settle recovery. Fields described as unrelated are unrelated
to **stream settlement**, not every decision (`updating` gates reboot/power;
`network_ingest` gates Start configuration). Browser scheduling and integrated
backend/engine incidence of the complete lost-confirmation transcript remain UNKNOWN.

---

## Infinite-retry with jittered capped backoff

**File:** `apps/frontend/src/lib/rpc/backoff.ts`

The transport retries forever. There is no give-up condition in `client.ts`. A device reboot or transient network blip always self-heals once connectivity returns.

### Formula

```
delay = min(cap, base · 2^attempt) · (1 + rand(-0.3, +0.3))
```

- `base`: 1000 ms (first retry waits ~1 s)
- `cap`: 30 000 ms (~30 s ceiling before jitter)
- `JITTER_RATIO`: ±30%, applied on **every** step — not only once the cap is reached

The jitter on every step prevents a fleet of clients reconnecting after the same outage from synchronising into a thundering herd.

### `nextBackoffDelay(attempt, base, cap, rand?)`

```ts
import { nextBackoffDelay } from '$lib/rpc/backoff';

const delay = nextBackoffDelay(
  this.reconnectAttempts,  // 0-based retry index
  1000,                    // base ms
  30000,                   // cap ms
);
setTimeout(() => this.connect(), delay);
```

The function guarantees a finite, non-negative number for every input. `2^attempt` can overflow to `Infinity` for large attempt counts; the `min(cap, ...)` clamp keeps the result bounded without a give-up.

### Wiring in client.ts

`handleReconnect()` is called from `socket.onclose`. It computes the delay, increments `reconnectAttempts`, and schedules the next `connect()` call. The attempt counter resets to 0 on a successful `onopen`.

Socket callbacks retain the transport they belong to and act only while it owns
`rpcClient.getSocket()`. Closing a socket releases that ownership. Reconnect
harnesses must close the transport and wait for a new OPEN socket; invoking
`onopen` again on the closed instance cannot reconnect it. The reused-socket
regression in `client.reconnect-race.test.ts` covers stale open, message and close
callbacks while confirming that frames on the replacement still flow.

---

## Failed-UI vs transport independence

**File:** `apps/frontend/src/lib/stores/connection-ux.svelte.ts`

`MAX_RECONNECT_ATTEMPTS = 5` is a **UI-only threshold**. It controls when the disconnected banner switches from "Reconnecting…" to a hard-failure message with a manual "Retry now" affordance. It does not stop the transport.

The transport (`client.ts`) retries forever regardless of what the banner shows. Failed-UI state and transport state are independent state machines.

### Shared reconnect-surface grace

`RECONNECT_BANNER_GRACE_MS = 3000` is the ONE presentation threshold shared by every ordinary connection-loss surface — there is no second grace constant anywhere. `reduceConnection(prev, state, now)` stamps the socket drop once, `reduceBrowserOfflineSince(prev, online, now)` does the same for the browser network edge, and `effectiveDisconnectedSince` selects the earlier non-null stamp. This matters because a browser offline event does not guarantee an already-open WebSocket closes. One `createStalenessClock` advances the injected clock only while that effective drop is inside the grace, and three pure projections consume the same timestamp:

- `deriveConnectionUx(input, now)` gates the authenticated reconnecting banner.
- `deriveConnectionSurfaceUx(input, now)` gates the pre-auth top offline banner and the stalled saved-session card.
- `deriveOfflinePageVisible(request, hasConnected, disconnectedSince, now)` (`offline-state.svelte.ts`) gates the full-page offline takeover.

`offline-state.svelte.ts` records only a REQUEST (`"none" | "immediate" | "debounced"`); `getShouldShowOfflinePage()` folds it through the shared verdict, so `Layout.svelte`, `App.svelte`'s boot-shell gate and `DisconnectedBanner`'s precedence input all read one already-debounced answer. It previously ran a parallel detector whose `handleOffline()` set the takeover synchronously on the raw browser `offline` event and armed its reload-capable recovery poll in the same breath — the loudest surface in the app was the only undebounced one. That poll is now armed at the grace boundary too, so a blip cannot cost a PWA operator a page reload.

An `immediate` request (a page load that could not reach its own origin, or the imperative `showOfflinePage()`) is never debounced: with no connection ever established there is no transient drop to wait out. A missing stamp fails closed on every surface, so absence can never be the reason something appears. No component owns a second timer.

There is deliberately no connection-lost TOAST. The retired `showConnectionLostToast` was byte-identically `showOfflineBanner`, and `PWAStatus` renders that banner unconditionally, so the toast said nothing the band was not already saying, at the same instant. A socket that reconnects inside the window is silent across authenticated and pre-auth UI; a sustained drop reveals the existing treatments after the window.

The band's visibility folds both losses into one verdict, but its wording does not. `getConnectionLossCause()` (pure core `deriveConnectionLossCause(browserOfflineSince)`) names the cause: `"browser-offline"` while the browser's own network is down shows "You're offline" (`pwa.offline`); otherwise `"device-unreachable"` shows "Not connected to the device · Trying again…" (`pwa.deviceNotConnected*`). A dropped socket on a working network only means the device cannot be reached from this browser; the device may still be streaming, so the band must not say the operator is offline or suggest the stream stopped.

The full-page `OfflinePage` follows the same cause. It also appears while the browser is online when the page has never reached the device since loading (for example an installed app opened while the device is off). There it reads "Can't reach the device · Trying again…" (`offline.unreachable*`) with checks for the device's power and for being on its network or hotspot, and a failed manual retry says so instead of "Still Offline". Only `"browser-offline"` keeps "You're Offline" and its internet-connection checklist. The first-load origin probe races the socket, so a probe that fails after the socket has connected at least once (`getHasConnected()`) no longer requests the takeover; a later loss stays with the debounced band.

### Banner modes

| Mode | Condition |
|---|---|
| `"connected"` | Socket is connected; banner hidden |
| `"reconnecting"` | Socket is down, attempt count < `MAX_RECONNECT_ATTEMPTS` |
| `"failed"` | Socket is down, attempt count ≥ `MAX_RECONNECT_ATTEMPTS` |
| `"rebooting"` | `markRebooting()` was called (explicit reboot/poweroff) |

The `"failed"` mode shows a "Retry now" button. Clicking it calls `retryConnection()`, which resets the local attempt counter to 0 (so the banner returns to "Reconnecting…") and calls `rpcClient.connect()` to nudge the transport immediately.

### Precedence in `deriveConnectionUx`

1. Browser-offline PWA page is showing → suppress the banner entirely.
2. Rebooting latch is set → show "Rebooting…" banner.
3. Socket is connected → hide banner.
4. Browser is offline (but offline page hasn't taken over yet) → suppress banner; defer to the offline page.
5. Attempt count ≥ threshold → "failed" banner.
6. Otherwise → "reconnecting" banner.

### Store initialisation

`connection-ux.svelte.ts` creates its store eagerly at module load in the browser (not lazily inside a component). This is intentional: the `onConnectionChange` handler must be registered before any connection events fire. The `window` guard keeps the module importable in the node vitest environment.

### Public selectors / actions

| Function | Description |
|---|---|
| `getReconnectAttempts()` | Attempts since last successful connection |
| `getHasConnected()` | Whether this page load completed at least one socket connection |
| `getIsRebooting()` | Whether a reboot/poweroff is in progress |
| `getSessionExpired()` | Whether the session expired mid-session |
| `markRebooting()` | Flag that a reboot was triggered |
| `markSessionExpired()` | Return to sign-in with the session-expired notice; a successful login clears it |
| `retryConnection()` | Reset attempt counter and nudge the transport |

---

## Connection-ready gate and BootShell

**Files:**
- `apps/frontend/src/lib/rpc/subscriptions.svelte.ts` (`getConnectionReady`)
- `apps/frontend/src/lib/components/custom/BootShell.svelte`

### The gate

`connectionReadyState` is a one-way latch in `subscriptions.svelte.ts`. It becomes `true` when either:

- `handleConnectionChange` receives `"connected"`, or
- `handleMessage` processes any inbound message.

It never reverts to `false`. The latch is event-driven with no timeout — a remote first-connect is legitimately slow and must never be failed by a clock.

```ts
// In handleConnectionChange:
if (state === "connected") {
  if (!connectionReadyState) connectionReadyState = true;
  // ...
}

// In handleMessage:
if (!connectionReadyState) connectionReadyState = true;
```

### BootShell

`BootShell.svelte` is a purely presentational overlay rendered immediately on page load. It shows a spinning ring and "Connecting to device…" copy. `App.svelte` dismisses it the instant `getConnectionReady()` becomes `true`.

The copy is a literal string (not i18n) because the component renders before the locale bundle loads.

The component respects `prefers-reduced-motion`: the spinning animation is replaced with a fade when the user has requested reduced motion.

---

## Half-open detection

**Files:**
- `apps/frontend/src/lib/rpc/heartbeat.ts` — staleness core
- `apps/frontend/src/lib/rpc/half-open.ts` — force-close decision
- `apps/frontend/src/lib/rpc/client.ts` — wiring

A WebSocket can go half-open: the socket still reports `OPEN` but the peer is gone and no `close`/`error` ever fires. The keepalive interval in `client.ts` detects this and forces a reconnect.

### Heartbeat tracker

`createHeartbeatTracker()` returns a minimal state holder with three methods:

| Method | Description |
|---|---|
| `recordTraffic(now)` | Record that inbound traffic was observed at `now` ms |
| `isStale(now, threshold?)` | `true` if `now - lastSeenAt > threshold` (default 15 000 ms) |
| `getLastSeenAt()` | The timestamp of the last recorded traffic |

`HEARTBEAT_THRESHOLD_MS = 15000` — approximately 3 missed 5 s server pings.

Every inbound frame (any message, including server pings) calls `heartbeatTracker.recordTraffic(Date.now())` in `client.ts:handleMessage`. This keeps the tracker fresh as long as the connection is alive.

### shouldForceCloseHalfOpen

```ts
shouldForceCloseHalfOpen(tracker, now, socket?.readyState)
```

Returns `true` only when:
- The socket's `readyState` is `OPEN` (1), AND
- `tracker.isStale(now)` is `true`

A socket that is already `CONNECTING`, `CLOSING`, or `CLOSED` is not force-closed — it is already owned by the reconnect path, and closing it again would race the re-auth/hydrate sequence.

### Wiring in client.ts

The keepalive interval fires every 10 s. On each tick:

1. Call `shouldForceCloseHalfOpen(heartbeatTracker, Date.now(), socket?.readyState)`.
2. If `true`: log a warning, call `socket.close()`. The `onclose` handler fires, which calls `handleReconnect()` — the normal infinite-retry path takes over.
3. If `false`: send a `keepalive` ping to the server.

### Server ping handling

The server sends `{ ping: { t: <timestamp_ms> } }` frames. `parseServerPing(value)` validates the payload (must be `{ t: positive integer }`). On a valid ping, `client.ts` responds with `sendLegacy("pong", true)` and returns early — the ping is not forwarded to message handlers. The inbound ping frame itself already called `recordTraffic`, so the heartbeat tracker is updated regardless.

---

## Per-type sequence guard

**File:** `apps/frontend/src/lib/rpc/seq-guard.ts`

The backend tags broadcast messages with a top-level `seq` number. `client.ts` lifts `seq` out of the envelope and forwards it alongside each `type → data` pair to message handlers. `subscriptions.svelte.ts` uses a `SeqTracker` to drop out-of-order or duplicate frames before applying them to state.

### Rules

- Accept if `incomingSeq > lastSeen` (gaps are fine — monotonic-greater, not strictly +1).
- Drop if `incomingSeq <= lastSeen` (stale or duplicate).
- Messages without `seq` bypass the guard entirely (backward-additive).
- On reconnect, `seqTracker.resetOnReconnect()` clears all `lastSeen` values so a restarted server whose sequence resets to 0 is accepted cleanly.

The tracker is per-type (`Map<string, number>`), never a global counter. A slow `modems` broadcast does not affect the `sensors` sequence.

`seqTracker.advance(type, seq)` is called after applying a message, not before, so the `lastSeen` only advances on messages that were actually processed.

---

## Authoritative modem-roster merge

**File:** `apps/frontend/src/lib/rpc/modem-list-merge.ts`

The backend includes every current modem id in each modem roster frame. The key
set is therefore authoritative: an id omitted by the next frame is removed from
frontend state. Each included value, however, has one of two distinct contracts:

| Entry shape | Runtime marker | Omission means | Frontend action |
|---|---|---|---|
| Full descriptor | Own `ifname`, `name`, and `network_type` fields | The optional field was retracted | Replace the prior descriptor |
| Status-only | None of those descriptor fields | The field was not restated | Merge onto the prior descriptor |

This distinction is required for both correctness directions. Replacing a
status-only entry would discard identity, configuration, and capability fields
that the producer intentionally did not resend. Merging a full descriptor over
its predecessor would preserve fields the device intentionally withdrew. The
latter caused successful SIM unlocks to leave the modem row locked: the targeted
full descriptor correctly omitted `sim_lock`, but the old field survived the
spread until a page reload.

Network-scan generations are fenced across both shapes. If a late payload carries
an older `network_scan.generation`, `mergeModemList` retains the newer lifecycle
marker and `available_networks` while accepting the payload's unrelated fields.
That guard is independent of the per-event sequence tracker because scan results
can cross the separate `status` and `modems` event domains.

`subscriptions.svelte.ts` remains the sole push consumer and re-exports
`mergeModemList`; the pure merge lives outside that rune store so the two shape
contracts can be tested directly.

---

## Status-domain OS-operation transient layer

The `async-operation.svelte.ts` module provides a keyed transient state machine for OS-mutating commands that are fire-and-forget (the device reports back asynchronously via broadcast) or synchronous (the RPC returns the real result).

### Problem it solves

Before this layer, each OS-control dialog hand-rolled its own `$effect` that watched the incoming broadcast to clear its own spinner or auto-close the dialog. This caused:
- **Clobber**: a periodic `status` broadcast would reset the spinner mid-operation
- **Auto-close**: dialogs would close before the operation was confirmed
- **Silent failures**: `{success:false}` responses from `SystemHelper` wrappers were discarded

### Architecture

- **Pure core** (`asyncOpCore`): rune-free functions (`begin`, `confirm`, `fail`, `timeout`, `sweep`) testable under plain vitest
- **Reactive layer**: lazy singleton with `$effect.root` self-sweep (1s interval) for TTL/linger decay
- **`osCommand()`**: the single dispatch helper — re-entry guard, begin an attempt, await RPC, classify result, attempt-guarded failure/confirmation, single toast path

Each begin creates a unique attempt identity, even for the same resource and
target. RPC settlement checks that identity and the captured store before changing
state; uncorrelated authoritative broadcasts confirm or fail the current entry by
resource key, while tagged Ethernet role frames must match the request's `op`.
Reconnect clearing invalidates the old attempt, retry begins a new
one, and store recreation invalidates the captured owner. Superseded calls retain
their raw result, `onResult` callback and failure toast, subject to the existing
`isCurrent` and `silent` options. A caller that rebinds and resends inside `rpc`
passes the resend's key to the `handoff` argument first; the attempt moves to
that key, so settlement and the surface's pending state follow the resend. If
this call no longer owns its attempt, or a different key is already pending (such
as another client's transition), the other operation is left intact: `handoff`
returns false, nothing is resent, and the first refusal stands.
The current attempt must also still be pending: an already confirmed, failed or
timed-out attempt keeps its settled outcome and is not resent. `osCommand`
also leaves its existing terminal feedback in place instead of delivering the
abandoned retry's earlier refusal through classification or `onResult`.
Every pending Wi-Fi mode echo replaces RPC attempt ownership, including an
equal-target echo. Ownership is the attempt's unique identity; equality of keys
or targets cannot transfer it. The local-marker machinery is removed.

All RPC mode refusals before pending are private to their requester, including
station busy probes and the transaction's other preflight exits. Their existing
unsequenced mode-error frames are consumed at the RPC receive boundary; only the
correlated RPC result settles its own attempt. Broadcast mode terminals use the
existing sequenced envelope and settle every observer regardless of error reason.
The DEVICE_BUSY locality filter is deleted. A reconnect-cleared idle entry can be
recreated by its terminal without reopening an already terminal attempt.
Configure retains its distinct asynchronous terminal handling. No new wire,
status or attachment field is introduced.

RPC callers must classify and settle inside `osCommand`, rather than confirm,
fail or clear a resource key after awaiting it. An ok classification with
`clear: true` releases only the captured attempt, taking precedence over
`confirmOnResolve`, without a toast or a confirmed phase. Ingest, Bluetooth,
add-on and kiosk inline refusals use this path; their existing feedback and raw
results remain independent of settlement ownership. Live input switching uses
the helper's success/refusal classification and `confirmOnResolve`; `failMessage`
receives the resolved result (or `undefined` on a throw) for localized source-lost
feedback. The component regressions expire A, dispatch B and resolve A, asserting
that B remains pending.

A failure toast keeps sonner's default lifetime. A caller whose next attempt
supersedes its refusal passes `onFailureToast` to receive that toast's id and
dismisses it when it dispatches that attempt. Hotspot Start does this per radio
op key, so a successful retry never sits under that radio's earlier refusal
toast, and another radio's Start leaves it alone; other callers are unchanged.

An untagged same-target Ethernet pending echo preserves the current attempt,
result owner and deadline under #466. An actual replacement requires a new
begin: for the same target, an untagged terminal followed by an external untagged
pending frame establishes it.

### Phase lifecycle

```
idle → pending → confirmed
              ↘ failed
              ↘ timed_out (TTL lapsed, renders "Still working / Retry")
```

Terminal phases linger `ASYNC_OP_TERMINAL_LINGER_MS` (4s) then decay to `idle`.

### When to use

- Status-domain OS commands: WiFi connect/disconnect/forget/scan, mode switch, modem scan/configure, SIM PIN/PUK, hotspot start/stop/configure, SSH, software-update START
- G4 status fields (`ssh`, `wifi`, `modems`, …) that cannot use dirty-registry

### When NOT to use

- Config-field writes → `field-sync-state.svelte.ts`
- Streaming start/stop → `streaming-optimism.svelte.ts`
- Netif enable/disable → dirty-registry/BondToggle
- Power/reboot → direct raw-rpc (device going down IS the success signal)

## Pending Ethernet role echoes

Ethernet netif rows optionally advertise `ethRoleOp: true`. Only after that
advertisement on the current connection does Save generate a fresh
128-bit ID with `crypto.getRandomValues()`, encode the 16 bytes as exactly
32 lowercase hexadecimal characters, and send `{ name, role, op }`,
recording the same request
as its async-operation target. Support is replaced from each complete netif
frame, cleared on connection changes and reset, and never inferred from cached
row fields. An older backend therefore receives exactly `{ name, role }`, which
its strict input schema accepts. ID generation works on plain-HTTP LAN origins.
A cached older frontend ignores the additive
fields from a newer backend. No mutation is probed or retried for negotiation;
`eth_role` remains outside the remote relay allowlist.

The shared request and outcome schemas allow only 16 through 64 ASCII URL-safe
characters (`A-Z`, `a-z`, `0-9`, `_`, `-`) for a supplied ID. This bounds both
directions and rejects oversized or malformed IDs before a role mutation starts.

A tagged `eth_role` frame is consumed only when its `op` exactly matches the
current request target. Its pending echo preserves the attempt and deadline;
its terminal confirms or fails that attempt. Another client's tagged frames
cannot start, restart or settle a local operation, including after it settles or
times out. Applied port state still comes from netif broadcasts.

An untagged frame retains the existing #466 behavior: a pending echo preserves
an already-pending operation when its target role is undefined or matches,
including a request target carrying an `op`. A different role replaces the
target; when no operation is pending, the frame starts one. Untagged terminal
frames confirm or fail the current operation. `osCommand` retains #499's
attempt-guarded RPC settlement and independent `isCurrent` result ownership.
`eth-role-ingestion.test.ts` covers both protocols, overlapping clients, direct
terminals, original deadlines and late RPC results. The dialog and capability
tests cover fresh IDs, legacy dispatch, omitted support and reconnect downgrade.
