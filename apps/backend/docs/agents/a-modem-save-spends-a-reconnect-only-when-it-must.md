<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## A MODEM SAVE SPENDS A RECONNECT ONLY WHEN IT MUST [EXISTS]

`applyModemConfig` used to end with an UNCONDITIONAL `nmDisconnect(connUuid)` —
one line, no guard — so re-saving an untouched dialog, or toggling roaming and
putting it back, tore the bearer down exactly as hard as a real edit. Operator
report: "disabling and enabling the roaming or the automatic APN shouldn't
trigger another search reconnection."

**Both halves of the question were answered on the board** (Rock 5B+,
NetworkManager 1.42.4, 2026-08-17), and the second one is the reason this is a
SCOPING fix rather than a removal:

- The tear-down really was unconditional, and the board's own journal shows it
  firing at a modem holding nothing:
  `nmDisconnect err: … '091ca73b-…' is not an active connection`.
- And no lighter apply path exists for a modem that IS connected. NM keeps a
  per-property reapply allowlist and refuses everything outside it
  (`Can't reapply changes to '802-3-ethernet.mac-address' setting`), the gsm
  device answers `Device is not activated`, and a bare profile write moves
  nothing — NM logs `gsm-6: connection profile changed` and leaves the device
  alone. Every field here is consumed by ModemManager at `Simple.Connect`:
  `gsm.home-only` becomes the bearer's allow-roaming, `gsm.auto-config` decides
  whether the APN is looked up at all, `gsm.apn`/`username`/`password`/
  `network-id` are connect parameters. So the reconnect is unavoidable for a
  real edit on a live bearer — which is precisely why it must not be spent on
  anything else.

**The rule lives in `@ceraui/rpc` (`modem-apply-scope.ts`), not here**, because
the dialog warns the operator BEFORE the save and this module decides whether to
act. Two copies would drift into a UI promising no interruption while the device
causes one. `decideModemReactivation` answers in a fixed order: unchanged ⇒
never; NM not holding the profile ⇒ never; otherwise reconnect and say which
fields forced it.

- **The comparison is of NORMALIZED values** (`normalizeModemConnectionFields`,
  mirroring `sanitizeModemConfigForNetworkManager`). A stale APN behind an
  enabled automatic-APN switch, an operator lock behind a disabled roaming
  switch, and an automatic-APN toggle on a device that cannot honour it are all
  written identically, so none of them is a change. Comparing raw form values
  would reconnect for all three.
- **The hold is READ, never assumed** — `readModemConnectionHold` runs
  `nmcli --get-values GENERAL.STATE connection show <uuid>`, which prints
  `activated` for an attached profile and NOTHING for a detached one (both
  measured). Non-empty means NM has it in hand, including `activating`, where a
  bearer is being built from the values about to be replaced.
- **`unknown` is treated as HELD.** A failed read is not evidence of an idle
  profile, and skipping there would leave the operator's setting unapplied with
  nothing on screen saying so — worse than an interruption they were warned
  about.
- **The hold is only read once a change is established**, so an untouched save
  costs no nmcli spawn either.
- **The profile WRITE stays unconditional.** Todo 50's ranking can re-point a
  save at a different duplicate, so skipping it would leave the operator's
  values on a profile NetworkManager is not using. Only the tear-down is gated.
- **A write that FAILED reconnects nothing** and still reports `write_failed`.
- **The network-type half is untouched.** `--set-allowed-modes` is mmcli's own
  path with its own guard (`msg.network_type !== modem.network_type.active`) and
  must not start depending on the connect-time diff, or one save would
  re-establish the radio twice.

`modems.configure` reports `reconnected: true` only when NetworkManager
accepted the disconnect, not when a new data session is confirmed.
The effectful surface is injected through `ModemApplyDeps` /
`defaultModemApplyDeps` so the decision is provable with no nmcli on the host.

**Honest status:** the not-held and unchanged arms are board-proven (three saves
including two real edits produced ZERO `nmcli conn down` and no mmcli state
transition at all, while `nmcli` confirmed the new values landed). The HELD arm
is proven by the state-string discriminator measured on the board plus the unit
table — the bench Quectel is rejected by its network (`searching`, todo 49), so
no gsm bearer has ever been up on it to interrupt.

