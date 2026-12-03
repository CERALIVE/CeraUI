<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## FLOW-STICKY SHARED-CLIENT STEERING [PARTIAL — backend complete; image carrier + board drill pending]

`modules/network/uplink-steering/` is the desired-state controller for hotspot and
Ethernet `shared-lan` client traffic. It owns only `inet ceralive_share`, the
priority-110 namespaced fwmark rules, priority-100 IPv4 source rules selecting
its managed tables, and private route tables 30000–95535. The image's
`inet ceralive_ingest_fw` table (input hook priority -10) is foreign and is
never named by generated rule text. The carrier effects are isolated in
`modules/network/uplink-sharing.ts`: fsynced temp → `nft --check` → atomic rename
→ systemd start/reload, with prior-file reload on failure.

**Only forwarded client-zone traffic is steered or NATed, and only the client band
is ever capped. Preserve physical-identity marks and established flows.**
Everything below is how that is made structural rather than intentional. Wi-Fi
station / hotspot / hybrid transitions run under the permanent-MAC adapter lock
described in EVERY WIFI MUTATION SHARES ONE ADAPTER LOCK.
Ethernet role changes are serialized per port and must not be nested.

**Source-rule ownership is bounded.** `uplink-steering/route-planner.ts` reuses
usable foreign source-routing tables without claiming them. Otherwise it plans
identity-derived managed tables, adding priority-100 source rules only for unique
source addresses; duplicate-address uplinks use separate fwmark tables without an
ambiguous source rule. Stale references to other managed tables are ignored before
checking foreign-table ambiguity. `uplink-steering/route-policy.ts` recognizes
plain priority-100 IPv4 source rules only within the managed table range.
`uplink-steering/route-manager.ts` provisions the planned source/fwmark rules,
removes obsolete managed source rules, restores them on rollback, and removes
owned source rules with retired route support.

**Client provenance is structural.** New-flow selection, conntrack mark restore,
and masquerade all require a positive registered client-zone `iifname`; NAT also
requires the zone prefix and the namespaced conntrack mark. There is no output
hook. A locally-originated packet therefore cannot enter this path even when its
source is inside a client prefix, and a WAN reply never restores the client flow's
mark and recirculates out the WAN.

**Marks are physical-identity keyed.** The high byte `0xca` proves client-zone
provenance, the next 16 bits select the uplink, and the low byte is preserved.
The fixed 10000-bucket verdict map uses largest-remainder apportionment. Reorder,
add/remove, and reweight never change a surviving mark, so established flows keep
their original route while only new flows see the new weights.

Wi-Fi marks use the coherently sampled permanent address bound to the current
registry object, independently of its verified/limited classification key.
An unrelated unreadable witness therefore cannot turn a surviving station's
mark into a `limited:*` or `degraded:*` mark. A registered Wi-Fi radio without
current coherent physical evidence holds the plan pending, including after
an apply, preserving committed routes and flows until evidence returns.
An actual replacement with a newly proven address still retires the old
support. Missing/unregistered Wi-Fi and non-Wi-Fi coverage/deadline handling
retain their existing behavior. The production-graph cases live in
`wifi-steering-readiness.test.ts`.

