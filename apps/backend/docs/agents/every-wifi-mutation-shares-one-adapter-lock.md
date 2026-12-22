<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## EVERY WIFI MUTATION SHARES ONE ADAPTER LOCK [EXISTS]

`modules/wifi/wifi-adapter-lock.ts` owns the ONLY per-adapter lock-key
derivation in the codebase, and both layers import it: the oRPC procedures
(`runGuarded` in `rpc/procedures/wifi.procedure.ts`) and the hotspot
start/stop/reconfigure transactions (`wifi-hotspot-activation.ts`,
`wifi-hotspot-config.ts`).

**The two layers used to derive their own, and they disagreed.** The RPC layer
keyed on the adapter's registry MAC; `startHotspotForInterface` /
`stopHotspotForInterface` / `wifiHotspotConfig` /
`reconfigureHotspotForRegdomain` keyed on `wifiInterface.ifname`. Those are two
different strings for one radio, so `withDeviceLock` handed both callers the
lock simultaneously and the guard that exists to serialize an NM activation
against a station mutation serialized nothing. `wifiConnectNewProcedure`
compounded it by taking no lock at all — the one mutating procedure that skipped
`runGuarded` entirely.

- **The key is the logical owner.** A verified radio normally uses its normalized
  permanent address. Observed profile ownership resolves limited registry
  aliases and composite persisted owners to the same serialization authority.
  The existing D12 sole-radio exception supplies an owner only when no observed
  ownership resolves it. An admitted operation retains its owner while intent
  changes, so Stop, policy retry and identity transfer cannot use different
  keys for the same operation. Interface names never become lock authorities.
- Profile policy rechecks current row aliases after its awaited profile read.
  `withWifiAdapterPolicyLocks` retains those aliases through owner binding,
  deactivation and checked writes using the existing adapter lock primitive.
  A conflicting admitted operation defers the pass without NM effects or
  degradation; unrelated rows remain independent. The already-held logical
  owner is not reacquired.
- **It is the normalized owner string, no prefix.** It shares the process-wide
  `withDeviceLock` registry, so prefixing would silently stop matching a key an
  existing caller already holds.
- **An unresolvable adapter runs UNGUARDED, deliberately.** `runGuarded` runs
  `op` when the device id / connection uuid names no known radio: there is no
  adapter to contend for, and refusing would be dishonest in the other
  direction.
- **The station procedures hold the lock across their DISPATCH, not across the
  nmcli work** — `handleWifi` fires connect/disconnect/forget/scan/new with
  `void`. The hotspot transactions DO hold it for their full NM activation,
  which is the ordering that matters: the destructive multi-step operation
  cannot be interleaved with a station mutation. Making the station legs
  awaitable under the lock is a separate change with its own RPC-latency
  consequences, and the `wifi.procedure.ts` header says so rather than claiming
  more than the code delivers.

Coverage: `tests/wifi-adapter-lock.test.ts` — the two layers' derivations
compared for string equality AND both CALL SITES proven to refuse under one
externally-held key, plus the `connectNew`-versus-hotspot-start race asserting
the refused op dispatched ZERO nmcli and the admitted one observed the first
op's terminal state. Rule-E proof captured in both directions: reverting the
activation key to `ifname` reddens the first test, and un-guarding
`wifiConnectNewProcedure` reddens the second.

### …AND A HOTSPOT TOGGLE NEVER CLAIMS MORE THAN NM HAS CONFIRMED [EXISTS]

`withDeviceLock` is **NOT re-entrant**, and sharing ONE key between the RPC layer
and the transactions is exactly what exposed that. The hotspot procedures
dispatched INSIDE `runGuarded`, so the outer lock was still held when the
transaction reached `withDeviceLock` — and a `void` does not help, because an
async body runs SYNCHRONOUSLY up to its first `await` and the busy check is
before any await. On a real device **every** hotspot start/stop/configure refused
ITSELF with `DEVICE_BUSY` while the procedure ignored the result and answered a
fabricated `{ success: true }`. Nothing caught it: no test asserted the
dispatched outcome.