Coverage: `@ceraui/rpc` `modem-apply-scope.test.ts` (the decision table),
`tests/modem-config-reconnect-scope.test.ts` (the wiring, driven through the
REAL `applyModemConfig`). Frontend half:
`apps/frontend/src/main/dialogs/ModemConfigDialog.reconnect.test.ts`.

## Applied configuration receipts [EXISTS]

`modules/modems/modem-nm-config.ts` owns the shared NM normalization used for
creation, saves and duplicate enforcement. It uses
`normalizeModemConnectionFields` before constructing any NM property: automatic
APN clears APN, username and password and sets password flags to `4`; a capability
opt-out leaves automatic APN disabled; roaming disabled clears the operator lock.
The in-memory configuration and the written properties therefore agree.

`rpc/procedures/modems-configure.ts` captures the successful applied configuration
and radio mode under the modem update lock. Its response uses that snapshot,
including the capability-gated automatic APN value, rather than the request.
Later usage-policy persistence or a later modem save cannot replace the receipt.
The authenticated procedure and mutation journal admission remain in force.

`tests/modem-configure-normalization.test.ts` drives the real configure RPC and
NM writer against an argv-level nmcli double. It covers capability-disabled
automatic APN, stale credentials with automatic APN enabled, and an unquoted
manual APN. The writer passes string values directly in argv and adds no literal
quote characters. The source of the older quoted bench APNs remains unknown;
this change does not strip operator-supplied characters or migrate old profiles.
Host coverage does not establish a successful carrier data session.

Release documentation handoff for docs.ceralive.tv (EN/es-419):

- EN: Saving modem settings reports the values applied by the device. Automatic
  APN clears manual APN credentials when supported; a device that cannot enable
  it reports it as disabled.
- es-419: Al guardar los ajustes del módem, ves los valores que aplicó el
  dispositivo. El APN automático borra las credenciales manuales cuando es
  compatible; si el dispositivo no puede activarlo, aparece desactivado.

## …AND EVERY PROFILE BOUND TO THE SIM CARRIES THE SAME ANSWER [EXISTS]

Todo 50 fixed WHICH NetworkManager profile a modem save writes to, and disarmed
`connection.autoconnect` on the clones its retired duplicate-factory had left
behind. That narrows NetworkManager's own selection race; it does not close it,
because nothing forbids NM from activating a DISARMED profile — an explicit
`nmcli connection up <uuid>`, an autoconnect-priority change, a boot-time
reconnect. Board-measured on the bench Quectel RM530N-GL: ONE SIM, **FOURTEEN**
gsm profiles sharing an identical `gsm.device-id` + `gsm.sim-id`, **eleven** of
them still reading `gsm.home-only: no` while the operator had roaming DISABLED.

That is a safety defect rather than an untidiness one. `gsm.home-only` becomes
the bearer's allow-roaming flag at ModemManager's `Simple.Connect`, so activating
any of those eleven registers a roaming session — no error, no notification, and
a UI still reporting the value of the one profile CeraUI wrote.

**The guarantee comes from the profiles AGREEING, not from predicting which one
NM picks.** `modules/modems/gsm-duplicate-reconcile.ts`
(`reconcileDuplicateGsmProfiles`) runs three ordered steps, and only the first is
the guarantee:

1. **ENFORCE** — write the operator's own gsm fields to EVERY profile sharing
   this (device, SIM). After this, "which profile does NM activate" cannot change
   any operator-visible behaviour.
2. **DEMOTE** — disarm `connection.autoconnect` on the duplicates (todo 50's fix,
   preserved verbatim).
3. **PRUNE** — delete only what `classifyGsmDuplicate` can PROVE is abandoned.

- **The order is load-bearing in both directions.** Enforcing before demoting
  means a profile NM activates DURING the reconciliation already carries the
  right values; classifying from the PRE-demotion audit means step 2 cannot
  manufacture the evidence step 3 acts on. A prune that fails costs nothing,
  because step 1 already holds.
