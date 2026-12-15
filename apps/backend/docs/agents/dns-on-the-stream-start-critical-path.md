<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## DNS ON THE STREAM-START CRITICAL PATH [EXISTS]

For hostnames, `dnsCacheResolve` (`modules/network/dns.ts`) sits INSIDE the per-attempt launch
deadline: `streaming.start` → `session.start` → `updateConfig` → `resolveSrtla`
→ `dnsCacheResolve`, all before the sender spawn and any engine IPC. It is the
only network round-trip CeraUI itself adds to a start.

It runs TWO lookups — a `wellknown.belabox.net` health check (the captive-portal
/ hijacked-DNS gate) and the caller's own query. **They are independent: the
check only GATES whether the answer is trusted, it is never an input to it.**
Awaiting them in series therefore put a second full DNS round-trip on every
stream start for no ordering reason, and on a bad link cost up to
`2 × DNS_TIMEOUT` (4 s) of a 10 s `attemptTimeoutMs` budget — time the engine
start then no longer had, turning a start that would have succeeded into a
deadline-cancelled retry. They now fly concurrently and the call costs
`max(check, query)` instead of `check + query`.

- **The health gate is unchanged.** The caller's answer is used ONLY when the
  well-known name resolved to `DNS_WELLKNOWN_ADDR`. A speculative answer from a
  network that failed the check is discarded unread and the pending answer for
  that lookup key is deleted. Its error is deliberately NOT logged — the serial
  version never issued that query, so logging it would invent a new failure line.
- **Separate `Resolver` instances are REQUIRED, not an optimisation.** A c-ares
  channel's `cancel()` on timeout aborts every pending query on that channel, so
  sharing one would let a timing-out leg kill its sibling mid-flight. `resolveP`
  now always builds its own; the old "reuse the resolver after a successful
  validation" path is gone.
- **An unspecified record type waits for both families.** The A and AAAA queries
  run concurrently on separate resolvers and each owns its timeout. The result
  remains `{addrs, fromCache}` and `addrs` is always every A answer followed by
  every AAAA answer; a missing family contributes nothing, while both live lists
  are retained by `dnsCacheValidate`. This ordering makes `addrs[0]` the IPv4
  preference on a dual-stack host without making an IPv6-only host fail.
- **Every default-record consumer was audited with that contract.** `gateways.ts`
  iterates the complete list (the family race is a separate change);
  `uplink-health/connectivity-target.ts` deliberately takes the A-first first
  element; and the legacy remote relay keeps selecting any cached family but
  passes the literal through `formatUrlHost` before constructing its WebSocket
  URL. The relay is not documented as IPv4-only, so forcing an A lookup there
  would discard a valid IPv6-only endpoint.
- **`setDnsResolverFactoryForTest(factory | null)`** is the test seam (mirrors
  `setIfaceResolverForTest` / the `set*Runner` seams) — a `DnsResolverLike`
  double, no process-wide `mock.module` on `node:dns`.
- **Pending validation is keyed by lookup type.** The untyped cache keeps the
  last validated untyped list in its original order. A reorder alone updates
  the in-memory list and follows the usual disk write throttle. Typed A
  and SRTLA can still use retained IPv4 when only AAAA answered without adding it
  to that list. Typed AAAA uses `aaaa:<name>` and otherwise filters the
  untyped or legacy answer. Changed validated A answers bypass the normal
  write throttle. Without a separate untyped answer, typed A can replace the
  legacy default; any older IPv6 answers remain available to typed AAAA.
- **The same atomic cache file serves both releases.** The bare hostname
  keeps IPv4 when available for the `v2026.11.7` reader. The current writer
  saves the ordered untyped answer and its throttle timestamp under
  `untyped:<name>`, bound to the bare entry's timestamp and addresses by
  `untyped-base:<name>`. Legacy mixed entries are split on load and keep
  their original list under `mixed:<name>`. If rollback replaces the bare
  entry, re-upgrade ignores the mismatched companion and uses the replacement.
  Carried AAAA entries (`ts: 0`) share that same `untyped-base:` record,
  even without an untyped answer. A missing or mismatched base discards
  the copy. A live typed AAAA validation makes the result independent,
  even if the addresses match the copy. IPv6-only entries stay readable
  by older releases.
- **Rollback safety is conditional on a successful atomic write.** A failed
  startup write does not block startup or change the in-memory view. Healthy
  validation retries the startup snapshot even for an unchanged answer,
  unless a normal write can persist the compatible format instead. The retry
  does not flush throttled live changes. Rolling back before the compatible
  write succeeds may still read legacy mixed bytes and select IPv6 even when
  IPv4 is cached. Current SRTLA keeps the hostname on fresh A results and
  only selects a cached A address on failure.
- **Unscoped IPv4 and IPv6 literals skip both queries.** An explicit record type
  that does not match the literal is rejected before DNS. IPv6 literals with a
  zone ID stay on the existing lookup path; they cannot be used in legacy
  remote WebSocket URLs. This does not enable IPv6 streaming.

Do NOT re-serialise these two lookups, and do NOT "simplify" the two resolvers
back into one shared instance.

Coverage: `tests/dns-parallel-resolve.test.ts` (the caller's query is dispatched
before the health check settles, distinct resolver ids per leg, both bad-DNS
branches discard the speculative answer, query-failure falls back, the IPv4
short-circuit, AAAA-first/A-first/one-family outcomes, both-family cache
retention, typed isolation and old entries, literal mismatch, SRTLA A
validation, and IPv6 URL handling at all three consumers). Also see
`dns-cache-rollback.test.ts` and `remote-scoped-endpoint.test.ts`.