| Procedure | Lock posture |
|---|---|
| station (connect/connectNew/disconnect/forget/scan) | `runGuarded` across dispatch; fresh open `connectNew` holds it through AP verification, activation and binding |
| `hotspotStart` / `hotspotStop` | NO `runGuarded`: an `adapterBusy()` admission PROBE (acquire+release), then AWAIT the transaction and return its typed outcome |
| `hotspotConfigure` | NO `runGuarded`: same probe, then AWAIT the shared configuration transaction before returning its existing acknowledgement shape; terminal-frame handling remains attached |

**The probe is required, not decorative: two id→MAC resolutions exist and they
disagree.** `getMacAddressForWifiInterface` reads `getWifiIdToMacAddress()`;
`wifiAdapterLockKeyForDeviceId` scans the registry by `.id`. A caller that
resolves a lock key but not a MAC would be answered `no-device` where
`DEVICE_BUSY` is owed.

**`modules/wifi/wifi-hotspot-outcome.ts` is the ONE builder of a
`wifi` → `hotspot.start` / `hotspot.stop` frame**, and it BROADCASTS: the path
that most needs a terminal (the bounded NM confirmation) settles from a monitor
event or a backoff poll with no requesting socket in hand. **Exactly ONE
publisher per exit path** — refusals from `wifiHotspotStart`, the already-active
short-circuit from `startHotspotLocked` (nothing was dispatched, so no
confirmation will ever settle), confirmed/never-confirmed from
`registerPendingConfirmation`, every stop outcome from `wifiHotspotStop`, and an
unexpected throw from the `.catch` arms in `handleWifi`. `wifiHotspotStart`
deliberately does NOT publish on success — that would resolve the operator's op
before NetworkManager has answered.

Start retains the optional UUID from its dispatch and echoes it on the
terminal frame, including deferred monitor settlement. No UUID is added for
older callers or to Stop. When Start detects a replacement after a saved
profile's Up, it compares the captured profile and active path before Down
under the owner lock. A failed or unverified cleanup reports `radio-changed`
with `deactivation-failed` so the dialog cannot claim the AP is off.

Once Start has returned acceptance and released its lock, Stop treats
activating as a teardown target even before observed AP success. It retires
confirmation before downing the selected UUID and waits for the down result.
NM refusal remains deactivation-failed, not Stop success. While create/up is
still holding the lock, Stop remains DEVICE_BUSY without NM or intent effects.
Stop captures its selected UUID before the awaited autoconnect write and passes
it through teardown. Observer expiry and failed down may clear the UI transition,
so inactive shortcut success requires a fresh NM uuid,active inventory proving
the captured UUID inactive or absent. Active/activating or unknown activity takes
normal down. A committed down with lost reply can complete its retry from that
inactivity proof; a failed down must be attempted again. No separate obligation
registry is involved.

**A state broadcast is not a terminal outcome.** `giveUp()` already called
`broadcastState()`, which says "still a station"; it does not say the START
failed, so the keyed op could only expire on its TTL. Hence `not-confirmed`,
which is deliberately NOT `activation-failed` — NM accepted the activation and
never reported the AP up, which is a different thing to tell someone.

`accepted: true` on the reply means "a terminal frame follows", never "the access
point is up". Wire contract: `hotspotToggleErrorSchema` (six members, none
collapsible) + `hotspotToggleOutputSchema` in `@ceraui/rpc`.

Transition ownership begins before awaited NM activation. The shared
`beginHotspotTransition` cancels and removes previous confirmation observers
and sets the new flag in one synchronous operation under the adapter lock.
Registration after NM acceptance adds proof observation without reacquiring
ownership. An older observer cannot retire a newer unregistered transition;
an unsuperseded observer still retires its own abandoned target.

Start keeps the adapter lifetime proof separately from the one-shot request
record. Before acting on a confirmed lifetime mismatch, the observer takes
the original owner's adapter lock and verifies that the same pending entry
still owns the exact profile and active instance. Down names its captured
active path (`nmcli connection down apath`), so a delayed observer cannot stop
a successor activation of the same profile. Failed Start
rollback merges only its own projection against the current cache.