- **Deletion is now permitted — todo 50's "demote, never delete" is SUPERSEDED
  by decision, not by drift — but only on positive evidence.** Todo 50 stopped
  because "created by us" was inferred from a shared device+SIM alone; this adds
  the missing evidence rather than dropping the requirement. A duplicate is
  prunable only when it is not the selected profile, NM is not holding it (an
  EMPTY `GENERAL.STATE`), `connection.autoconnect` is already `no` (CeraUI's own
  footprint — nothing else writes it on a same-(device, SIM) clone), AND
  `connection.timestamp` is `0`, i.e. NetworkManager has never successfully
  activated it. Nothing reasons from absence: an unreadable timestamp parses to
  NaN and RETAINS.
- **Convergence is two-pass by construction.** An armed clone is enforced and
  demoted on one pass and can only become prunable on a LATER audit that observes
  the demotion — so a profile is never deleted on the strength of a flag we set
  moments earlier.
- **A different SIM is untouched.** NM matches a gsm profile on
  `gsm.device-id`/`gsm.sim-id`, so a second SIM in the same slot carries a
  different `sim-id`, falls outside the reconciled set entirely, and still gets
  its own profile from `addConnectionForModem`. Consolidation here removes no
  per-SIM capability.
- **The audit is READ FRESH, never from `gsmConnections`.** That cache is a
  snapshot taken for a different purpose at an unrelated moment, and this is the
  input to a destructive decision. A prune calls `resetGsmConnections()`, because
  the cache it invalidated is what the caller read its `keepUuid` from.

**Two call sites, and both are needed.** `applyModemConfig` fans the save out
(`enforceAcrossProfiles`, injected — it runs immediately after the primary write
and BEFORE any reconnect, so the profile NM brings back up already agrees), and
`registerModem` reconciles at discovery from the SELECTED profile's own values —
which is what covers a duplicate that appeared, or drifted, since the last save.
The registration call sanitizes a COPY of the config; normalizing the live one
there would rewrite state the operator did not touch.

**Todo 50 and todo 57 are unaffected.** `preferGsmConnection`'s ranking is
untouched (pruning only shrinks its candidate set), and `decideModemReactivation`
still reads the SELECTED profile's hold — enforcement adds no `nmcli conn down`.
An unchanged save still reconnects nothing and still re-asserts the answer
everywhere, which costs no bearer interruption and is exactly the case a drifted
duplicate needs.

Coverage: `tests/modem-roaming-enforcement.test.ts` (the classifier table incl.
every retain arm, the board's own 14-profile fixture ending with roaming
disabled everywhere, the enforce-before-delete ordering, the failed-prune
fallback, the armed-clone two-pass rule, the foreign-SIM and consolidated-modem
negatives, and the `applyModemConfig` wiring driven through the REAL procedure) +
the retargeted policy locks in `tests/modem-config-save-reliability.test.ts`.

## New SIM profiles [EXISTS]

`modem-registration.ts` resolves a NetworkManager profile for a modem and
readable SIM (ICCID). Only creation calls `gsm-new-profile.ts`. The source is
saved GSM profiles on this device, never the Help directory, a visited network
or the last successful connection. Apply the first matching rule:

| Evidence | Action |
|---|---|
| Same device identifier and ICCID | Use the selected profile. Do not import settings. If the login read reveals this match, refresh the ordinary index and adopt the match or defer. |
| No reliable inventory to establish absence | Do not create. A cached miss needs a fresh list. A partial read, shifted columns or conflicting types for one UUID cannot establish absence. |
| Blank modem identifier, SIM explicitly inactive, Automatic unsupported or extra login read failed | No login transfer. Use the automatic defaults subject to the device capability gate. |
| Same ICCID on another modem | Prefer that card's own profile. Reuse its storable manual login or use Automatic. Never fall through to another SIM. |
| Other cards on the SIM's exact five or six digit home operator code | Copy only if every matching profile identifies a SIM and agrees exactly on one storable manual APN, username and password. APN must match `^[A-Za-z0-9._-]{1,64}$`. |
| No match or any disagreement | Automatic, no saved login. |

One qualifying peer is enough. Preserve leading zeros in the home code.
Read identity and login together for this creation only. Copy all three
fields in one add with Automatic off, preserving case, spaces and genuine
blanks. Never change the source. The target uses password flags 0 with a
password and 4 without one. Manual means
`gsm.auto-config=no`. Reject masked passwords and secret flags other than
0 (stored) or 4 (not required, empty only). For 0, a blank must also be blank
in the ordinary read and confirmed absent or empty by NetworkManager
`GetSecrets` against the same owner that resolved the UUID. A refusal is not
an empty password. Never log the login. The mutation journal can contain a
username, not a password.

