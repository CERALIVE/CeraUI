<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## `--conn-timeout-ms 15000` IS UNCONDITIONAL

`buildSrtlaSendArgs` emits `--conn-timeout-ms 15000` on EVERY spawn, with no
option to suppress it. It is not a preference.

The sender is a hard fork of upstream `irlserver/srtla_send`, which ships
`CONN_TIMEOUT = 5` s. CeraLive needs 15 s — the interval the bonding receiver
holds a link open while it keeps echoing keepalives. At 5 s the sender gives up
on a link that is merely mid radio-stall, falsely re-registers, and resets its
congestion window. The fix is deliberately NOT a patched Rust constant (that
would be fork divergence to re-resolve on every upstream sync); the device value
is asserted on the command line instead, through upstream's own flag.

So: do not make it optional, do not let it default, and do not drop it in a
"simplify the args" pass. `buildSrtlaSendArgs_exact_vector_snapshot` (this
package) and the positional-contract test in
`apps/backend/src/tests/srtla-send-bindings-skew.test.ts` both pin it.

The four positionals still lead the vector in their frozen order —
`<listen_port> <srtla_host> <srtla_port> <ips_file>` — and the flag block starts
after them.

### Managed SRTLA receiver pairs [PARTIAL: unreleased sender]

`srtlaHostIpv6` adds `--receiver-ipv6` without changing the positional IPv4
literal, shared port or timeout. The private helper rejects names in pair mode,
scoped or bracketed IPv6 and IPv4-mapped IPv6. No new package pin is required.

The backend negotiates v1 only after a positive `--capabilities-json` probe
for both the pair and the v1 bind map. Only the authenticated control channel's
correlated prepare response supplies a pair. A candidate alone never supplies
IPv6. Before negotiation (including boot before the first slot push), Start
keeps the existing saved destination. Without support on both sides the slot
list is never consulted, and an IPv6-only address change reaches no one. A current withdrawal, invalid advertised
set or explicit denial never authorizes that fallback. A six-second timeout
or unknown command uses the current automatic IPv4. If the sender or map loses
pair support before spawn, rebuild an IPv4-only source list for the confirmed
receiver. Refuse if no such link exists. Source changes reload the same process,
not a new destination; one that lands while the sender is starting is sent once
it runs. A link whose socket times out changes family once per
sender process, and only when its other address has a route.
The selected endpoint pair is not saved in stream preferences.

