<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## NETWORK VIEW STRUCTURE [EXISTS]

For devices sending `netif.sampledAt`, the HUD compares the device's counter
sample per interface, not the traffic volume. A new sample refreshes an idle
row. Replaying one does not. Two missed five-second polls plus a second of
slack mark the reading stale. Disconnect and older-device rules are unchanged.

The destination uses a compact card/row rhythm. Ethernet states bond membership
once, in `BondToggle`, rather than repeating it as Connected/Off beside the IP.
`NetworkView` still applies the shared marker-plus-modem-claim handover before
passing `wiredEntries` into `EthernetSection`; there is no second component-local
filter. A consolidated `usb_modem_net` interface keeps its name and address in
the owning Cellular row's mounted Details body (`modem-net-interface`). The
default mock scenario now supplies the same marker as production. Every disabled
dongle-control reason remains inline, including on the touch kiosk.

At the wide desktop breakpoint (`lg`, 1024 px and up), `NavigationRenderer.svelte`
uses 48 px of bottom padding instead of 96 px only on Network in the default
LCD layout. All seven sections keep their spacing. Touch mode, e-ink, mono,
the mobile dock and the install banner keep their usual clearance.

Each Wi-Fi row has one Details disclosure. The interface name is always
inside it. A reported capability block follows as a static section, including
the country action when applicable. Each radio opens independently.

The Network destination deliberately separates operator identity from transient
enumeration detail. `WifiSection.svelte` derives one `modeView` per radio and
uses it for the row badge, status line, hotspot setup, and mode popover; the
station/hotspot/hybrid identity is therefore stated once beside the radio name,
while mode selection and capability details remain available on request. A
station or hybrid radio retains its connection and bond actions; an exclusive
hotspot radio does not. The pushed Wi-Fi row's `observed_mode` takes precedence
over cached `getAdapterModes` mode in either direction. It does not change the
pull's offered choices or the physical `mode` used for bonding. An explicit
`null` withholds the mode badge and selector choice until the device can verify
the mode; an omitted field preserves older-device behavior, where a visible AP
outranks a cached Station. During a local mode change the initiating control
keeps its prior mode from `WifiModeRequest.from`. Other clients can use the
adapter row's `leaving` witness even if they missed the pending event and never
received `getAdapterModes`. `leaving: null` means the prior mode is unknown.
Older rows without that witness keep the existing fallbacks.

Every Station request needs confirmation, including an unknown mode with a
saved hotspot or a stale AP label on an older device. Station without an AP
or a saved AP preference stays inert when already selected. Enable Hotspot
and the mode picker never own consent together. Dismissing the picker cancels
optional retries, not settlement on the original link.

`wifi-adapter-modes.svelte.ts` invalidates the affected choice before reading
`getAdapterModes` again. Mode and hotspot frames, same-link mutation replies,
radio mode or token changes and expiry feed this rule even when no operation
matches. Authenticated reconnect refreshes the whole offering. A pending or
failed read cannot restore a stale prompt. Only the device's latest answer says
whether Station is saved (no prompt) or Hotspot or Hybrid is saved (ask).

`WifiModeAttempt` lives on the original command key. Only its reply, rejection
or deadline settles admission. Broadcasts advance observed generations. The
first matching start or mode-specific success takes precedence over provisional
failures. A failure inherits the mode of the start it closes. Without a start,
the reducer retains its generation until a compatible reply can identify it.
A later change keeps its lock and result even if it finishes before that reply.
Cleanup failures are public. Busy, missing-device, unsupported, unverified
radio and channel refusals require a matching start and sequenced failure
to become public, in either reply order. For `radio-changed` a matching
publication can identify a missing start until another generation intervenes.
Private refusals survive peer recovery. A pending echo alone is not proof.
The protocol cannot distinguish identical overlapping same-mode attempts.
The 30-second feedback window for an early AP failure starts when the accepted reply
reveals it. A private refusal survives peer activity until expiry or a new
local attempt. The row shows feedback only for its current radio key:
withholding or restoring a token can hide feedback stored under another key.

Known limit: when the device explicitly reports unknown, the fallback is
Station and no AP preference is saved, Station stays inert despite having
no selected marker. This differs from unknown with a saved AP, which asks.

The Wi-Fi row and Hotspot Setup use the same transition lock. Setup remains
readable, but start, stop, save and mode changes are disabled with the existing
localized reason. A terminal event alone does not unlock a row still reporting
a transition; the settled adapter row does.

**THE CREDENTIAL QUESTION HAS TWO WITNESSES [EXISTS].** The label can outlive the
access point it names, so it does not decide alone whether the name and password
are shown before one starts. Choosing Hotspot or Hybrid asks whenever the label
OR the radio's own row says it would start from a station (`startsApFromStation`).
The row says so when it states `mode: "station"` and carries no `hotspot`; a row
that states no `mode` (an older device) is not a witness. The check runs wherever a
start leaves the control: the rung, the inline uplink confirmation, and the one
automatic retry of a change that was sent without the question. The cost is one
extra question on a working hotspot whose legacy row reads
Station, for example after a backend restart until the connection is read, or after
a failed first mode read.