Repeated activation rows count once per UUID at the strongest state. Selection
prefers activated, then other nonempty states, then idle, breaking ties by
lowest UUID. Roaming and network lock follow the preferred home profile or
registration defaults independently. Creation does not request a disconnect
or reconnect. Normal first activation is separate.

### Profile lock and retries

`gsm-connections.ts` owns one process-wide FIFO queue, `withGsmProfiles`.
Keep it innermost. Never acquire a modem lease or update lock, nest another
turn or write the journal inside it. Keep selection and its writes together.
Save updates the shared index entry after a successful write and enforces
duplicates before releasing the turn. A Save queued behind another card's
creation cannot change what that card already copied. Release on error too,
without retaining the last result. A stuck command can delay other profile
work for 10 to 60 seconds. This does not lock out another program: an external
edit or addition after the last read can still change the result or create a
duplicate.

If first registration could not resolve the list, the next eligible poll
can attach or create for that same modem, SIM path and ICCID in any modem
state. A refused `nmcli` add is not such a retry. A later unlock or replacement
needs a USB path and a registered or connected modem. Recheck identity after
waiting. The keyed retry uses the modem-config lease and journal; without a
key only the outstanding first setup may proceed, yielding to recovery,
lifecycle work and unconfirmed launch. Neither a connected nor a keyless
retry edits existing profiles or their duplicates.

### Notice and Help

Only a successful copy from **another SIM** sets `config.apn_copied: true`.
This optional field describes the current profile, not a provider match or
proof of working data. `apn-copy.ts` tracks the target ICCID, profile UUID
and APN in memory. A backend restart loses the notice, not the saved values.
Removal, replacement, a different profile or a successful write changing
Automatic, APN, username or password ends it. A failed profile write or a
roaming, operator or radio-only change does not. See the
[bus visibility rules](../../../../docs/DBUS-OBSERVATION-CONTRACT.md#copied-apn-notice).

`modems.getApnHelp({ device })` is an authenticated read. Check the published
and internal row, then recheck identity against fresh modem and SIM reads.
Use only the SIM's home code. `provider-apn.ts` loads the
[installed examples](../../../../scripts/carrier-catalog/README.md) on demand,
checks the 128 KiB limit, compiled digest and strict v1 shape, and caches a
successful load. Missing, unreadable or invalid data, an uncertain target or
no entry returns `unavailable`. A later explicit request can retry a failed
load. Only published example fields and plan metadata travel in the answer,
never a saved login. No new modem wire version or runtime package is required.

Coverage: `apn-copy.test.ts`, `apn-copy-wire.test.ts`, `apn-command-privacy.test.ts`
and `apn-help-rpc.test.ts` exercise host fixtures, not a carrier or a live
ModemManager restart.

### Save and scan targets [EXISTS]

If NetworkManager refuses the disconnect, Save checks the connection once
more. If the link already dropped, Save succeeds without claiming a reconnect.
If the profile is still active or unreadable, Save reports `write_failed`.
The profile on disk has changed, but the row keeps the previous connection
settings so another explicit Save can request the disconnect again.

ModemManager can reuse both the modem number and the SIM path. Refresh
checks the card number again and drops the old profile and copy notice on
a confirmed change. Late setup checks the current network interface and
USB path before taking the replacement modem's lease. It waits if the port
is unknown or busy and checks the interface again after waiting.
When interfaces change names, refresh collects the new names across the
roster and commits the available USB paths together. A missing path leaves
only that modem without a key and triggers another path read on the next
poll. If a rename is still ambiguous, defer it and withhold any cached
path claimed by two registered rows.
Save checks the registered modem, interface, physical port and card inside
the profile queue before writing. Scan checks the same facts even when
profile creation failed, and checks again after a disconnect. These checks
cannot prevent a physical swap after the last read.

`tests/modem-save-scan.test.ts` and `tests/modem-interface-rebind.test.ts`
cover these cases with simulated commands.