**Startup readiness preserves recovered sharing.** The first OS netif snapshot
must exist before planning, including when it is empty. A snapshot with no
Wi-Fi candidate needs no Wi-Fi discovery; otherwise a completed Wi-Fi device
refresh must classify every such interface. A device with no active connection
is classified; an active connection needs mode `ap` or `infrastructure`.
Names are candidates, not radio-type evidence: a fresh NM listing excludes
interfaces explicitly typed as non-Wi-Fi and `unknown` devices marked
`unmanaged`. Empty types and other `unknown` devices still wait.
Each discovery clears these exclusions before reading NM, so a pending or failed
listing cannot reuse a previous non-Wi-Fi verdict.
Both radio classifications and non-Wi-Fi exclusions carry the OS parser's
presence epoch. Appearance, disappearance, ifindex changes and observed MAC
changes advance that epoch before publishing the snapshot. Ordinary polls retain
it. A type read captures the topology generation before calling NM; changed
topology discards a stale listing and schedules a fresh read. Per-device awaits
also check the captured interface incarnation before recording classification.
Removed or replaced names cannot inherit either type verdict, and exclusions
are pruned on readiness.
Monitor-only placeholders have no parser identity yet. Their first OS metadata
advances the topology generation while adopting the monitor's lifetime, preserving
its covering bus read and rejecting type reads begun before that publication.
Discovery, the netif parser, readiness and uplink planning share
`isSupportedWifiIfname` in `wifi-interface-creation.ts` (re-exported from
`wifi-concurrent-interface.ts`). The `wl*` compatibility path and cfg80211
candidate path both exclude positively identified tool-created Wi-Fi. The
separate `isWifiPhyWitnessIfname` is for identity sampling only. A tool-created
`wl*` can affect identity without holding readiness or becoming an uplink.
Virtual `clap-*` AP legs are client zones only through a registered Hybrid
binding whose stamped leg and parent incarnations still match the netdevs
holding those names (`getRegisteredHybridBinding`). Reserved but unbound names remain excluded from
bonding and do not create a zone. Bound legs do not require station
classification. A snapshot with no client zone yields an empty plan. After
each asynchronous route-planning step the planner re-reads the netif snapshot
and re-derives every planned zone (name and prefix) and planned uplink
(identity, mark, Wi-Fi registration, source address and subnet) with the
uplink health read when the plan started. A planned zone or uplink that no
longer matches, including the last zone disappearing, returns
`{ pending: true, netifReady: true, reason: "replaced" }` instead of the old
plan. A health change, a newly appearing zone or uplink, and any other name do
not: their notification marks the coordinator dirty, so the plan applies and
announces first and one more read follows, as on main. After the last planning
step the planner checks once that every planned zone and uplink is still the
netdev captured before planning (`captureInterface` in
`network/interface-effect.ts`), with its address, netmask and role. A built
plan remembers those netdevs. When one is replaced while the plan applies, the
coordinator schedules one reread after 100 ms
(`UPLINK_STEERING_RETRY_DELAYS_MS[0]`), and that reread re-applies the plan
even when it is identical, because the kernel removed the old netdev's routes
with it. Uplink health records a probe, and the gateway election installs a
default route, only for the netdev the probe was issued on. When a netdev
retires, uplink health remembers the sender telemetry ingestion current at that
moment (its `lastReadMs` stamp). That ingestion and earlier ones are not
replayed for the name: the link is probed actively until a different ingestion
arrives. Ingestions are told apart by identity, never by comparing clock
values, so a stepped wall clock cannot make an older one look newer; a later
ingestion that repeats the same stamp is also probed.
A failed nmcli listing, skipped device, per-device read error or `unknown` mode
leaves readiness pending. This check precedes the empty-client-zone branch.
Pending performs no apply, availability publication, retry, failure-backoff
update or pending-route cleanup, and returns immediately to the boot ladder.
One scheduled reconcile runs 15 seconds after the first pending result with an
OS snapshot. At that deadline the coordinator permanently bypasses zone
readiness, warning once if classification is still pending. If no client zone
is known then, recovered sharing is torn down. No bypass can apply before the
first OS snapshot.

**Publication precedes identity consumption.** New interface names wait up to
2 seconds for a committed USB scan covering the entire parsed interface set.
A completed read covers a name even when it has no USB descriptor. A superseded
scan is requested again within that bound; cadence scans join the in-flight
producer scan. Older OS refreshes cannot overwrite a newer snapshot.
`usbNetScanCovers(ifname)` and `identityDeadlineExpired(ifname)` in
`router-cellular-scan.ts` are the shared predicates for identity consumers.
The single identity deadline starts when a name first enters a published netif
snapshot and expires after 15 monotonic seconds (`getms`, backed by
`process.hrtime`), with one fallback warning per name. Wall-clock corrections
cannot expire it early or revoke an expired deadline.
WAN bond admission separately holds weak USB identities and failed bus
classifications while any physical bond exclusion is saved. That preference does not change this
shared-client steering fallback.
Before the first apply, any eligible uncovered non-Wi-Fi uplink holds the whole
plan pending; after an apply, only uncovered candidates are omitted. A covering
scan commit requests reconciliation immediately, including serial-only or
physical-port changes, so the next plan uses the physical identity.
Shaping also leaves its current state intact while steering readiness is pending.

**The emitted nft syntax targets Debian bookworm's nftables 1.0.6.** A set
expression may read only one runtime mark when applying a bitwise OR, so save and
restore lift the known uplink value into a literal per-uplink statement; combining
`meta mark` and `ct mark` dynamically is forbidden even though newer nftables parses
it. Whole-table replacement is `add table` then `delete table`, never the newer
`destroy table`. Both rules are production compatibility constraints, not CI
workarounds; the packet low byte and conntrack high 24 bits remain byte-identical.

