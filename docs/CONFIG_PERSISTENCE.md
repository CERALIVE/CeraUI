# Config Persistence — Placement Map + Storage-Engine Decision

**Status:** `[EXISTS]`

This document answers two questions about every piece of runtime state CeraUI
writes to disk: **where does it live, and how durable does it need to be**
(the placement map), and **should the backend move off hardened atomic JSON
onto something like `bun:sqlite`** (the decision record).

It exists because T6 (crash-atomic cache writes) and T7 (boot-time orphan
sweep) just closed the one real reliability gap this stack had — a crash
mid-write could truncate a config file. With that fixed, "should we use a
database instead of JSON files" is a fair question to ask explicitly, once,
and write down — rather than re-litigate it the next time someone notices
`config.json` is a flat file.

## 1. Per-file placement map

### Read authority versus preferences

The atomic-write contract does not make corrupted reads authoritative. Idle,
setup update opt-outs, persistent auth-token membership and modem recovery/FCC
opt-in use bounded anchored regular-file reads and duplicate-strict JSON.
Present invalid idle evidence withholds automatic idle permission without caching
or replacing a default. Mixed `config.json` checks safety-bearing fields first
(autostart, bond exclusions, port/radio roles, ingest/add-on intent and modem gates),
then keeps the existing tolerant salvage for ordinary preferences from the same
parsed bytes. Invalid safety authority closes config getters/saves until valid
reload, preventing a later incidental save from erasing evidence. Genuine absent
files and valid legacy optional fields retain their existing defaults. Formats
are unchanged. Host proof and recovery implications:
[`strict authority`](UPDATE-RECOVERY.md#metadata-and-idle-boundaries).

Explicit token revocation is process-local intent until its atomic save succeeds:
logout/revoke/password-change failures cannot restore revoked memberships on the
next reread, and the next auth operation retries persistence once. This intent
is not restart-durable after a failed save; stored formats are unchanged.
Required image-baked `setup.json` has five transient-read attempts over about 3 s,
then aborts with its typed error; damaged metadata aborts immediately. Packaged
`Restart=always` is rate-limited, not endless recovery: absent explicit
`RestartSec`/`StartLimit*`, fast exits can hit systemd's start limit and stay
failed. The oracle measured that default policy on a host user manager, not a
board. Changing pacing/start-limit policy remains an owner/image decision.

Every file CeraUI's backend writes at runtime, grouped by durability
category. "Atomic" means the write goes through `writeFileAtomicSync`
(`apps/backend/src/helpers/config-loader.ts`): write to a sibling temp file,
`fsync` the file, `rename` it over the target, then `fsync` the parent directory
to persist the new directory entry. The rename atomically publishes the complete
file. A directory `fsync` failure after the rename is logged, not thrown: the new
file is already the saved state, so a throw from the writer always means the
target was left unchanged and callers may safely undo their own state. Writers
that need a confirmed durable rename run a parent-directory `fsync` that
throws: the SSH boot fence through `syncParentDirectory`, the update
orchestrator through its own `syncOrchestratorDirectory`. An optional
`mode` is set on the temp file before any bytes are written, so the modem
credential store, the FCC unlock policy and the Bluetooth preference are never
published at the umask's mode. The exact temp-file name is:

```
.<basename>.<pid>.tmp
```

e.g. `.config.json.12345.tmp`, `.auth_tokens.json.999.tmp`. `writeTextFileAtomic`
(`apps/backend/src/helpers/text-files.ts:43`) is a thin wrapper that delegates
to the same function, so every atomic writer in the table below leaves an
orphan matching that one pattern and nothing else. T7's boot sweep
(`apps/backend/src/helpers/boot-cleanup.ts`, wired into `main.ts` right after
config load) matches that exact glob (`/^\.[^./][^/]*\.\d+\.tmp$/`) and unlinks
any leftover from a prior crash, fail-soft, every boot.

Damaged-record preservation is a separate immutable-copy writer. Its discoverable
`<file>.damaged-<sha256>` name is unchanged. Before allocating any temp it strictly
checks a published copy's bytes and fsyncs its parent again. A new temp is
`.<copy-basename>.<UUID>.<pid>.tmp`, still matched by that boot sweep. Failed
cleanup retains a process-local owner with the open descriptor pinning the inode;
the next preservation attempt retries identity-checked unlink before allocating
another temp. An EIO during cleanup therefore cannot become a permanent PID-name
collision or accumulate new temps for the same record. Identity replacement is
not cleanup permission, even for identical bytes. Published evidence is never
deleted or overwritten. Process death releases the descriptor; the next lifetime
uses a fresh nonce and the existing fail-soft boot sweep handles crash debris.
Persistent cleanup failure still withholds reset until storage recovers. These
are host fault-injection proofs, not board/power-loss qualification.

The config boot owner retains the reset archive's identity after writing first-run
settings. A failed strict reload does not erase the pending notice: the first
successful load in the same boot-recovery lifetime announces that identity exactly
once, including after preservation retries and detached backoff. The intent is
process-local. If the process exits after the first-run replacement is written but
before a strict load succeeds, the notice can be lost entirely: the next boot loads
the valid first-run file, emits no reset notice, and leaves the damaged copy on disk.
Neither retry overwrites or deletes the damaged copy; there is no restart-durable
notification obligation or cross-process exactly-once guarantee.

### Durable device config

The optional `ssh_persistent` boolean in `config.json` stores the operator's
SSH-at-boot choice across OS slots. `setSshPersistent` saves it after the unit
confirms the change. Boot adopts the unit's enabled/disabled state only when the
field and the separate `/data`-backed `ssh-persistence.pending` fence are both
absent. The fence is flushed before the setter changes the unit, and survives
a damaged-config rebuild, so no later startup can adopt an unresolved rejected
change. A saved choice still wins and is reconciled after SSH password sync.
A mask is never changed, errors do not block boot, and temporary SSH Start/Stop
never writes this field.

Saved off also stops `ssh.service` on the first reconciliation of each boot, which
cancels a queued start too, unless an operator Start/Stop already succeeded in that
process. A marker in `/run/ceralive` then keeps later backend restarts in the same boot
from stopping temporary SSH. If the stop fails, no marker is written and the next
reconciliation, normally a backend restart, tries again. Production images disable
`ssh.socket`. CeraUI manages `ssh.service` only, so a socket enabled independently can
still activate SSH. See the
[SSH module contract](../apps/backend/docs/agents/dev-mock-seams.md#ssh-boot-persistence-is-a-second-axis-not-a-side-effect-exists).

Streaming format settings keep their existing saved keys and defaults.
`streaming.setConfig` accepts the producer's optional `balancer` and persists it
for the next start. An explicit `video_codec: null` removes the saved override;
an omitted codec leaves it unchanged. Null is an RPC directive, never a saved
codec value. Existing passthrough selections and start-request assembly remain
unchanged. See the [settings RPC contract](../apps/backend/docs/agents/streaming-rpc-procedures.md#format-settings-exists).

Optional `audio_inputs` uses CeraUI picker ids and persists only stated changes.
Null or the primary input's exact defaults removes the key. The next start
resolves engine ids without rewriting `asrc`; live mix writes persist the
engine's applied values while retaining pending membership and track edits.
See the [audio input contract](../apps/backend/docs/agents/streaming-rpc-procedures.md#audio-inputs-exists).

| File | Writer | Atomicity | Notes |
|------|--------|-----------|-------|
| `log-settings.json` | `saveLogSettings` (`apps/backend/src/modules/device-logs/settings.ts`) | Atomic (`writeFileAtomicSync`) | CWD-relative operator retention and journal-detail settings, stored separately from `config.json` so an A/B rollback cannot remove them. Missing files default to no user limit and `debug` detail. Invalid or unreadable files warn and use defaults without being rewritten. |
| `log-state.json` | `updateLogState` (`apps/backend/src/modules/device-logs/settings.ts`) | Atomic (`writeFileAtomicSync`) | CWD-relative device log history epoch, clear timestamp and last-maintenance result. Strictly validated on load; invalid files warn and remain untouched. |
| `config.json` | `saveConfig` (`modules/config.ts:93`) | Atomic (`writeFileAtomicSync`) | The single runtime state file: relay target, audio/video settings, kiosk state, add-on state, and (see below) the password/SSH hashes. Pre-dates T6 (E3 guardrail). At boot a damaged file is archived to `config.json.damaged-<sha256>` and replaced by first-run settings; an unreadable one is never written and is retried after the server binds (`modules/config-boot.ts`, see UPDATE-RECOVERY.md). **Ownership consequence (pre-existing, owner decision):** when the damaged file holds no salvageable bcrypt `password_hash` (zero-byte, truncated before the hash, unparseable), the device is UNCLAIMED after the reset and any LAN client that connects first can set the password. That is identical to merge-base 23bcf379, whose permissive loader logged "Invalid JSON in config file ... using defaults" and showed the same prompt; this record does not narrow it. |
| `update-settings.json` | `saveUpdateSettings`, one-time `loadUpdateSettings` migration (`modules/system/update-settings.ts`) | Atomic (`writeFileAtomicSync`) | Six-key operator update preferences; CWD-relative beside `config.json`, survives package restarts and A/B slot changes. Every write keeps `channel: "stable"` for the strict schema and APT reconciler in older CeraUI after a rollback. The RPC image channel comes from the sidecar below. A present invalid document fails with a typed error rather than being partially salvaged. Explicit `setup.json` `apt_update_enabled: false` still blocks both manual and automatic APT installs. |
| `update-image-channel.json` | `saveUpdateSettings`, one-time `loadUpdateSettings` migration (`modules/system/update-settings.ts`) | Atomic (`writeFileAtomicSync`), after the settings file | Strict schema 1 with `channel` (`beta` or `stable`) and `allowSystemDownloadsOverCellular` (boolean, missing means false). This private field alone supplies public `allowSystemOverCellular`; the old six-key check permission cannot grant downloads. Explicit download consent and Stable selection survive v2026.11.1 rollback because its writer leaves this file untouched, including when it changes the old check permission. A legacy settings file without this sidecar migrates to beta images with download consent false; failed writes warn once and retry on a later load. Reads of a present sidecar write nothing. Both files absent means beta defaults without writes. Missing authority requires fresh approval; malformed authority refuses loading; an explicit settings save repairs both files. Same durable directory as `update-settings.json`, across A/B slot changes. |
| `/data/ceralive/update-state/idle.json` | `noteStreamEnded` (`modules/system/idle-state.ts`) | Atomic (`writeFileAtomicSync`) | Last stream-end epoch milliseconds only; survives a backend restart and OTA slot swap. Preview, remote-command, start-lease and UI heartbeat timestamps are process-local. The startup floor applies except for the [first engine-only restart](DEVICE-UPDATES.md#scheduling) with a matching one-use `restartStreamEndedAt` in `agent.json`. Only a successful write in the committing process qualifies. |
| `notification_dismissals.json` | `NotificationDismissalStore.recordDismissal` (`modules/ui/notification-dismissals.ts`) | Atomic (`writeFileAtomicSync`); written before memory, so a failed write throws and remembers nothing | Durable record of which persistent notifications the operator dismissed, keyed by SEMANTIC identity so a dismissal survives a page reload AND a backend restart. Ordinary keys are LRU-capped at 256; `update:os-rollback:<version>` keys are exempt, growing by at most one per recorded OS rollback, matching `quarantine.json` `os[]`. Corruption-quarantined. Path overridable via `CERALIVE_DISMISSALS_FILE` (tests). See the dedicated subsection below. |
| `ceralive_update_offer.json` | `reconcileCeraliveUpdateNotice` (`modules/system/ceralive-update-notice.ts`) | Atomic (`writeFileAtomicSync`), written before any broadcast and only when changed; a failed write leaves the notice unchanged | The current CeraLive offer, `{version:8, offer:[{name,arch,version}]|null}`: the last complete check's first-party offer (exact instances), or `null` once a complete check found none pending with dpkg showing any stored offer installed. Written only by a complete check; an incomplete or unknown one changes nothing; no proof is stored. Validated by the writer against the reader's schema and 4 KiB limit. CWD-relative beside `notification_dismissals.json`. Startup reads it (bounded, regular file, canonical first-party rows (`isFirstPartyPackage`, which contains the legacy roster)), and only keeps it for the next check, whose "none" needs dpkg to show a stored offer installed; startup announces, removes and writes nothing. A stored none derives nothing. A prior-version, missing, unreadable or invalid file derives nothing and is replaced by the next complete check. Written only after `initCeraliveUpdateNotice()` runs, so tests that never opt in write nothing. See [the retraction contract](../apps/backend/docs/agents/a-persistent-notification-must-be-retractable.md#the-ceralive-update-offer-is-withdrawn-only-on-positive-evidence-exists). |
| `hotspot_credentials.json` | `rememberHotspotCredentials` (`modules/wifi/hotspot-credentials.ts`) | Atomic (`writeFileAtomicSync`) | Per-adapter hotspot SSID/password, keyed by the radio's PERMANENT hardware address. A BACKSTOP behind NetworkManager's own `.nmconnection` files (which stay the source of truth) for the one case they cannot cover — a profile deleted outside CeraUI. Writes are inert until `initHotspotCredentials()` runs, so a test that never opts in writes nothing. See the dedicated subsection below. |

#### Hotspot credentials store — why it exists alongside NetworkManager

A hotspot's SSID and password must be generated once per physical adapter and
reused forever; a phone told `CERALIVE_791c` once should never have to be told
again. NetworkManager already persists that pair inside the AP profile, so the
profile — not this file — is the source of truth, and CeraUI re-adopts it on
every boot (`findHotspotConnForAdapter`, keyed on the adapter's permanent MAC).

This file covers the gap NetworkManager cannot: if the profile is deleted out
from under CeraUI (`nmcli con del`, a wiped `system-connections` directory, an
image re-flash that preserves `/data`), the credentials the operator's phone
already stores are gone and the next start would mint a new identity. With the
store, the hotspot is recreated with the SAME SSID and password and only the
NetworkManager object is new.

On-disk format:

```json
{
  "version": 1,
  "adapters": {
    "58:02:05:e1:79:1c": {
      "ssid": "CERALIVE_791c",
      "password": "…",
      "conn": "18960239-bc9e-4820-8277-658608c8c697",
      "channel": "auto",
      "updatedAt": 1785169237000
    }
  }
}
```

`conn` is a HINT — it is re-verified against NetworkManager before use and never
trusted on its own. Keys are the permanent hardware address, lowercased, so a
multi-radio device keeps one independent identity per radio. An unparseable file
starts an empty store (`loadCacheFile`'s tolerant path): nothing is lost that
re-adoption cannot recover.

#### Notification dismissal store — on-disk format + semantics

The durable dismissal store (`apps/backend/src/modules/ui/notification-dismissals.ts`)
records which persistent notifications an operator dismissed so they stay
dismissed. It replaces an in-memory `Map` that survived neither a page reload nor
a backend restart.

**On-disk format** (`notification_dismissals.json`):

```json
{
  "version": 1,
  "entries": [
    { "key": "update:2026.7.3", "dismissedAt": 1737590400000 }
  ]
}
```

- `version` — the store schema version (currently `1`); a future shape change
  bumps it.
- `entries` — an ordered array of `{ key, dismissedAt }`. Array order IS LRU order:
  the front is the least-recently-dismissed. `dismissedAt` is a `Date.now()`
  millisecond epoch.

**Keyed by semantic identity.** The `key` is the notification's SEMANTIC identity,
never an incidental per-boot id. For a software-update notification the key is the
version string (`update:<version>`), so dismissing "update 2026.7.3 available" does
NOT suppress a later "update 2026.7.4 available" — a NEW version re-notifies because
its key was never dismissed. The "CeraLive update is available" notice uses the
sorted exact first-party instances (`update:cerastream:arm64=2026.11.3,srtla:arm64=1.1`);
its former names/count/download-size hash could let one release suppress another,
so a notice dismissed under the old key is shown once more after this change. A notification without a semantic dismissal key is
merely removed (its dismissal is not persisted), preserving the pre-existing
transient behavior.

**Durability guarantees.**

- **Atomic write** — every `recordDismissal` re-serializes the whole set and writes
  it through `writeFileAtomicSync` (temp file → file `fsync` → `rename` →
  directory `fsync`). Readers see complete records, and a successful write
  persists the new directory entry.
- **Ordinary-key LRU bound** — ordinary keys are capped
  (`DEFAULT_MAX_DISMISSALS = 256`). Recording past the cap evicts the oldest ordinary
  dismissal; re-recording an existing key refreshes its recency. The same cap applies
  on load. `update:os-rollback:<version>` keys are exempt from eviction and grow by
  at most one per recorded OS rollback, matching `quarantine.json` `os[]` history.
  The whole file can therefore exceed 256 entries.
- **Read failures** — an I/O failure does not memoize an empty singleton. The next
  access retries the load, preserving acknowledgements once storage is readable.
  Startup independently guards recovered-update publication and rollback hydration;
  an unreadable dismissal file defers those notices rather than failing startup or
  treating missing acknowledgement evidence as permission to show them.
- **Corruption quarantine** — on load, an unparseable file (or a well-formed JSON
  file whose shape fails the Zod schema) is renamed aside to
  `notification_dismissals.json.corrupt-<timestamp>`, the event is logged, and the
  store starts fresh with an empty set. A corrupt file never throws or crashes boot.
  The quarantine sidecar uses a `.corrupt-<ts>` suffix — distinct from the atomic
  writer's `.<basename>.<pid>.tmp` temp convention, so the T7 orphan sweep does not
  touch it.

### Setup / hardware identity

| File | Writer | Atomicity | Notes |
|------|--------|-----------|-------|
| `setup.json` | **none — read-only at runtime** | N/A | Loaded once at boot through `readSetupJson()`'s strict authority reader (`modules/setup.ts`), with bounded transient retry and typed boot refusal. Hardware type, exec-path overrides, and the streaming-engine flag are written once at image-build / first-run time, never mutated by the running app. A legacy `engine` value is coerced to `"cerastream"` at parse time (with a warning), but that coercion happens in memory — it is never written back to disk. |

### Credentials

Portal logins retain the existing `/data/ceralive/modem-credentials.json` store
(`modules/modems/modem-credentials.ts`): permission-protected plaintext, mode
0600, written through `writeFileAtomicSync` with mode 0600 (set on the temp
file before the rename publishes it), then a parent directory `fsync` so a saved login survives a power cut. A failed directory
`fsync` is logged without the secret; the device keeps the published login.
This is not encryption and does not introduce a new storage abstraction.

`modems.setCredentials` verifies its request-local candidate before writing.
Rejected, unreachable, unsupported-profile and locked-out attempts never enter
the stored entries map or create a temporary credential file. They leave any
previously successful credential and its verification timestamp unchanged.
`verifyCredentials` likewise records only successful verification on disk;
failed outcomes belong to the volatile lock session. Explicit forgetting cancels
pending verification before removing the stored login, preventing a late reply
from restoring it. Existing files load without migration or automatic deletion.

The dialog sends one `setCredentials` request. Failed drafts remain only in its
mounted component state and disappear on close or device change; success clears
them. Neither Web Storage nor serialized markup holds the password. Typed
`verification` outcomes distinguish `admin_unreachable`, `credentials_rejected`
and `verified` without replacing the existing refusal vocabulary.

`modules/network/router-credentials.ts` names the public vendor defaults:
HiLink has none, generic RNDIS uses `admin`/`admin`, and other profiles require
operator input. The existing UFI read session consumes that public default;
the resolver gives an explicitly supplied credential precedence. A default is
not evidence that authentication is unnecessary. ZTE and UFI operator-login
verification remain unsupported in the current login port; no new Basic-auth
or form-login protocol is inferred from a reachable portal page.

Coverage: `modem-credential-persistence.test.ts`, `modem-credentials.test.ts`,
`router-credentials.test.ts`, and frontend `modem-credential-verification.test.ts`.
The persistence tests use a redacted captured ZTE row with injected login
outcomes, not a successful hardware password attempt.

Local gate results, the clean-base E2E comparison, and the router GPS
claim-ladder correction are recorded in
[`MODEM-CREDENTIAL-VERIFICATION.md`](MODEM-CREDENTIAL-VERIFICATION.md).

| File / field | Writer | Atomicity | Notes |
|---|---|---|---|
| `auth_tokens.json` | `savePersistentTokens` (`rpc/procedures/auth.procedure.ts:41`) | Atomic (`writeFileAtomicSync`, direct) | Persistent login tokens. Made atomic in T6 — previously routed through the non-atomic `writeTextFile`. Every write rereads the file immediately before replacing it. A correct-password login on a damaged or unavailable file gets a temporary session and writes nothing (D209: auth fails closed on a damaged token file without rewriting it); token login against it is denied. Only an explicit password change or revoke-all may replace a damaged file, after archiving the bytes it actually replaces to `auth_tokens.json.damaged-<sha256>`; on an unavailable file those two still write `{}` (nothing to archive). A failed remembered-login write falls back to a temporary session. |
| `password_hash` / `ssh_pass_hash` | `saveConfig` (`modules/config.ts:84-93`) | Atomic (rides `config.json`'s write) | These are fields **inside** `config.json`, not separate files — `saveConfig` always re-serializes them alongside the rest of the runtime state, so they get the same crash-atomic guarantee as everything else in that file. |

### Regenerable caches

All four of these are populated from the network (DNS lookups, relay-catalog
fetches, GSM operator lookups) and can always be rebuilt from scratch if lost
— a corrupted or missing cache degrades performance, never correctness. All
four now write **exclusively** through `writeTextFileAtomic` (T6); before T6
they used the non-atomic `writeTextFile` (plain `Bun.write`).

| File | Writer | Atomicity | Load-time tolerance |
|------|--------|-----------|----------------------|
| `dns_cache.json` | DNS startup and `dnsCacheValidate` (`modules/network/dns.ts`) | Atomic (`writeTextFileAtomic`) | `loadCacheFile` returns an empty cache on missing/invalid JSON. Compatible writes keep rollback's IPv4 entry separate from the exact untyped answer in one file. Rollback before a successful compatible atomic write may still read legacy mixed bytes. This does not add IPv6 streaming. See the [DNS cache key and family rules](../apps/backend/docs/agents/dns-on-the-stream-start-critical-path.md). |
| `gsm_operator_cache.json` | `writeGsmOperatorsCache` (`modules/modems/gsm-operators-cache.ts:36`) | Atomic (`writeTextFileAtomic`) | Same tolerant `loadCacheFile` path. |
| `relays_cache.json` | `updateCachedRelays` (`modules/remote/remote-relays.ts:153`) | Atomic (`writeTextFileAtomic`) | Loaded with `loadJsonConfig`. A missing file is normal until the first relay list arrives and logs at info (`missingFileLevel: "info"`). Invalid JSON warns and uses defaults; a schema error warns, keeps the valid fields and defaults the invalid ones. |

(`relays_cache.json` has one writer function; the table lists it once, not
per-call-site.)

### Ephemeral tmpfs (explicitly NON-atomic by design)

These files are either regenerated on every stream (re)start, live only for
the current boot, or are secrets that must never touch durable disk. None of
them go through `writeFileAtomicSync` — that's intentional, not an oversight,
and T6/T7 explicitly scoped them **out**:

| File | Writer | Why non-atomic is correct |
|------|--------|----------------------------|
| `/run/ceralive/kiosk-token` | `mintKioskToken` (`modules/ui/kiosk-token.ts:87`, plain `Bun.write`) | Single-use, 32 bytes of entropy, invalidated on first read. `/run` is tmpfs — gone on power-off by design; there is nothing to protect against a torn write because a torn token is simply rejected and re-minted. |
| `/run/ceralive/sim-pin.secret` | `storeSimPin` (`modules/modems/sim-secrets.ts:80`, plain `Bun.write`) | Deliberately kept OUT of `config.json` so it never gets swept up in a config read/backup. tmpfs, 0600, cleared on any auto-unlock failure — same non-durability contract as the kiosk token. |
| SRTLA IP list (`setup.ips_file`, default `/tmp/srtla_ips`) | `setSrtlaIpList` (`modules/streaming/srtla.ts:57`, plain `Bun.write`) | Regenerated from the live network-interface list on every call; a torn write is simply overwritten on the next interface change or stream restart. Feeds `srtla_send` via SIGHUP reload, not read at boot. |
| `/tmp/ceralive_restarted` (autostart marker) | `autoStartStream` (`modules/streaming/streamloop/autostart.ts:50`, `fs.writeFileSync`) | An empty marker file — its only content is its own existence. `/tmp` is not guaranteed durable across reboot on every board, which is exactly the semantic this flag wants (detect "did we already run once this boot"). |

**T7's boot sweep does not touch this category.** The orphan-cleanup regex
(`/^\.[^./][^/]*\.\d+\.tmp$/`) only matches the atomic writer's dotted temp-file
convention; none of the files above ever produce a file matching that pattern,
so there is nothing for the sweep to find or remove here — by construction,
not by exclusion logic.

### Out of scope: add-on sysext binary artifacts

For completeness (this section exists specifically so no runtime-written file
is silently missing from the audit): the add-on manager and reconciler
(`modules/addons/manager.ts:404`, `modules/addons/reconciler.ts:421-433`) also
write files — downloaded `.raw` sysext images and `.sig` signatures under
`/data/extensions/` and a cache dir. These are **not config state**: they are
multi-megabyte binary artifacts fetched from a remote URL, verified by GPG +
sha256, and staged with their own temp+rename pattern
(`.{id}.raw.{pid}.tmp`, distinct from the config-loader's convention). They
are a different persistence class entirely (installer/artifact storage, not
device configuration) and are intentionally excluded from the placement map
above and from T6/T7's scope.

## 2. Decision record: stay on hardened atomic JSON

**Recommendation: keep hardened atomic JSON files as the persistence
mechanism. Do not migrate to `bun:sqlite`.**

### Why atomic JSON is the right fit, not a compromise

- **The files are tiny.** `config.json`, `auth_tokens.json`, and the three
  caches are all small, flat, whole-file writes — none of them are
  approaching a size or write-frequency where file I/O is a bottleneck.
- **Every write is a whole-file replace anyway.** `saveConfig`,
  `savePersistentTokens`, and the three cache writers all serialize the
  entire object and write it in one shot. There's no per-key mutation pattern
  in this codebase that a database's row-level writes would actually help
  with — a database would just be a fancier way to do the same whole-object
  replace.
- **There are no query needs.** Nothing in CeraUI ever needs to filter, join,
  or index into `config.json` or the caches. Every read is "load the whole
  file, validate it with Zod, hand back the object." A query engine solves a
  problem this codebase doesn't have.
- **Human-inspectable JSON is a field-support asset, not a nicety.** When a
  device in the field misbehaves, a support engineer (or the device owner,
  or a support script) can `cat config.json` over SSH and read it directly —
  no `sqlite3` CLI, no schema archaeology, no risk of a lock held by a live
  process blocking a read. This matters concretely for a fleet of physical
  streaming boxes that don't always have a maintainer standing next to them.
- **The actual reliability gap is already fixed.** The historical risk with
  this approach was never "JSON is unsafe" — it was "a crash mid-write can
  truncate a file that was written with a naive `fs.writeFileSync`/`Bun.write`
  call." T6 closed that for every durable/cache file (`writeFileAtomicSync` /
  `writeTextFileAtomic`, all four caches + `config.json` + `auth_tokens.json`),
  and T7 closed the "orphaned temp file taking up space after a crash"
  follow-on. The write mechanism — not the file format — was the gap, and
  it's now closed with the standard write-temp/fsync/rename pattern that
  database engines themselves rely on internally.

### The `bun:sqlite` alternative — documented for a later decision, not chosen now

`bun:sqlite` is a legitimate alternative and worth recording so a future
agent or maintainer doesn't have to re-derive the tradeoff from scratch. It
offers real properties this stack doesn't have today:

- **ACID transactions + WAL-mode durability** as a built-in guarantee, rather
  than a hand-rolled temp+fsync+rename convention that every new writer has
  to remember to use correctly.
- **Per-key writes** — updating one field wouldn't require re-serializing and
  rewriting the entire object.

But those properties come with real costs that outweigh the benefit for this
workload, specifically:

- **Binary opacity.** A `.sqlite` file is not `cat`-able. Field support loses
  the "just open the file and read it" workflow that plain JSON gives for
  free — a real regression for a device that ships to end users, not just
  developers.
- **Migration effort for no runtime win.** Every current write/read site
  (roughly 14 call sites across `config.ts`, `auth.procedure.ts`,
  `remote-relays.ts`, `dns.ts`, `gsm-operators-cache.ts`, plus their Zod
  validation and test doubles) would need to move from
  `loadJsonConfig`/`writeFileAtomicSync` to SQL statements, with no
  corresponding gain: there's no query CeraUI needs to run that a `SELECT`
  would make faster than "parse the one JSON file that's already in memory."
- **No actual query-performance win for this workload.** The files are
  small enough, and always read/written whole, that SQLite's indexing and
  query planner have nothing to optimize here — they're solving a problem
  (efficient partial reads/writes over a large dataset) that doesn't exist
  in this codebase's shape.

If a future requirement genuinely needs per-key transactional writes, a much
larger config surface, or concurrent-writer safety across multiple processes,
`bun:sqlite` is the natural next stop — but that is a decision for whoever
hits that requirement, made against a concrete need, not a preemptive
migration today.

## See also

- `apps/backend/src/helpers/config-loader.ts` — `writeFileAtomicSync`,
  `loadJsonConfig`, `loadCacheFile`.
- `apps/backend/src/helpers/config-schemas.ts` — Zod schemas for every file in
  the placement map above.
- `apps/backend/src/helpers/boot-cleanup.ts` — the T7 orphan sweep.
- `docs/CONVENTIONS.md` — CeraUI-local conventions (this doc doesn't restate
  them).
