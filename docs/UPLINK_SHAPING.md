# Streaming-first uplink shaping

Status: **[PARTIAL]** — backend controller and kernel-netns proof exist; the image-owned
`ceralive-share.service` teardown backstop and physical saturation drill remain separate
deployment/hardware work.

## Contract

`apps/backend/src/modules/network/uplink-shaper/` consumes the uplink set produced by
`uplink-steering` in normal operation. It has two edge-driven states:

- **idle** — a reserved root `fq_codel` supplies fair queuing and no rate ceiling;
- **streaming** — a two-band `prio` root maps ordinary locally-originated traffic to
  the first tc band (the design's zero-indexed band 0) and a `fw` filter maps only
  `CLIENT_FLOW`-marked traffic to the second tc band. The first band has an
  `fq_codel` child and no rate, ceil, police, or bandwidth token. The client child is
  CAKE with a bandwidth cap when `sch_cake` accepts the generated child qdisc, else
  HTB `rate == ceil` with an `fq_codel` leaf.

If steering refuses a `mark_collision`, its routes, rules, marks and NAT are
unchanged. Shaping uses the already validated client zones and keeps coverage
on addressed, supported uplinks, including an uplink that health would omit
from a new steering plan but the kernel can still use. A separate IPv4 nftables
table selects `ca00:2` by **queue priority**, not by a packet or conntrack mark.
It only runs in `forward`, after routing, and matches the zone ingress, its
source CIDR, and a shaped egress. This covers both unmarked NetworkManager
fallback traffic and clients still using the old steering plan. No local
stream enters the forwarding hook, and replies do not match the ingress and
source checks. Once in use, the fallback stays for the rest of a live stream:
resumed steering assigns marks to new connections, not to established
unmarked flows. The shaper refreshes the fallback from validated inputs and
withdraws it on idle (including an idle restart with topology pending), when
all client zones are off, or on shutdown. A restart that adopts a live stream
leaves the inherited classifier in place while topology is pending.
Once steering has reported a clash, the shaper can recheck the settled
colliders independently of an unrelated USB identity hold; it does not plan
routes or bypass that hold for a non-clashing set.

The runtime publishes `uplink-shaper`. An available state states `mode` and the
realized `algorithm` (`cake` or `htb-fq_codel`). A failed inventory/apply publishes
`shaper_unavailable` with `priorityDegraded: true`; hotspot/shared-LAN forwarding
continues, honestly unshaped. This failure path never disables todo 9's steering/NAT.

## Adaptive cap

All policy constants live in `SHAPER_CONFIG`. A stream edge starts every shared
uplink at the conservative bootstrap cap before considering a sample. At each 5 s
tick, fresh clean telemetry raises the cap additively; RTT inflation, NAK growth, or
sustained client-qdisc backlog reduces it by 0.7. The result is clamped between the
floor and ceiling. Stale telemetry holds the last cap. The stream-stop edge applies
idle/no-ceiling state even though link telemetry disappears at that same boundary.

`bitrate_bps` remains an observation of current throughput and is deliberately not
treated as a capacity estimate.

## Ownership and recovery

Before the first mutation, every target root is inventoried. The controller may take
over only kernel defaults (`mq`, `fq_codel`, `noqueue`, `pfifo_fast`) or its own
reserved `ca00:` handle. A foreign custom qdisc yields `foreign_qdisc` with zero tc
mutations. The prior default is recorded per interface; removing an interface from
the steering-owned set or stopping the module restores it. Backend restart recovery
recognizes `ca00:` as already owned and uses `replace`. The recorded default is
persisted at `/run/ceralive/uplink-shaper-roots.json`, so backend restart and the
future systemd ExecStop backstop share one restoration input rather than relying
on process memory.
An exact missing-device receipt during restoration retires the record because
the kernel destroyed that root with its netdev. A kernel refusal to switch kinds
at the same handle triggers a retry only when the current root is the owned
opposite mode (`prio` or `fq_codel`); deletion names that handle explicitly.

Ownership JSON is read through the shared bounded anchored/nonblocking strict
boundary. Duplicate members, malformed records and non-regular files refuse before
tc effects. A failed read is not cached as a loaded inventory: a later apply or
teardown must re-read it rather than use an empty/default ownership map. This is
host effect-port proof; the image's independent ExecStop parser is not qualified
or changed by these backend tests.

The image's `ceralive-share.service` ExecStop script is the systemd-owned crash/power
backstop and is intentionally not authored in this repository.

## Verification

- Pure golden snapshots cover CAKE, HTB fallback, streaming, and idle command plans.
- Table tests cover AIMD clamps, congestion inputs, starvation resistance, and stale hold.
- Ownership tests cover all recognized defaults, module-owned restart recovery,
  foreign-root refusal, fallback, and restoration order.
- `uplink-shaper-netns.test.ts` issues the generated nft/tc commands under
  `unshare -rn`. Both steered clients and unmarked clients behind the ordinary
  NAT fallback increment the capped leaf. Local traffic and traffic from
  outside the client's source prefix in the fallback case miss that leaf.
  The lifecycle fixture also uses real `tc` and `nft`: unplugging an uplink
  updates the classifier, Stop removes the cap, hotspot-off restores the roots,
  and an idle restart withdraws an inherited classifier while readiness is pending.
- Same `CERALIVE_NETNS_ISOLATED` gate as `uplink-steering-netns.test.ts` (see
  `docs/UPLINK_STEERING.md` → Verification) — it skips inside the bundled `Unit
  tests (bun)` step and runs in the shared dedicated `netns-semantics` CI step
  instead.

The outstanding hardware gate is a shaped-vs-unshaped live-stream saturation run on
a real shared uplink. Automated netns evidence is not hardware evidence.