Bound credential publication parks the old keyfile and publishes with a
no-replace link. It rechecks the staged inode and submitted bytes after the
final radio permit and after load readback. Before load, a refusal restores
only into a vacant pathname; on conflict the backup is retained and logged.
Start rollback never sends UUID Down without a captured activation path.
Deleting a first profile also requires fresh evidence of inactivity, even
after acknowledged Down. Hybrid Start, its confirmation observer and
Configure use the original AP leg in `wifiOperationGuard`, not a newer
roster entry. Deferred failure calls `releaseHybridLeg` under the owner
lock with the allocator receipt, even when Down was not acknowledged.
Busy or unreadable legs retain a bounded reconciliation obligation. An idle,
still-owned leg regains its prior autoconnect; a successor's selection is
untouched. The protocol contract lists the residual windows. A Start
attempt UUID only correlates terminal output and grants
no authority to mutate or release a radio. It is a recorded deviation from
plan todo 24; see the [protocol contract](../../../../docs/WIFI-INCARNATION-PROTOCOL.md).

The adapter-mode wrapper places a bounded terminal watchdog around that promise.
If the delegated publisher is lost entirely, the mode operation settles once as
typed `not-confirmed`; a late publisher is fenced and cannot emit a second mode
terminal. This does not change admission or re-enter the per-adapter lock.

**`runWifiNew`'s `ok:true, uuid:undefined` is AMBIGUOUS, not failed.** It emits
`{new:{error:"ambiguous"}}` and retains uncertain profiles. Failed replies also
do not establish exclusive profile ownership; neither outcome deletes profiles.

Both `publishOutcome` deps are OPTIONAL so the existing suites' exact dep objects
still typecheck; production wires them in the `default*Deps`. Coverage:
`tests/wifi-hotspot-terminal-outcomes.test.ts` (11 tests — every typed refusal,
both accepted-path settlements, both stop outcomes, the RPC caller's typed
reply, and the two station-join frames). Rule-E: all 11 fail on the pre-fix tree.


## Saved connection refresh ownership

`wifiUpdateSavedConns` assigns each invocation a unique token and builds saved/savedAll maps on private adapter shadows. It publishes synchronously only after all profile reads settle, while that token is still current and the complete adapter registry still contains the captured object identities. A newer refresh or replaced/removed/added adapter withholds publication. Previous complete maps remain visible during reads and list failures. Hotspot handling remains separate. Deferred-list and profile-read regressions live in `tests/wifi-saved-connection.test.ts`.

## Failed station joins retain uncertain profiles

Failed joins have no cleanup entry point or deletion dependencies. Timestamp zero,
a returned UUID and an activation failure do not prove exclusive ownership by a
failed attempt. Failed and ambiguous joins can leave profiles behind; explicit
Forget remains the deliberate deletion path. Production-handler regressions in
`tests/wifi-profile-retention.test.ts` hold two joins in flight and verify staged
and pending profiles survive both refusals, with available or unavailable
profile-list transport.

Failed and ambiguous join replies dispatch a best-effort saved-profile refresh and status broadcast after the terminal reply. This reconciles retained profiles into `saved`/`savedAll` for explicit Forget, including same-SSID siblings, without waiting for profile-list transport availability before reporting refusal. Refresh failures are logged and never turn the refusal into success.

Saved-profile refreshes stage a complete replacement before changing either cache. A missing or throwing detail read leaves the previous snapshot intact. A generation shared by every refresh caller prevents an older listing or detail read from committing over a newer request, and adapter-object checks reject a replaced roster. The post-refusal status broadcast runs only after a complete current snapshot commits. AP discovery remains independent of station snapshot publication, while replies from a superseded refresh cannot dispatch AP work. Deferred-list/detail and per-profile failure regressions cover these publication boundaries.

Station discovery uses `isSupportedWifiIfname`, not a numbering convention.
It retains the `wl*` fallback and admits kernel-confirmed radio candidates
with other names. The periodic interface parser must register their
MAC even while disconnected, before the running/IPv4 gate; otherwise a scanned
radio remains degraded and cannot resolve its numeric station join target.

### Station credential transport [EXISTS]

`network-manager-station.ts` sends the SSID bytes and personal key directly
to NetworkManager over the existing system bus. `AddConnection2` blocks
autoconnect until explicit activation. Only NetworkManager stores the profile:
CeraUI creates no station password file. `nmcli` activates by UUID. Open
joins still require the verified BSSID and leave autoconnect disabled until
binding. SAE requires protected management frames. Transition networks retain
the WPA2 leg. WEP uses its own key slot, never the PSK field.