Wi-Fi rows, the Wi-Fi selector, Ethernet rows and Bonded Links use the same
inventory label projection as Live/HUD. Legacy `wlan<N>` labels keep their
numbers. Other non-USB radios fill the free numbers in numeric-aware interface
name order without moving the displayed rows. A USB radio uses the last four
address digits or “Wi-Fi (USB)”. These are display hints, not identities.
The active SSID still names a connected link. Duplicate labels get counters,
not raw names. Network and Hotspot Setup show the actual interface name in
Details even without a capability report, and an exact Wi-Fi roster claim
keeps a radio with an unusual name out of Ethernet. Cellular inventory still
leads with the hardware name (owner decision
2026-11-23, D1: it keeps the title, and the carrier rides the status line). An
isolated dongle has no hardware name, only its `dongle<N>` slot token, so every
surface names it "Router dongle N" (`isolatedDongleLabel`, `link-names.ts`).
Identical bonded modem labels get a distinct port hint or fall back to the ifname.
Modem views keep the visible ifname for correlation when a twin leaves.
The backend's eligibility, including its hotspot exclusion, is independent
of naming.

Sharing and Updates retain the kind on each uplink or probe. Only Wi-Fi
observations use radio labels; if the radio is gone they show “Wi-Fi” and
keep the exact interface in Details. A wired or cellular observation does
not take a new Wi-Fi radio's label just because the ifname was reused.
Sharing Client Zones ignores a saved Shared LAN role for a name held by a
current Wi-Fi station or hotspot. This changes only what the card shows,
not the saved role or the forwarding policy.
Live remembers a fresh link's kind by its sender link ID. For a new link,
exact Wi-Fi inventory outranks the default Ethernet role sent for `eth*` and
`en*` names. A stale row can still show a current modem's carrier and model
without claiming that the modem owns the historical link ID.

**ONE ROW ANATOMY [EXISTS].** Wi-Fi, Cellular and Ethernet rows, an active hotspot
and each Bluetooth device render through `main/network/NetworkRow.svelte`; the
sections pass content into named slots (`heading`, `identity`, `indicator`,
`status`, `bond`, `meta`, `reasons`, `actions`, `details`) and the row owns the
layout (`DESIGN.md` IH-6, TT-6). Five rules carry it, each removing a measured
defect: the dot is anchored to the title's first line (`0.5lh`), so it cannot
strand (Ethernet at ≤ 390 px); the title wraps and the identity pill drops below
it, so it never collapses or truncates (Wi-Fi was 0 px wide at 412 px in English);
the bond switch trails the status line and drops below it, still trailing, when
both do not fit, so all switches share one x; the actions own the last line, and
from 36rem of row width they MOVE in the DOM to the title line, so Tab follows the
reading order at every width (the row's container query decides, and a
zero-height sentinel reports it to the row; a focused action keeps focus across
the move, and focus elsewhere is never pulled in); and the row is a
`data-touch-region`. Every device is listed once with one switch: a modem-claimed
interface leaves Ethernet when it carries `router_cellular`, `usb_modem_net` or
`dongle` (`section-assignment.ts`), and a Cellular row reads and toggles its
interface only through `modemRowEntry`, the same rule, so a stale modem frame
cannot arm a second switch on an unmarked interface that reuses a retired veth's
name. Names wrap across the whole destination, Bonded Links' `LinkBadge` row
included. The shared RTL thumb rule in [`src/app.css`](../../src/app.css)
(`html[dir='rtl'] [data-slot='switch-thumb'][data-state='checked']`) keeps checked
switch thumbs inside their tracks in Arabic. The switch primitive is CLI-managed.
The row hooks `data-net-row`, `data-net-row-title`, `data-net-row-dot`,
`data-net-row-status`, `data-net-row-bond`, `data-net-row-body`,
`data-net-row-actions` and `data-net-row-wide` are what
`tests/e2e/network-row-anatomy.spec.ts` measures.

**AN UNCONFIRMED MODEM CHANGE HAS A WAY OUT, SAVE THE SEVEN CASES THE BACKEND
CONTRACT NAMES [EXISTS].** A `failed` mutation
journal entry refuses every stream start and every change to that modem and
survives a reboot, so its recovery is on this destination and nowhere else.
`MutationBlockNotice.svelte` renders one block in the modem's own `NetworkRow`
(`reasons`), matched by `stable_key` equality alone; a block whose modem is not
listed leads the Cellular card. For display only, the unlisted notice and
confirmation show the USB port with its full controller prefix, or the raw key
if there is no USB port label. `main/network/mutation-recovery.svelte.ts` is
the one owner of the list, the pending action and every answer. Seven rules
are load-bearing.

