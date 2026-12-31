# CeraUI controls and device behavior

[Back to CeraUI](../README.md#features) · [Stream recovery](#stream-recovery) · [Updates](#updates-and-recovery) · [Diagnostics](#access-and-diagnostics) · [Network](#network-and-navigation)

## Live

1. Choose a capture device, built-in pipeline, test pattern or LAN input (RTMP/SRT) in the source picker.
2. In Audio, choose a source and adjust **Codec & delay**. Supported engines also offer a mixer.
3. Check **Encoder**, **Destination** and **Network** in Stream setup. Each row stays visible with a status dot, summary and edit action. There is no separate readiness bar.
4. Press **Start**. The live view shows telemetry, bitrate controls, per-link ingest statistics and **Stop**.

The status bar stays visible across destinations. It shows stream state (live, idle, unknown or offline), health, bitrate and chip temperature. Expand it for signal details and full telemetry.

## Network

- Check bonded links and Ethernet interfaces. Connect, disconnect or forget Wi-Fi networks, or configure a hotspot.
- Set the cellular APN, roaming and network type. Successful SIM PIN, PUK and PIN2 unlocks update that modem immediately over the push channel.
- A same-subnet notice never blocks a connection. The policy-route self-check and its warning are retired.
- PipeWire images never start BlueALSA. A connected Bluetooth microphone appears only if its provider matches the audio backend.

### Mobile data settings

When the device creates a SIM profile, it can reuse a manual APN and login
from another SIM if all saved profiles for that home network agree. The
dialog shows the copied notice only while the device reports it and the
manual fields still match. Editing them hides it. Restoring the saved values
can show it again. See [profile selection and limits](../apps/backend/docs/agents/a-modem-save-spends-a-reconnect-only-when-it-must.md#new-sim-profiles-exists).

For a managed modem without a blocking SIM lock or an empty slot, open APN
Help to see the steps. With a confirmed SIM and a connection to the device,
opening Help requests one published example. It needs no internet access.
The example may not fit the plan. Check with the provider before entering
anything. Help never edits settings, saves or reconnects. If the request
fails or times out, the steps remain. Closing Help, losing the connection
or changing the SIM or modem invalidates an outstanding answer. After a lost
connection Help says so, also once it is back, until Help is opened again.
Turning a phone rebuilds the dialog. Help stays open and requests the example
again.

Save closes the dialog when the device has accepted this save and reports every
setting that was sent, including a changed usage limit or cycle day. A report
that comes before the answer does not close it. A refusal keeps it open. The
device stores the connection settings before the usage limit and cycle day. If
it refuses only those two, the dialog says that the connection settings are
saved. A failed write can leave part of a save stored, and the dialog says that.

A save that nothing confirms is shown as unclear, not as accepted. **Check
again** then compares it with what the device reports. If no answer came, that
settles it only when the report is news: the device did not report those settings
when they were sent, and no earlier save was open.

### How modems appear

Open **Details** and select **Radio health** to see the last readings and
recent history. The panel doesn't change the modem or the bond. Two failed
checks tell you the test didn't get through, not that the stream stopped.
Keep the modem connected during a stream. See [radio health](RADIO-HEALTH.md).

New hardware remains visible while modem services probe it. After two authoritative misses, only strong cellular evidence keeps a disabled **Not controllable** row.
Descriptor-only guesses stay hidden until unplugged, even across monitor restarts.
Bluetooth descriptors alone never qualify. Wireless admission requires the full RNDIS triplet `e00103`; `ID_MM_DEVICE_IGNORE=1` always excludes the device.

## Settings

Open a dialog to manage cloud access, the LAN password, SSH, logs, updates, power or version information. Enable RTMP and SRT inputs separately.
[Software Updates](DEVICE-UPDATES.md#compact-software-updates-dialog-exists) groups system and kernel checks in the footer and keeps package refresh separate. Preflight refusals report their reason and clear the progress overlay. For the later latch release after acceptance, see [D8 Known gaps](agents/the-device-update-system.md), item (c).

A dev-only DevTools destination is available in development builds.

The SSH-at-boot choice is stored in the existing device config and restored on
each OS slot after password sync. Temporary Start/Stop remains independent.
See the [SSH persistence contract](../apps/backend/docs/agents/dev-mock-seams.md#ssh-boot-persistence-is-a-second-axis-not-a-side-effect-exists).

## Stream recovery

[Start and Stop](START-LIFECYCLE.md) distinguish an unanswered request from a refusal. A 75-second timeout does not permit a blind retry. The 90-second watchdog can leave the outcome unknown; use the band’s Stop. [Automatic starts](START-LIFECYCLE.md#dispatch-checks-and-automatic-waits-exists-host-tested) can wait for modem recovery. [Launch protection](START-LIFECYCLE.md#launch-record-and-restart-hold-exists-host-tested) survives restart. On an unscoped engine, rollback after an uncertain dispatch can stop another stream. These are host tests, not board proof.

If the video input changes during Start, CeraUI can try once more after it
confirms the previous launch has ended and the engine is idle. Stop cancels
the retry. If the input changes again, check the camera and cable before
starting again.

**Video source detected again** means a missing source is back in the
device list. Check for a moving picture at the receiver. The stream can
still be on black standby. See [capture events](../apps/backend/docs/agents/capture-events.md).

**Streaming settings RPC [EXISTS].** Settings clients can save the producer's
balancer selection or clear a saved codec with `video_codec: null` for the next
start. Saved keys, defaults and passthrough choices remain unchanged. See the
[settings contract](../apps/backend/docs/agents/streaming-rpc-procedures.md#format-settings-exists).

**Live picture changes [EXISTS, host tested].** If the engine keeps streaming
but cannot confirm the picture, Live says “Change not confirmed.” The attempted
settings are not saved. After a lost Apply reply, CeraUI checks the save and
the current stream separately.

It can pick up a new stream without waiting
for it to end or sending the old change again. If the new stream is stuck
stopping, Start becomes available once the engine confirms release and
local cleanup finishes. An old Stop never targets the new stream. See
[Apply recovery](../apps/backend/docs/agents/apply-now-config-change-transaction-staged-persistence.md).

**Audio input backend [EXISTS; hardware qualification owed].** Capable engines
can receive saved inputs and tracks, with gain, mute and delay updates while a
mix session runs. The single-source default retains its existing engine path.
Live uses the inputs the engine accepted and the values it confirmed,
not later choices saved for the next Start. See the
[audio input contract](../apps/backend/docs/agents/streaming-rpc-procedures.md#audio-inputs-exists)
and the [mixer contract](agents/live-screen.md#the-audio-cards-mixer-exists).

**USB camera audio [EXISTS].** On a pipeline that supports audio, a new
Start with Auto and no mix inputs can wait up to four seconds if the listed
camera has no unique microphone match. Only a current match on the same
USB device qualifies. Start refuses a late match it can no longer verify
before dispatch.

Retries share that window. Stop cancels the lookup.
The limit covers the lookup, not the whole Start. Without a match, this
Start sends neither a device nor an audio mode. That differs from choosing
**No audio** (`mode: "none"`). A saved mix skips this wait and can run
without a camera mic. See the
[Auto audio contract](../apps/backend/docs/agents/auto-audio-same-physical-device-only.md).

## Updates and recovery

Read [update eligibility](DEVICE-UPDATES.md#d8-stream-admission) and [known gaps](agents/the-device-update-system.md) before changing admission. An enabled Start is not permission to interrupt a commit. The legacy Packages path lacks orchestrator admission and cellular gates.

A scoped refusal never retries legacy; an older backend can ignore scope. Reload a mismatched tab. Check [kernel staging](DEVICE-UPDATES.md#kernel-contract-partial----backend-host-proof) separately from the [mocked dialog](DEVICE-UPDATES.md#kernel-update-dialog-exists----browser-tested). Neither proves physical rollback.

Wire success does not prove a new backend is running. During pending-success maintenance avoid Check and Install, preserve evidence and repair storage before restarting. See [package and slot recovery](UPDATE-RECOVERY.md), [OS staging limits](UPDATE-RECOVERY.md#os-staging-recovery-partial--fixture-proven-board-re-drill-owed) and [notice limits](DEVICE-UPDATES.md#notifications).

Add-on mutations preserve request-owned process-group evidence even when Bun loses
the spawn handle: a checked Bash launcher records its identity before helper exec,
and recovery probes that group before descriptor jobs. Normal handles never read
the per-request `/run` file; unreadable/invalid identity remains unknown. This is
host-tested, not installed qualification. See [launcher contract and limits](agents/add-on-subsystem.md).

## Access and diagnostics

See [sign-in draft lifetime](agents/auth-state-connection-store-consolidation.md#sign-in-interaction-lifetime-exists), [device logs](../apps/backend/docs/agents/device-logs.md), [journal readers](../apps/backend/docs/agents/device-journal-reader.md) and the [System Logs view](../apps/frontend/docs/agents/system-logs-view.md#7-code-map-exists).

**Events [EXISTS].** If a gap appears while you browse older events and
Retry is shown, the new-event count is a lower bound or unknown until
the missing events are accounted for.

**Full log files [EXISTS].** If the browser cannot start a full log download,
System Logs offers Retry for that log. Retry fetches it again.
After a reconnect, the System Logs boot list refreshes so **Running now**
matches the device's current boot. See the [System Logs contract](../apps/frontend/docs/agents/system-logs-view.md).

**Support bundle backend [EXISTS].** Authenticated local clients can preview a
manifest and download a bounded, redacted support bundle. Privacy validation
finishes before a download ticket is issued; a secret colliding with structured
metadata refuses the operation. This reduces sensitive data without guaranteeing
an anonymous file. See the
[bundle contract](../apps/backend/docs/agents/device-log-bundle.md).

**Boot version context [EXISTS].** After revisions initialize, the backend records
one structured `device started` line with the running versions, journal boot ID,
OS image, active slot and board. Optional unreadable sources remain null; RAUC
does not block startup. See the
[version contract](../apps/backend/docs/agents/a-version-an-operator-reads-must-be-a-live-read.md#boot-version-context-exists).

## Network and navigation

**Modem configuration acknowledgement [EXISTS; host-tested].** Automatic APN,
credentials and operator selection are normalized before NetworkManager writes.
`modems.configure.applied` reports the saved values, including automatic APN
disabled by the device capability gate. See the
[modem save contract](../apps/backend/docs/agents/a-modem-save-spends-a-reconnect-only-when-it-must.md#applied-configuration-receipts-exists).

**Destination navigation [EXISTS].** The desktop rail and mobile dock accept
successive destinations without a wall-clock throttle, including in e-ink mode.
The navigation store still ignores the current destination and blocks active
transitions. Frozen-clock regression coverage lives in
`apps/frontend/src/main/navigation/Navigation.test.ts`; browser navigation keeps
the [existing state-based assertions](../apps/frontend/tests/e2e/PLAYBOOK.md#navigateto-helper).

**Wi-Fi credentials [EXISTS].** The backend sends station names and passwords
over the system bus and hotspot values through the guarded keyfile writer,
not as command arguments. NetworkManager still saves profiles for reconnects.
See [station credential transport](../apps/backend/docs/agents/every-wifi-mutation-shares-one-adapter-lock.md#station-credential-transport-exists).

**Wi-Fi incarnation binding [EXISTS; backend enforcement pending].** Local status may
include an optional opaque radio lifetime token. Hotspot requests accept it
without enforcing it. The frontend binds hotspot drafts and acknowledgement to
the selected device, token, connection and dialog session.

Ordinary status
patches preserve edits; replacement reloads the details and withdraws consent.
Tokenless rows retain read-only display and Stop, while guarded actions wait
for identification or a device software update. NetworkManager behavior is unchanged.
Only coherent evidence bound to the current row and observation may supply
the token; pending or failed observations omit it.

Asynchronous config and mode
frames echo the token captured at dispatch; RPC replies and hotspot start/stop
frames retain their existing shapes. Remote status and settlement frames strip
the token. G1-G5 qualification is not claimed.
See [the additive protocol contract](WIFI-INCARNATION-PROTOCOL.md).

The [frontend binding contract](HOTSPOT-DRAFT-BINDING.md) includes
compatibility limits and the EN/es-419 release documentation handoff.

Generic raw capture inputs now have an honest, non-streamable **Raw video** row
rather than a false Cam Link identity. Both consumers use `@ceraui/cerastream`; see [publication and rollout](RAW-CAPTURE-CLASSIFICATION.md).

## More device controls


### Encoder and source switching

- **Encoder bitrate**: finish typing before leaving the field. The slider follows
  the completed edit, and Save applies the device limits to the typed value.

- **Live session source switching**: the cockpit can offer engine-reported
  synthetic fallback legs alongside capture legs without adding devices to discovery.
  It retains the legacy two-capture gate when the engine lacks the contract.
  Explicit empty rosters offer no switches; legacy unknown rosters have a distinct
  notice. The [U6 hardware drill](LIVE-SESSION-SWITCHING.md) remains 0/10.


### Credentials and app layout

- **Verified dongle credentials**: login submission verifies before saving to the
  existing permission-protected store. Failed attempts preserve a previous saved
  login; failed drafts remain only until the dialog closes. Portal reachability
  and rejected authentication have distinct messages in all ten locales.
  Router diagnostics remain reachable even without writable settings. See
  [`CONFIG_PERSISTENCE.md`](CONFIG_PERSISTENCE.md) for protocol limitations.

- **Progressive Web App**: if the installed app starts offline, the retry screen
  gives way to the cached app as soon as it loads. Opening the app does not
  mean it has connected to the device.
- **Internationalization**: 10 languages with full RTL support
- **Touch/kiosk mode**: `?mode=touch` URL flag scales touch targets to 44px minimum
- **Responsive**: desktop and mobile layouts with a persistent bottom HUD dock on mobile

### Stop acknowledgement

- **Acknowledged stream stops**: the backend reports a stop only after cerastream
  confirms it is idle; an unrelated in-flight engine request cannot swallow Stop
  while the media session continues in the background. The request and cleanup
  budgets leave an explicit margin inside the existing 12-second bound, and a
  late, undispatched connection is closed without sending a stale stop.
  Failed stop IPC also completes local cleanup without claiming engine idle;
  restoration reconciles that state before admitting its one restart. Live
  composition disable now uses staged transactional reconfiguration rather than
  a save-only acknowledgement. The companion engine correction is released in
  cerastream 2026.9.5; CeraUI 2026.9.3 prepares the consumer release. Released-build
  product-path qualification remains separate from the candidate evidence; see
  [composition lifecycle evidence](COMPOSITION-LIFECYCLE.md).

### Radio and hotspot ownership

- **Capability-gated AP+STA WiFi**: proven radios can keep their station link while
  hosting a hotspot; unsupported or unreadable drivers retain the honest exclusive
  switch. The deterministic virtual interface is type-checked before reuse, and
  adapters with temporarily unresolved hardware identity remain visible as
  degraded rows rather than disappearing. Physical-radio validation is still
  pending; see
  [`docs/AP-STA-CONCURRENT-MODE.md`](AP-STA-CONCURRENT-MODE.md).
- **Internal radio lifetime evidence [EXISTS]**: coherent kernel witnesses,
  pair-scoped caching and duplicate classification run as detached, bounded
  sysfs observations. Legacy discovery keeps main's independent per-call behavior;
  its proposed scheduling bound moves to the later enforcement change. No new
  external process runs. WiFi status and hotspot behavior are unchanged,
  including prepare/start for unresolved radios. See the
  [backend identity contract](../apps/backend/docs/agents/wifi-adapter-identity-is-the-permanent-mac.md).
- **Hotspot profile ownership [EXISTS]**: a replacement adapter no longer inherits
  another adapter's saved hotspot credentials through a reused interface name
  or UUID hint. Current and historical owners remain protected while absent;
  evidence-based orphan migration and unresolved-radio prepare/start remain.
  See the [ownership contract](../apps/backend/docs/agents/wifi-adapter-identity-is-the-permanent-mac.md#hotspot-profile-ownership-exists-host-tested-only).
- **Hotspot reconciliation [EXISTS; host-tested only]**: one logical-owner lock
  serializes policy, Stop, mode changes, identity transfer and bounded boot
  restoration. An observed lost hotspot is restored up to three times while
  its saved intent remains on; Stop keeps it off. Confirmed-absent history is
  pruned; failed reads retry without granting AP teardown authority. Retained
  first-start cleanup also runs through that owner lock; Stop consumes it before
  reporting, and persisted creation instances recover safely after a service restart.
  See the
  [lifecycle contract](AP-STA-CONCURRENT-MODE.md#logical-owner-reconciliation-exists-host-tested-only).

### Health, preview and codecs

- **Device Health telemetry**: memory, per-cluster CPU frequency, DDR bus load,
  GPU load, and (on the vendor kernel) per-core decoder load, alongside the
  existing SoC temperature and load-average traces. Every signal is omitted
  rather than fabricated when its kernel interface is absent. A newly signed-in
  browser receives the latest completed device-stats reading immediately rather
  than waiting for the next periodic sample.
- **Media-load detail**: the compact per-core hint uses the driver's reported
  encode/decode/JPEG/RGA inventory. MPP load and utilization remain separate,
  including values above 100%; **Media details** opens the full bound-session
  and provenance view. Older devices keep their percentage/busy/idle/unavailable
  display. Both-board visual validation remains outstanding; see
  [`docs/ENCODER-LOAD.md`](ENCODER-LOAD.md).
- **Hardware preview encoding**: on capable boards (RK3588), Settings →
  Streaming chooses software or hardware encode for the local preview, from the
  next stream on. Live shows which one the running stream uses, or why it fell
  back when the board's encoder plugin is missing or rejects a setting. A warning
  triangle marks the collapsed Preview card only on fallback. See [`docs/DEVICE-STATS-VALIDATION.md`](DEVICE-STATS-VALIDATION.md)
  for the outstanding board-validation checklist (open, unrun as of writing).
- **Engine-owned codec offering**: the Encoder dialog reads the live per-codec
  encoder ladder published by cerastream, including explicit 4K60 qualification
  state. Older snapshots retain a golden-pinned board fallback rather than losing
  their encode ceiling.

### Link health and client sharing

- **Per-uplink health**: bounded device-specific checks feed default-route
  election. Host election prefers device-bound repository HTTPS, retaining an
  ordinary-connectivity fallback when no NIC passes. Apt waits for route repair
  and a fresh unbound family check before dispatch; see
  [host uplink policy and limitations](HOST-UPLINK-ELECTION.md).
  Generic gateway checks race the first IPv4 and IPv6 targets with a 250 ms
  stagger instead of walking every DNS answer serially, while active SRTLA links
  use passive RTT/NAK telemetry instead of competing probes. Captive portals
  remain visible as degraded links.
  An update-specific, stateless selector also has fixture-proven APT/OS host
  checks per uplink and address family. Live first-party deployment validation
  awaits the update infrastructure; see `docs/HOST-UPLINK-ELECTION.md`.
- **Flow-sticky client sharing**: the backend assigns new hotspot/shared-LAN flows
  across healthy uplinks while preserving established-flow affinity and keeping
  locally-originated SRTLA traffic outside its NAT path. The image carrier is the
  remaining deployment dependency; see [`docs/UPLINK_STEERING.md`](UPLINK_STEERING.md).
- **Streaming-first client shaping**: while live, locally-originated SRT/SRTLA
  traffic occupies an uncapped priority band and only steering-marked client flows
  receive an adaptive CAKE/HTB ceiling. See
  [`docs/UPLINK_SHAPING.md`](UPLINK_SHAPING.md).