**A hard-down is three phases:** publish a transition ruleset excluding the mark
from new-flow selection while retaining its NAT/route support → delete conntrack
entries carrying exactly that mark → remove route support and publish the final
ruleset. The transient `uplink-flows-reset {iface,linkId}` follows successful
route removal and is never hydrated. `uplink-steering` is persistent and carries
the shared `@ceraui/rpc` typed availability/refusal state.

The coordinator is single-flight, re-reads the latest model before every apply,
skips byte-identical state, and retries a newly failing state at 100/500 ms.
After those retries fail, identical desired states leave the unavailable status
untouched and skip apply for 5 seconds. Each later failed apply doubles that delay
up to 60 seconds, with one apply per window. A different desired state or success
clears the backoff. On process restart,
`uplink-steering/route-manager.ts` inventories its priority-110 rules and
priority-100 managed-table source rules, including source-only crash remnants.
It publishes the latest model first, then flushes and removes stale support.
`uplink-steering/applier.ts` protects desired support by mark/table and retains
cleanup work separately for each source address and priority. Any overlap, mark
collision, foreign priority owner, missing route, nft failure, or rollback failure is fail-soft and surfaces
`steering_unavailable`; it never blocks the already-bound WS server.

Keep committed steering through stale-route cleanup failures: sharing, provisioned
support and the forwarding step stay intact. The applier retains pending
retirements and warns once per distinct failure; the coordinator alone retries
them after successful, unchanged, or backoff-skipped reconciles. Readiness-pending
reconciles do not retry cleanup. A pending
mark/table pair desired again by a successfully applied state is discarded without
a flush. The cleanup
snapshot advances only after forwarding succeeds and apply returns normally; a
failed activation cannot discard pending work. If the previous plan has lost
netdev authority, the applier publishes the validated next plan before retiring
the stale support; a cleanup failure cannot roll back routes or rules for the
survivors. This also applies if a cleanup refusal arrives after the previous
plan lost authority during the drain but the next plan still holds. If the next
plan loses authority during that cleanup, the applier withdraws its ruleset and
requests a reread. If queued cleanup detects lost authority in the committed
plan, it reloads only the still-current zones and uplinks before the coordinator
rereads, without reprovisioning routes or rolling back to the stale rules.
Before commit, a failed transition restores removed support
and reloads the previous ruleset when the previous interface snapshot still
holds, and reloads an empty ruleset otherwise; new routes are rolled back after
that.

Interface-backed effects carry the snapshot through I/O preparation to the final
kernel command or publication. The check combines the observed sysfs incarnation
and topology epoch with the source address and live zone or uplink authority.
A detected replacement withholds readiness, schedules one reread 100 ms later,
outside the current drain, and starts settling. Notifications while that reread
is pending coalesce into it. A notification during any read or apply marks the
state dirty, so exactly one more read follows the current pass; a burst still
gives one. While settling, a committed pass that was marked dirty publishes
nothing. The first committed pass that finishes without a notification
publishes ready once and ends settling, so the status adapter
(`uplink-steering/status.ts`) turns available only then. Outside settling
every committed pass publishes ready, as on main. An invalidated result
schedules another bounded attempt. After a failed check, rollback sends no
route or rule command for that check: each provisioned route rolls back under
its own netdev and authority, so an unchanged sibling's rollback completes. A
refused rollback raises `UnrolledRouteEffects`
(`uplink-steering/route-table-ownership.ts`), an `InterfaceReplacedError` that
carries the receipt of what the attempt actually wrote. The applier keeps those
receipts, and the cleanup after the next successful apply retires each one
unless that state owns its mark and table. Retirement deletes a rule the
attempt created only while it is still present, and the attempt's table route
only while the table still holds exactly that route and the netdev it names is
the one it was written through. It never flushes a table or deletes what the
attempt did not write, and it restores nothing. Support recovered from an
earlier process is still removed by mark and table, including a managed-table
flush, as on main. Removal, rollback and temporary-file cleanup errors never
replace the typed replacement signal: rollback errors are aggregated with it,
and a failed removal of a staged ruleset is logged. Stable links retain the
existing order: apply, ready, cleanup.
A replacement between the last check and the kernel dispatch remains possible;
the next reconcile revalidates and corrects the attempted apply.

The CeraUI half is complete and kernel-netns tested. It cannot activate on a fleet
image until image-building todo 12 ships `ceralive-share.service`, its teardown
script, nftables/conntrack packages, and the CeraUI unit ordering. Full contract and
hardware gate: [`../../docs/UPLINK_STEERING.md`](../../../../docs/UPLINK_STEERING.md).