0. **Keep and Gone are the guaranteed ways out; Check again is optional per
   block.** It is offered only on an entry whose list row says `checkable: true`,
   and hidden, never disabled, otherwise; no other copy names it. The generic
   acknowledgement compares four USB descriptor fields that only a `usb-mode` entry
   stores, so a check offered on any other kind could only ever refuse.
1. **The device's list decides.** Nothing is dropped from the screen on a local
   guess; only a `success: true` reply, or a re-read, removes a block. A failed read
   keeps the last answer, and an older read never overwrites a newer one.
2. **No timer.** The list is a pull with no push behind it. `NetworkView` re-reads it
   on the socket and session edges, the cellular stack finishing, the set of modem
   ports, a stream starting or stopping, a modem/dongle/SIM dialog opening or
   closing, the tab becoming visible, and after every action. While
   `replayComplete` is false the next `netif` push re-reads too, and that stops
   with the replay. A clear made by another browser is therefore learned at the
   next of these, or from the refused action itself.
3. **One press is one call.** `decommissionMutation` accepts `failed` and
   `device-absent-quarantine` for every kind and judges the port itself, so "Gone"
   sends only that and shows its answer. No acknowledgement goes first: its answer
   is to a different question, and a passing one would read as resolved.
4. **An answer ends with its state.** A success is about a settled port, a refusal
   about the block pressed or the state that refusal put it in, and either is dropped
   when the list shows anything else. Only an unanswered action says so then, and a
   reply that comes after its bound is followed by a re-read. `journal_write_failed` is never read as done.
   An absent modem can be kept once it is back or let go; only the check is gone. A
   modem the device can neither read nor prove absent is an ANSWER, not a state
   (`read_failed`): the notice says to unplug it and say it's gone, and every
   action stays live.
5. **Keep covers the returned port.** `recommission-pending` is cleared only by
   `rebaselineMutation`; without it, "gone" would be a new lockout.
6. **The confirmation and the focus outlive the row.** `CellularSection` owns both,
   because the modem can leave its row while either is open. A settled answer
   stays where the block was until the operator leaves Network, and the Start
   refusal's Open Network focuses the first notice (`mutation-block-reveal.ts`).

Coverage: `src/main/NetworkView.mutationBlocks.test.ts`,
`tests/e2e/mutation-block-recovery.spec.ts`, and `stream-start-failure.spec.ts` →
"Open Network lands on the modem change that refused the start".

`EthernetSection.svelte` treats a `shared-lan` port as a client-zone row rather
than an uplink: one combined role/zone pill names what the port is and whether
the zone is serving or starting, while the bond-exclusion reason moves into the
adjacent info popover and remains the toggle's accessible reason. It does not
render the shared port as connected/off uplink state.

`SharingSection.svelte` derives one headline as the card's state authority.
Per-uplink status is muted when it merely repeats that headline; probe details,
subordinate bands, shaping priority, coexistence diagnostics, and the DNS note
are folded into the Diagnostics disclosure, while each uplink's own probe data
stays behind its row disclosure. These structures de-noise transient interface
enumeration churn from operator-visible state without dropping diagnostic facts.

**…AND THE CARD IS QUIET UNTIL SOMETHING IS ACTUALLY SHARED [EXISTS].** With no
client zone — no hotspot, no `shared-lan` port — `SharingSectionView.quiet` is
true and the card renders ONE unframed "Sharing is off" hint row and nothing
else: no uplink health, no client zones, no Diagnostics disclosure, and so
neither the shaping priority nor the DNS limitation line inside it. Four
instruments stacked under "Sharing is off" measure a path no traffic takes and
read as a fault report about a feature nobody switched on. Three rules are
load-bearing. **The card is never hidden** — the hint row is how an operator
discovers sharing exists and it names what to switch on, so this is a quieter
card, not a conditional one. **The predicate is `zones.active`**, the
client-zone presence already on the wire, and NOT `headline.kind ===
"sharing-off"`: headline precedence is a display order that may be reordered,
while "is anything being shared" is a fact about the device — and it needs no
new RPC. **`quiet` gates RENDERING only**; every row, band and instrument stays
derived, so a zone appearing mid-session is the same code path as one present at
first paint. Coverage: `sharing-section-view.test.ts` → "the quiet card",
`SharingSection.test.ts` → "quiet when sharing is off" (which also proves the
full card returns for a hotspot alone and for a shared-LAN port alone), and
`tests/e2e/sharing-surface.spec.ts` → "quiet when sharing is off", whose fixture
must be the wire's INITIAL one because the synthetic client zone is patched into
the device's own `netif` frame.