A password join first finds the network in the selected radio's scan, as
`nmcli device wifi connect` did. The access point supplies the raw SSID bytes
and the security, so a name broadcast in Latin-1 still matches and older
clients may omit security. A network offering both PSK and 802.1X uses the PSK.
When this lookup finds nothing, the join is refused before any profile is saved.
When several access points share a name, one matching the requested security
wins, then any that takes a password.

A password join never lands on an open network. The RPC input and the join plan
both refuse a password for a network the request itself calls open, and the
lookup drops open access points. A type without a password that this build does
not know, such as OWE, is reached by a request with that same label. An older
client that sends no label reaches OWE when nothing else by that name takes its
password, as it did before, but never `OWE-TM`, the unencrypted half of a
transition network. Open networks are joined only without a password, through the
verified BSSID.

New profiles match what `device wifi connect` created: PSK ones carry
`auth-alg=open`, and one for a factory-default name (such as `NETGEAR` or
`linksys`) is tied to the access point it joined. The list of names is
NetworkManager's own. WPA3-only joins used `connection add` before, which tied
nothing, and still do not.

A password join reuses a saved UUID only when the network takes a password and a
fresh profile read confirms the matching key management (`wpa-psk` for a
WPA/WPA2 personal leg, including WPA2/WPA3 transition mode, or `none` for WEP).
A WPA2 request proves the network's side for the profile the adapter prefers.
Otherwise, as with WEP, an 802.1X label on a mixed network or an older client,
the access point does.

The profile must also fit the radio and the access point, because the saved list
includes profiles pinned to an absent adapter. NetworkManager's
`AvailableConnections` for that device decides, as it did for
`device wifi connect`: it already applies every interface, adapter address and
port pin. After a scan, the profile's own address, band and channel must also
match the chosen access point. The direct WPA2 retry has no scan, and
NetworkManager leaves out a network it does not hear unless the profile is
hidden. That retry therefore also accepts a profile whose interface, adapter
address and port pins all name exactly this adapter. When nothing fits, the join
never changes the other profile: it adds its own, or fails if the network is not
in range.

Compatibility is resolved before any secret write. The retry updates the key and
activates the same profile on the requested interface; a failed update stops
before activation. A wrong password therefore leaves one profile, which the next
attempt corrects. A request for a WPA3-only network always adds a profile. An
incompatible same-SSID profile remains untouched. The writer verifies the UUID
and key management again on the original daemon. When no password applies,
`device wifi connect` receives the AP address and interface, not the SSID or
password. The address goes back exactly as `nmcli` printed it, because that
command compares it as case-sensitive text. A refused write logs only NetworkManager's error code, because
its message can quote the settings. Authentication refusal text is read from
both output streams. Profile retention after failed activation is unchanged and
is distinct from temporary credential storage.

### Native automatic-fallback qualification

Keep the known-good profile eligible when measuring fallback from a bad join.
NetworkManager 1.52.1 marks the active profile blocked for `user-requested`
when `device disconnect` is used. Setting the device's `autoconnect` back to
`yes` clears the device block, but does not clear that profile block. A profile
can still appear in `AVAILABLE-CONNECTIONS` and have `connection.autoconnect=yes`
while blocked internally. Waiting for the retry timeout does not establish that
this separate user-request block has cleared.

For an explicit-join trial, first prove the good profile connected, then activate
the bad profile directly, without disconnecting the good one first. Its
deactivation should report `new-activation`, not `user-requested`. For an
automatic-priority control, create fresh eligible profiles with autoconnect
disabled, then enable the bad profile followed by the good one, without any
manual disconnect. Prove the good credentials separately and preserve both
UUIDs throughout the failed-join trial. Do not assume that toggling a profile's
autoconnect clears an internal block; verify native policy evidence.
Record native activation/failure timestamps and debug policy block reasons;
cached scan rows alone do not prove autoconnect eligibility.

Use an isolated NetworkManager, D-Bus, supplicant and simulated access points
for host controls. Simulated timing on another NetworkManager version does not
replace on-device qualification. Do not change retained-profile priority,
retry counts, secrets policy or deletion behavior to compensate for a
qualification setup that suppressed the fallback profile.
