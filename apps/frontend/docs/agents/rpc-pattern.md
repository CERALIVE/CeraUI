<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## RPC PATTERN

Hotspot Start reserves a fresh UUID before each send and matches the delayed
`wifi.hotspot.start` refusal by UUID, device and link epoch. Only the initiating
dialog can apply it. A frame can precede the accepted reply or follow it.
A failed reply keeps the correlated refusal its frame delivered first, even
after a row-token rotation. The UUID is random correlation data, never a radio
token, and is a recorded deviation from plan todo 24 described in the
[protocol contract](../../../../docs/WIFI-INCARNATION-PROTOCOL.md).
Authoritative Wi-Fi status still confirms Start and Stop, including on older
backends that omit the echo. See the [binding contract](../../../../docs/HOTSPOT-DRAFT-BINDING.md).

A refused support-bundle preview keeps the constant `READ_FAILED` message and
adds the envelope's optional `stage` (a closed `logBundleFailureReasonSchema`
value). `RpcError` validates it against that schema when it is constructed, so
any other wire value becomes `undefined` and never reaches an error log; the
System Logs sharing flow reads only that closed value.

Update actions retain the RPC envelope's optional `retryable` and distinct
`UPDATE_ORCHESTRATOR_INITIALIZING` code before `osCommand` consumes a rejection.
The existing Updates refusal band resolves that code to translated initialising/
retry-shortly copy in all ten catalogs; unknown codes stay generic. Only that
pre-effect envelope, a `{ success: false }` answer, or a call the client never
sent (`NotSentError`, `lib/rpc/rpc-error.ts`) is "Not started". A lost
reply and an `INTERNAL_ERROR`/`VALIDATION_ERROR` the handler raised render
"Outcome not confirmed" until the device's own state settles it; the machine
and its evidence rules are
[the update-action outcome contract](an-update-action-outcome-is-decided-by-evidence.md).
This changes neither persisted recovery data nor OS-stage reasons.

`LiveSourceSwitch` uses `active_encode.switch_targets` when present, including
synthetic legs; two distinct roster members form a switchable pair. Empty is authoritative,
absent retains the old two-capture gate. Each has its own localized notice, so unknown
does not read as explicitly unsupported. Discovery's virtual rows remain excluded.
Synthetic labels use the translated Test Pattern name plus the session's opaque id;
neither availability nor a display label is read from the producer target.
`deriveLiveSourceState` recognizes active session targets without fabricating a source.
See [LIVE-SESSION-SWITCHING](../../../../docs/LIVE-SESSION-SWITCHING.md) for U6/release limits.

### Uplink-health state [EXISTS]

`subscriptions.svelte.ts` is the sole consumer of the backend's `uplinks` push.
`getUplinks()` exposes the replace-whole `UplinksMessage`; `resetState()` clears it.
Do not add a second socket consumer or infer health from modem signal/netif fields.
Live reads `getLiveUplinkEvidence()` for current-socket health delivery and sender
appearance order. A later push for another uplink does not advance the receipt
of an unchanged observation. Sharing continues to read the unfiltered snapshot.

### AN UPLINK ROW NAMES A DEVICE, ABOVE THE KERNEL NAME IT ANSWERS TO [EXISTS]

`SharingSection`'s uplink row leads with the device's own name and demotes the
interface name to a muted mono line beneath it, carried by the additive-optional
`UplinkRowView.displayName` (`sharing-section-view.ts`, threaded straight off
the wire record). Testids: `sharing-uplink-name-<iface>` /
`sharing-uplink-iface-<iface>`.

- **THE IFNAME IS NOT GARBLED, so it is demoted rather than replaced.**
  `wwu1u4u4i4` is the real predictable kernel name of the Quectel RM530N-GL's
  QMI netdev (`ww` + USB path `u1u4u4` + interface `i4`), and it is what every
  diagnostic on the device — `mmcli`, `ip`, the modem row's own `ifname` — will
  name back at an operator. Hiding it would trade one unreadable row for an
  unjoinable one.
- **ABSENT RENDERS EXACTLY AS BEFORE.** No name ⇒ the single mono `iface` line
  this row has always had, in the same size and weight. A device the backend
  could not name is the honest common case (a PCIe modem, a plain wired port, a
  backend that predates the field), so absence must cost nothing — a placeholder
  or a raw-id stand-in would be the fabrication the wire contract forbids.
- **The kind label is UNCHANGED and still stated.** The name says which device;
  the kind says what class it is. A named row keeps both.
- **The row is still keyed on `iface`.** Two units of one SKU legitimately
  render the same name, and only the interface tells them apart.

Coverage: `SharingSection.test.ts` → "an uplink is a DEVICE, keyed on its
interface" (the name/mono split, the byte-identical bare fallback, the twin-SKU
keying rule, and the kind still on screen). Device half:
[an uplink's kind comes from the device](../../../backend/docs/agents/broadcast-events.md#and-an-uplinks-kind-comes-from-the-device-not-from-its-name-exists).

### Sharing-coexistence verdict [EXISTS]

`getSharingDiag()` exposes the backend's read-only `sharing_diag` push — the
tri-state verdict on whether NetworkManager's shared-mode NAT floor and CeraUI's
own per-uplink NAT still coexist. Four rules:

- **It is REPLACED wholesale, never merged.** Every check is an EXPLICIT
  `ok | degraded | unknown`, so a field-preserving merge would re-create exactly
  the raise-but-never-lower latch those explicit values exist to prevent.
- **`undefined` means no snapshot has arrived**, which is distinct from a
  delivered payload whose checks read `unknown`. Never render absence as a clean
  bill.
- **`degraded` is never a failure.** Nothing on this signal gates a stream, an
  interface or a control — it is an honest amber verdict about a coexistence
  contract, and the reasons are wire-stable tokens that must be resolved to keyed
  copy at a render site, never printed raw.
- **A `firewall_backend_unpinned` reading is EXPECTED on a pre-pin image**, not a
  finding: the `firewall-backend=nftables` pin ships image-side.

The rendered Internet-Sharing surface that consumes it is a separate change; the
store slot, the ingestion case and its tests are all this one ships.

```ts
import { rpc, rpcClient } from '$lib/rpc';
await rpc.streaming.start(config);          // typed via TypedRPC in client.ts
await rpc.streaming.setConfig(fields);      // persist config without starting stream (Task 19)
rpcClient.onMessage((type, data) => { });   // raw push events
```

New procedures: add to `@ceraui/rpc` schemas first, then extend `TypedRPC` in `client.ts`.
