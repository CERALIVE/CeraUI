## LIVE SCREEN: CONTRACT AND DESIGN BRIEF [EXISTS]

This file is the target structure of the Live destination, written before any
of it was built.

Status: all six changes below have landed — the regions, both orders, the Live
bar, the two-column layout and the preview's open state exist as described, the
layout, the opacity and the second input change while live, the Encoder
dialog has the automatic format, the adaptive switch and the route line, the
Audio card has a strip per input, the second input is placed on the preview,
and the final design pass has set the rules in "The final design pass" below.

How to read it:

- A sentence that starts with **Today** describes a constant, a document or
  what a test asserts at `origin/main` cf14b600, and cites one `path:line`. If
  the file has moved on since then, find the line again by its symbol name.
- Every other sentence is a requirement ("must") or a design decision for the
  changes below.

The changes that implement this file, in order. Each must flip the label of the
part it builds to `[EXISTS]` in the same change.

1. Recompose the Live screen into the program desk, the cards and the Live bar.
2. Let the layout, the opacity and the second input change while live.
3. Replace the Passthrough and Codec selectors in the Encoder dialog with an
   automatic format, one adaptive-bitrate switch and one line that says what
   the device will do.
4. Show an audio strip per input in the Audio card.
5. Place the second picture input on the preview.
6. Do a final design pass on the Live screen and the Encoder dialog.

Design authority: [`.impeccable.md`](../../.impeccable.md) for the look,
[`DESIGN.md`](../../DESIGN.md) for truthfulness and structure, and
[`PRODUCT.md`](../../PRODUCT.md) for users and principles. The surface mode is
**Operate**: the operator completes a task, so scanability, consistency and the
real usage scene come before expression.

### The fixed structure

The regions, their order, their test ids and what each control does are
settled. The changes above must implement them and must not reopen them.
Design work covers hierarchy, spacing, typography, color within the design
tokens, motion, copy tone and states.

#### Regions

| Test id | Must hold | Must render |
| --- | --- | --- |
| `program-desk` | The preview (`preview-disclosure`) and, after it, `layout-controls`. While live, also `LiveSummaryStrip` and `LiveSourceSwitch`. | In both cockpits. |
| `layout-controls` | The controls of `CompositionCard`. | When the engine advertises the `composition` feature. |
| `audio-card` | Idle: the `source-audio` block. Live: the mixer strips. | Idle: when the `source-audio` block renders. Live: when the engine advertises `audio_mix`. |
| `output-card` | The encoder row and the destination row of the stream setup, with the bitrate-ceiling chip (the bitrate in the encoder summary, tappable) and the destination traffic light. | Idle, when those rows render. |
| `connections-card` | The network row. | Idle. |
| `telemetry-card` | `StreamTelemetryStrip` and `IngestStats`. | Live, and in the post-stream summary window. |
| `live-bar` | Idle: compact readiness, actionable disclosure when needed, and Start. Live: `BitrateAdjuster` and Stop. Summary window: Done, its primary action. | In both cockpits. |

These test ids must keep their names and meaning: `idle-cockpit`,
`live-cockpit`, `source-section`, `source-audio`, `open-audio-dialog`,
`stream-setup-chain`, `setup-row`, `preview-disclosure`, `composition-card`,
`composition-stale-notice`, `live-roadmap`, `live-summary-strip` and
`summary-done`. No region may be added beyond the table above. The Live bar
and its portaled confirmation also expose `live-bar-stop`, `live-stop-confirm`,
`live-stop-keep` and `live-stop-end` for locale-independent test drivers.

#### The layout while live [EXISTS]

- While live, the six layout radios, the opacity control
  (`composition-alpha-control`) and the second-input select
  (`composition-secondary`) stay enabled. Each change is sent as
  `streaming.setConfig({ composition, apply_now: true })`, so the backend runs
  it as an apply-now transaction and keeps it only when the engine reports it
  applied. The opacity is sent once, as one change, when the drag is
  released, when the last held adjusting key (arrows, Home, End, PageUp,
  PageDown) comes up, or when focus leaves the slider; never once per step.
  Releasing any other key (Shift, Escape, Enter) neither sends nor ends it.
  A key is released by its physical key (its code), so a keyup that reports a
  different key, such as a shifted Numpad4, still ends the adjustment.
- Until the engine answers, the new value shows as the choice and the controls
  are busy. Any apply-now change in flight, from this card or from the Encoder
  dialog, holds the controls.
- A refused or reverted change puts the previous value back and shows the
  engine's reason, as keyed copy, in an alert below the controls, so a late
  answer never moves a control the operator is touching.
- Turning composition on or off still applies at the next start:
  `composition-enable` stays disabled while live, with `composition-locked`
  beside it.
- Idle, a change is the plain save, without `apply_now`.

#### Idle order, inside the `idle-cockpit` root

1. `program-desk`: the preview (`preview-disclosure`), then `layout-controls`.
2. `source-section`, its source rows shown as framed options, and inside it,
   after the rows, `audio-card`.
3. `stream-setup-chain`, holding `output-card` (the encoder row and the
   destination row), `connections-card` (the network row) and, last,
   `live-bar`.
4. `live-roadmap`.

**Today** a unit test expects the idle order `source-section`,
`preview-disclosure`, `stream-setup-chain`, `live-roadmap`
(`apps/frontend/src/main/live/IdleCockpit.order.test.ts:50-55`). **Today** an
end-to-end test expects `preview-disclosure` and `source-section` to share a
parent element (`apps/frontend/tests/e2e/liveview-preview.spec.ts:166-169`).
The recomposition must change both expectations and list each one before and
after in its pull request.

**Today** an end-to-end test, after it selects a source, expects one
`open-audio-dialog` inside `source-audio` and expects it to open the Audio
Settings dialog (`apps/frontend/tests/e2e/live.spec.ts:76-86`). `audio-card`
must contain the `source-audio` block with its ids unchanged.

#### Live order, inside the `live-cockpit` root

1. The status banners of `LiveCockpit`. This work must not change their content
   or the conditions that show them.
2. `program-desk`, with the preview, `LiveSummaryStrip`, `LiveSourceSwitch` and
   `layout-controls`.
3. `audio-card`, when the engine advertises `audio_mix`. It holds the mixer
   strips. Without `audio_mix`, the live audio line and its level meter must be
   shown in `LiveSummaryStrip`.
4. `telemetry-card`, with `StreamTelemetryStrip` and `IngestStats`.
5. `live-bar`, with `BitrateAdjuster` and the Stop button, or the Done button
   in the post-stream summary window. In that window `telemetry-card` is headed
   Summary, with a close button (`summary-close`) beside the heading that does
   what Done does.

After playback is confirmed, the summary header opens Audio Settings. Only the delay is
editable there. **Apply and save** sends a delay-only write, and the receipt
must confirm both application and persistence. If the stream started with
**No audio**, or the running audio mode cannot be confirmed, **Save for next
start** changes only the saved delay. An unconfirmed mode is not labeled
**No audio**, and a saved source never proves the running mode. New or reconnecting tabs
seed the slider from saved config. A refusal keeps the saved delay; a negative
delay not supported live is saved only by stopping and using the idle dialog.
The dialog reports the completed action's outcome even if the audio mode
changed while it was pending and the next action now has a different label.
The codec, source and engine audio backend cannot be changed from this live
dialog. The existing idle **Codec & delay** entry and Save behavior are unchanged.

**Stream-first Live layout [EXISTS].** Below 1024 px, the order while live is
alerts → Stream glance → program desk → Audio (when supported) → engineering
telemetry → fixed Live bar. At 1024 px and wider, the glance is hidden and the
two-column layout above is unchanged. The width rule includes landscape
phones, 768 px tablets and the 800×480 kiosk; the kiosk still uses its rail
chrome and bottom-aligned bar. Alerts and Stop must fit at all these sizes.
Below 1024 px on landscape screens 420 px tall or shorter, the live glance
uses two columns and tighter spacing to clear the fixed bar.
The glance chunk is requested only for confirmed Live below 1024 px. The
bitrate sheet body loads on first open through the dialog registry; the inline
adjuster and the phone's trigger stay in the fixed bar.

The Stream glance and IngestStats share rows named by `getLinkNames()`, the
same projection the HUD and Network use. Row identity uses the published
`link_id`; colors reserve the current HUD slots before assigning any remaining
slots in stable identity order. Link bars show
shares of reported, measured SRTLA wire traffic (`bitrate_bps`); measured zero
has no fill. Allocation weight is a separate diagnostic, not a traffic reading.
A fresh positive rate means sending; fresh zero means idle; missing rate is
unknown. Waiting for a watcher's first snapshot, an explicit empty roster,
stale sender data (the whole feed, not a single link), telemetry unavailable
(including non-bonded transports) and a lost device connection have distinct
copy. A replaced control socket must deliver new evidence before readings can
look fresh again. Even after reconnect, the producer expires a silent sender's
cached measurements at the stats-file age limit. Stale readings raise an
observation warning, not an outage; only fresh sender connection state can
raise All bonded links down. After a Start seen by the cockpit, Live gives the
bond one registration window (the HUD's five-second staleness threshold).
The first connected link ends that grace immediately. Opening or reloading
the cockpit into an already-live stream never starts a new grace. The backend
keeps the same rule for its own alarm: while every link of a newly started
sender is still registering (at most five seconds), bond activity is unknown,
not zero. It also publishes each sender report as it arrives, about once a
second, so the first connected link and every Session Summary sample arrive
without waiting for the five-second heartbeat.
The headline stays Sending for a fresh aggregate
(including zero), otherwise Target or a dash. Session Summary peak and average
use fresh measured samples only, never Target. With no measurement both
display a dash. The summary tiles follow the card's width, not the window's:
five in a row only from a 48rem card (`@3xl`), where every tile still fits its
padding, icon and the widest one-word caption or value (TRANSFERRED is 85 px
at `text-xs`, 999.9 Mbps 80 px; five need about 43rem). A narrower card uses
two columns and Transferred spans the row. Captions wrap only between words,
values stay on one line, and a value with a Latin unit is an LTR isolate, so
Arabic reads 999.9 Mbps as the Live glance does. The contribution header and
the live per-link table use `text-xs` as well, so no text in the card is 10 px.
Link names are never clipped. Each line of the live table wraps on its own
content, not on a breakpoint: the link cell never shrinks below its longest
unbreakable word (a 15-character interface name such as `enx0c5b8f279a64` is
108 px), and RTT, NAK and Allocation keep fixed tracks at the line's end. When
both no longer fit side by side, that line's readings drop below its name and
stay in the header's columns. Long carrier names wrap rather than clamp. Below
the session tiles, the per-link header and its rows share one card rule: from a
24rem card (`@sm`) the name sits in a 9rem column beside Share, NAK and RTT;
a narrower card gives every name, the header's included, its own line, so Share
keeps the 88 px CONTRIBUIÇÃO needs. `ingest-stats.spec.ts` sweeps 320-1280 px
and narrow cards in a wide window after a real Start, during Live, and after
Stop, holding every line to its row and card and every reading to its column.

The health HUD shows Unknown when bond activity is unknown and no other
observation establishes a fault. Bond detail clears even if another fault keeps
the health verdict unchanged. Loss of observation never announces recovery;
the recovery toast waits for a confirmed Healthy verdict after a confirmed fault.
The sender's `stats.update` normally arrives once per second. An explicit loss
of the control subscription invalidates activity immediately; silence expires
it at the existing five-second limit. After a gap in an otherwise healthy
bond, require two all-up pushes no more than two seconds apart (the normal
interval plus one missed push) to restore Healthy. A fresh report showing a
link down still applies immediately, and one fresh all-up report after a
confirmed link fault restores Healthy. This does not change rate freshness,
the stats-file fallback or the sender wire format.

`telemetry-card` keeps `StreamTelemetryStrip` and `IngestStats` mounted in
Details while live. It starts folded below 1024 px and remembers the choice in
`ceraui.live.detailsOpen`. At 1024 px and wider and in the post-stop summary,
Details opens without a toggle, without overwriting that choice or remounting
the session sampler. Activating the summary toggles the visible disclosure
and saves that choice even if the viewport immediately crosses 1024 px.
Browser Find and direct changes to the disclosure do not save a choice.
The header's state chip keeps its whole label on one line. Below 640 px a shown
chip visually hides the subtitle, and confirmed live also hides the title until
it has focus; both stay in the accessibility tree and the title in the heading
outline. With no chip (unconfirmed and not streaming) both stay visible. The
preview's title row wraps, and below 640 px the toggle's own box is 44 px tall,
so it takes no taps from the disclosure summary above. Its height must not
animate across 640 px: that moves a page already scrolled past the row
(`live-phone-fit.spec.ts`). Below 640 px the bitrate-limit
button opens one adjuster in a bottom sheet. At 640 px and wider it is inline
beside Stop; resizing an open sheet closes it and focuses the inline slider
because the trigger is no longer present. Ordinary dismissal restores the
trigger; resizing back with focus on the inline control transfers it to the
trigger. Both use the same live RPC and draft.

`telemetry-stop.spec.ts` must exercise the real Live entry: header states,
truthful glance, 639/640 and 1023/1024 transitions, sheet edit/refusal/focus,
Stop and alert fit including short landscape/kiosk, and the real session
rollup visible after Stop even if Details was never opened.

#### The Live bar

- `live-bar` must stay fixed to the bottom of the viewport on every screen
  size, directly above the mobile dock when the dock is shown.
- `LiveView` uses one `assessStart()` decision for the bar and Start activation.
  Ready means the current local checks and payload assembly passed, not that
  the device or receiver will accept the stream. Lifecycle, gateway, audio
  inventory (typed and legacy), and update evidence each require their own
  admitted receipt on this connection. A lifecycle-only reconnect push cannot
  renew other fields from the retained snapshot. Disconnect withdraws those
  facts; required unknown evidence yields “Checking readiness…” unless another
  blocker is known. Starting, stopping, live and unconfirmed states take
  precedence over idle remedies. The idle preflight has no Stop route, even
  when a live lifecycle receipt arrives ahead of the live boolean.
- A current `committing` or `restarting-services` refusal shown in the update
  band also disables Start. A previous typed refusal is historical guidance, not
  a new veto. Neither `downloading` nor `awaiting-idle` disables Start on its
  own. The backend still owns D8 and can refuse an otherwise Ready start.
- Live is the only Start entry; there is no window callback. A Start queued
  behind a composition write rechecks the same admission when the write
  settles. Only its own local Starting state is ignored. A changed socket,
  superseded attempt, or failed admission cancels it before any Start request.
  A fresh idle receipt alone does not cancel it. A cancelled attempt clears
  without reporting a device failure.
- One blocker shows its reason and fix side by side. Several show a localized
  count, the first available fix and “Show all”. The disclosure above the bar
  lists every known reason (Source, Audio, Network, Destination, Engine, then
  an update refusal) and provides an action when there is one. An offline
  engine and a refusing update have no fix. Start is natively disabled and neutral
  when unavailable, described by the first fix's reason or current status.
- “Before you go live” stays below the sticky chrome with one bounded scroll
  region and a visible scroll cue. Only touches that start inside the list
  are excluded from page pull-to-refresh. Opening focuses the heading;
  Tab visits the panel fixes before returning to the bar controls, and Escape
  returns to the disclosure. Keep surviving focus. On removal or disablement,
  recover only if the bar owned focus. If the idle bar is replaced, focus the
  Live heading, not Stop. Source/Network
  navigation closes the disclosure; the Destination dialog owns its own
  focus. `LiveView.focusStartOrPreflight()` serves Start recovery without
  clicking Start or guessing a selector.
- Live, it must show the bitrate control and Stop.
- At every width (phone, kiosk and desktop), the Live bar's Stop opens
  "End the stream?" with Keep streaming (initial focus, the bottom button
  on a phone) and End stream. End stream immediately requests Stop once,
  only for the still-live session that opened the dialog. Stop cannot open
  the question based on status from a previous connection. A current-link
  live boolean counts whether it came from a push, reconnect hydrate or
  watchdog read, once the connection is up. A newer live flag can precede the
  lifecycle update at the start edge, and live reconfiguration can still be
  stopped. An explicit `true` on this connection keeps Stop usable while the
  device reports `stop_failed` or `reconciling`. That retained flag is not
  live evidence. Show “Stream state not confirmed” in the existing polite
  status region instead of the header chip, the “Now streaming” label and
  the phone's sending verdict. Quarantine takes precedence. Keep the
  cockpit mounted without starting a session summary. A live flag and a `stopping`
  report from the current link show **Stopping...** in the header and disable
  the Live bar's Stop, even if this tab did not send the request. Reconnect
  hydration restores that display without sending a Stop. Neither fact
  can be carried over from the previous connection. Both receipts must
  follow the last explicit false, `idle` or `starting` receipt. A missing
  pair does not show pending. Hydration allows at most one fresh read
  after supersession and never takes stream facts from discarded replies.
  One persistent polite status region announces **Stopping...**
  without repeating it on unchanged status.
  If pending Stop disables the focused button, focus moves to the
  Live heading unless it has already moved elsewhere.
  Applying a live setting or repeating the current uncertain phase keeps an
  open question. Entry into an uncertain phase, `idle`, `starting`, `stopping`,
  loss of the live flag, or a connection drop invalidates it.
  Keep streaming and Escape close it without stopping and return focus to Stop,
  or to the main content landmark if Stop is gone or unavailable. A backdrop tap
  does nothing. The recovery/unconfirmed band's Stop and the stop watchdog's
  Retry remain one tap, without confirmation.
- While it is mounted, the document's `scroll-padding-bottom` is the bar's
  height (plus the mobile dock below desktop chrome), so a control reached with
  Tab or scrolled into view stops above the bar, never under it (WCAG 2.4.11).

#### Link names

Live, the HUD and Network's Bonded Links use one label projection from
`getModems()` and `getWifi()`, not the aggregate `getStatus()` inventory. A
standalone modem update must change all three. A modem reads "carrier · short
model", or just the model when no carrier is reported. Roster order, modem id,
and the interface suffix do not identify a SIM slot. Only an explicit device
slot label can name a slot. An otherwise identical modem gets a distinct
hardware-port hint where available, or its ifname when the hint is missing or
shared. After seeing a collision, the tab keeps the shown discriminator and
Network correlation when a sibling is unplugged. The cache retains all present
qualified modem identity/name pairs and up to 256 recently seen absent pairs.
Stable hardware keys are compared verbatim; when a row has only an ifname, the
UI cannot establish continuity across a rename.

A joined radio reads "Wi-Fi · network", with a radio hint for a shared SSID.
Ethernet and MAC-named adapters use their inventory labels, `usb<N>` reads
"USB tether (usb<N>)", and unrecognized names stay literal. Naming does not
decide bond membership. Live shows a distinct ifname beneath a name; the
session summary uses the observed names and identity as described in
[Ingest hardening](ingest-hardening.md).

#### Start refusals end in an action

A Live Start refusal and its device notice share one presentation per attempt.
If the RPC cannot present the failure, the device notice remains available.
Other clients and the device's logs and event history are unchanged.

LiveView computes the readiness projection (including an implicit sole camera)
for the Live bar. Try again re-reads the same gates at the tap and at dispatch,
and checks for a settled idle lifecycle and the current refusal's identity. It
is not offered for post-connect timeout, unresolved Stop, or a known engine
state conflict. If conditions change after the toast appears, a blocked tap
keeps both the toast and View logs and focuses the current preflight, or the
Live heading when the stream outcome is unresolved. Dismissing a current
refusal uses that same focus path without sending a request. Network opens
the modem controls; Stream setup focuses the card heading. Retry rebuilds
the payload from the current assessment and checks the accepted config
generation and resolved destination against the refused Start, even if
settings changed before the refusal arrived. A changed destination requires
a fresh Start from the bar. The update refusal retains its wait message.

Layout: the actionable refusal has its own toast stack above the Live bar and
dock. An open preflight checklist publishes its own height so the toast also
clears it. The fixed checklist budgets for the measured header, top bands and
update badge so its heading can receive visible focus. On short phones with
multiple blockers, the document scrolls the Start bar, checklist, and same
refusal card in flow. The sticky header and fixed dock have scroll clearance;
one surface cannot push the other above the viewport. Later device notices
cannot push the refusal away.
When a live receipt replaces the focused idle bar, the Live heading stays
visible while it owns focus, including in the compact portrait and landscape
header layouts. Focus never lands on Stop.
On narrow phones, the auto-selected camera sentence wraps even an unbroken
device name without hiding Change. The Start preflight paints the full
blocking reason rather than clamping it.

A repeat belongs only to the retry's generation and must arrive less than two
minutes from dispatch on the monotonic clock. A fresh Start, observed running
stream, or proven non-dispatch clears that record. Restart box opens the
existing Power sheet only; reboot still needs its own confirmation.

#### Screen sizes

- At 1024 px and wider the screen must have two columns: `program-desk`, then
  `stream-setup-chain` and `live-roadmap`, on the left; `source-section` (with
  its audio) on the right; and `live-bar` across the bottom. Grid placement
  moves them, so the DOM, reading and Tab order stay the idle order above.
  The first version put everything but the desk on the right, which left about
  two thirds of the left column empty under the preview on a desktop.
- Below 1024 px the screen must be one column, in the order above.
- At 1024x600 nothing may overflow horizontally, and Start must be visible
  without scrolling.

**Today** `DESKTOP_CHROME_QUERY` is
`(min-width: 1024px), (min-width: 768px) and (max-height: 600px)`
(`apps/frontend/src/lib/layout.ts:29-30`). **Today** `--mobile-dock-height`
is 7rem (`apps/frontend/src/app.css:269-271`), and it is what the Live bar
offsets itself by. The Live bar must sit above the mobile dock, offset by
`--mobile-dock-height`, and the toast stack must sit above the Live bar,
clearing `--mobile-dock-height`, `--live-bar-height`,
`--live-checklist-height`, the safe area and `--toast-clearance`. On Live,
`<main>` always pads by that 7rem token. On a non-Live destination with a
dock, `MainView.svelte` uses the measured border-box height (including the
safe area) plus two spacing units for page bottom padding and document
scroll padding, which is the token only until the dock is measured. The
visible PWA install banner's own scroll padding outranks that while it shows.

#### The preview's open state

`preview-disclosure` must be open by default when the viewport is at least
768 px wide and closed by default below that. The operator's last choice must
be kept in `localStorage` under the key `ceraui.live.previewOpen` and must win
over the default.

**Today** end-to-end helpers open the disclosure by clicking its summary
(`apps/frontend/tests/e2e/liveview-preview.spec.ts:119-124`). A click on a
`<details>` summary toggles it, so with an open default on wide viewports the
recomposition must update those helpers.

#### One preview

The Live screen must mount one `PreviewCanvas` and one Start or Stop button at
a time; a dialog opened over it is outside this rule.

#### Dialogs

The Encoder, Audio and Server dialogs must stay dialogs. `output-card` must
open the Encoder dialog (encoder row, bitrate-ceiling chip) and the Server
dialog (destination row); `audio-card` must open the Audio dialog; the network
row must go to the Network destination.

**Today** the federated bundles are `encoder.js`, `audio.js` and `server.js`,
one per config dialog, built from the Encoder, Audio and Server entry points
(`docs/agents/federation-producer-pipeline.md:12-18`). **Today** a unit test
pins the federation ABI version at 1
(`apps/frontend/src/lib/federation/host-contract.test.ts:57`). These dialogs
must keep that ABI.

#### The Encoder dialog's output format [EXISTS]

- The operator never picks an encode mode. The format line
  (`encoder-format-automatic`) reads "Automatic (H.265)" with the codec the
  engine names in `encoder.default_codec`, or just "Automatic" when it names
  none.
- The switch `encoder-format-manual` is on exactly when the saved config has a
  `video_codec`. On, it reveals one radio per codec `intersectCaps` offers
  (`encoder-format-<codec>`); a codec it does not offer has no control. Turning
  it off saves `video_codec: null`, which returns the device to the automatic
  format.
- The switch `encoder-adaptive` ("Adapt bitrate to the network") is on for a
  saved balancer of `adaptive`, `aimd` or none and writes `fixed` or `adaptive`
  only when the operator flips it. It is disabled while live, beside the
  "Applies on next start" text.
- The switch `encoder-camera-stream` ("Send the camera's stream untouched") is
  shown only with adaptive bitrate off, on an engine that lists
  `video-passthrough-on`. Its text says the camera sets the bitrate and the
  bitrate limit does not apply. On saves `video_passthrough: 'on'`; off returns
  to the saved value, or `auto` from a saved `on`. It is disabled while live.
  Nothing else lets the camera set the bitrate (owner decision, 2026-12-14).
- The route line `encoder-route` (`data-route` names the outcome) comes from
  `resolveRoute` in `apps/frontend/src/lib/streaming/outputFormat.ts`: the
  engine's active encode and its `route_reason` while live, the saved
  passthrough, the adaptive switch and the active source before start. It
  predicts `willTryUntouched` only for a saved `on` the engine honors; `auto`
  and a saved `force` predict a re-encode. The encoder row in `output-card`
  shows the same line.
- A Save writes only the format keys the operator changed; `video_passthrough`
  only when the camera-stream switch was flipped. A saved `force` or `off` shows
  the notice `encoder-legacy-passthrough` with the button
  `encoder-legacy-passthrough-reset`, which saves `video_passthrough: 'auto'` on
  its own. The federated Encoder bundle reads the host's `balancer` and
  `video_passthrough` and resets through `host.setConfig`; the ABI stays 1.

#### The Encoder dialog's picture shape [EXISTS]

- `encoder-picture-shape` sits beside Resolution and renders only on an engine
  that lists `picture-shape`; anywhere else it has zero nodes. Its radio group
  offers Widescreen, Vertical and Match the feed (`picture-shape-<shape>`) for
  every source, network inputs included. While Match the feed is selected its
  own hint (`picture-shape-hint`) says that video has to be coming in first.
- The dialog shows the shape the stream runs (`effectivePictureShape` from
  `@ceraui/rpc`). With a two-camera composition saved, Widescreen is selected
  and the other two stay visible with `aria-disabled` and one shared reason
  `picture-shape-reason`, tied to both by `aria-describedby`; the saved choice
  stays saved, and an untouched Save does not rewrite it. Where the engine takes
  the shape, the backend refuses either of them beside two cameras and a layout
  over a stream running one with
  `picture_shape_needs_one_camera`; the layout card and the encoder save show
  its keyed copy. Editing a layout that already runs is never refused. A
  federated mount passes the host's saved `config.composition` as the dialog's
  `composition` prop, so the hosted dialog keeps the same rule.
- A changed shape while live is restart-requiring: it shows "Applies on next
  start" and the apply-now choice. Save writes `picture_shape` only when it
  changed. A live Apply of a shape holds the bitrate edited in the same save:
  LiveView sends it only once the device accepts the change, live through
  `setBitrate` when it applied and saved with `setConfig` when it went in for
  the next start. A refused or reverted Apply sends no bitrate. Neither does an
  accepted one when a newer bitrate was chosen while it settled, on Live's
  control, in another encoder save or on another client. That includes a slider
  still being moved, and a choice made after leaving Live and coming back. If the
  device refused the newer bitrate, neither is used and the running one stays.
- `BitrateAdjuster` gives its slider the bitrate rounded to the slider's steps
  and range. Any other value the slider rounds itself and reports as a change,
  which would count as the operator's. The label and the steppers use the real
  bitrate.
- The route line, in the dialog and on the Output card, reads the shape that
  runs. It never predicts `willTryUntouched` for a shape other than widescreen
  or for two cameras, because that picture is re-encoded.
- While live, `LiveSummaryStrip` names a shaped stream by its engine `tier`, so
  1080x1920 reads "1080p vertical", never 1440p. A stream that matches the feed
  reads as the exact size the engine locked, 1440x1080, because no preset names
  it. An open preview that gets a new
  `codec-config` on the same socket closes its decoder or media source and
  resizes, without reconnecting.
- A Start refused with `no_picture_to_match` leaves the stream stopped and the
  choice saved. Its text names both ways forward, start sending video or pick
  another shape, and arrives as an announced notice. A live Apply refused for the
  same reason says so in its result toast, "Couldn't apply" with the reason, and
  the stream keeps its picture. So does one refused because the SRT input has no
  video, or because the camera has no mode in its orientation.
- The Encoder dialog's live Apply waits up to 95 s for its answer
  (`LIVE_APPLY_TIMEOUT_MS` in `lib/rpc/client.ts`), because the device may take
  82 s to settle a change. The layout lane keeps the usual 30 s.

#### The Source card's camera orientation [EXISTS]

- On the selected USB camera, beside the format picker and in its pattern,
  `source-orientation-<id>` offers Landscape and Portrait
  (`source-orientation-<id>-<orientation>`) only when the engine lists
  `source-orientation` and the camera's governing format holds both
  orientations (a square mode counts as landscape); never the union of formats,
  never HDMI or network inputs. Nothing is checked until a choice is saved. It
  saves at once with `setConfig({ source_orientation })` through the field-sync
  lock and is disabled while streaming. As with a format, only the latest save
  settles the field, and a pick still being saved never shows on another camera.
  Its "?" says how the camera captures; the Picture shape "?" in the Encoder
  dialog says what viewers get.
- A saved orientation disables a format that has no mode in it, with the reason
  tied to the button by `aria-describedby`. It never disables a resolution or
  frame rate. Without the token nothing is disabled and nothing shows.
- The route line, in the dialog and on the Output card, never promises the
  camera's own stream when the orientation opens a mode other than the output,
  or while the camera's formats are unknown (`orientationNeedsEncode`).
- While live, `LiveSummaryStrip` adds the camera mode the engine opened
  (`active_encode.capture.active_source`) on its own line when it differs from
  the output, e.g. "Camera 1080x1920 at 30 fps" under a 2160p stream. The
  engine's exact rate reads as its setting (60000/1001 is 59.94), and network
  inputs and standby add nothing. The idle preview shows `orientationUnavailable` for the engine's
  `source-orientation-unavailable`; saving another choice redials it.

#### The Audio card's mixer [EXISTS]

- A saved input that is unplugged or belongs to another network source stays in
  the mixer with a reason and a Remove button. It is excluded when the server
  validates edits to other inputs, but keeps its saved slot so it can return
  with the same ID, place, tracks and values. Remove changes the saved mix for
  the next start, not the running stream. If Remove leaves a track gap, value
  edits still work without renumbering tracks. Start omits a redundant
  unavailable input only if the primary and all assigned tracks still have a
  route. With only the saved microphone selected and unplugged, Start stays
  enabled if all other checks pass; pressing it shows the existing typed
  audio recovery. Proactive routing-loss checks and new recovery actions
  belong to row 9 of the Live audio plan.

- For both `unplugged` and `other_source`, Remove sends the public `id`,
  `include: false` and the `removal_revision` from the displayed exclusion.
  The device checks that the same saved membership still owns that revision.
  A new revision replaces the button. An unrelated refresh keeps it pending.
  If the exclusion changes or disappears, its pending choice and refusal no
  longer apply to the next input using that ID. Never retry without the
  revision. A malformed revision disables Remove. Older rows that omit it
  keep the legacy `{id, include: false}` request, as does switching off an
  available input. Those bare requests do not carry a membership check.

- `AudioMixer` (`audio-mixer`) renders only when the capabilities carry
  `audio_mix`; without it the idle `audio-card` is today's picker and meter and
  the live screen has no `audio-card`. Idle, it sits in `audio-card` under
  `source-audio`; live, in the `audio-card` that `LiveCockpit` renders after
  `program-desk`, in the cards column, never in the post-stream summary window.
- Idle, one strip per selectable audio device in `status.audio_sources` (no
  pseudo-source, no row with an `unavailable_reason`), plus the embedded audio
  of a network source when the engine routes it, saved under the source id.
  Each available strip, `audio-strip-<id>`, holds the switch `audio-strip-enable-<id>`;
  while it is on, the level slider `audio-strip-gain-<id>` (the capability's
  `gain_db_min` to `gain_db_max`, steps of 1) with `audio-strip-gain-reset-<id>`,
  the mute button `audio-strip-mute-<id>` (`aria-pressed`), the delay field
  `audio-strip-delay-<id>` (0 to `delay_ms_max` ms, steps of 10) and one chip
  per track, `audio-strip-track-<id>-<n>` for 1 to `max_tracks`
  (`aria-pressed`). `audio-strip-reason-<id>` says why a switch is disabled and
  `audio-strip-error-<id>` (`role="alert"`, always mounted) shows a refusal.
  An unavailable saved row, including the main input, shows Remove instead of
  a switch. Under the strips, `audio-mixer-track-hint` says most receivers play
  Track 1.
- Idle, the main input is the picker's input, Auto's resolution, or
  the embedded audio when the picker defers to the source. When available, its
  strip is on with its switch disabled and the reason beside it. Without a
  main input, no other strip can be turned on. The UI disables more switches
  when its active count reaches `max_inputs`; it excludes only entries listed
  in `status.audio_mix_excluded`. The server also counts reserved saved slots
  when admitting a new entry, and can refuse it even if a switch was enabled.
- "No audio" sends no audio: Start sends `audio.mode: "none"` and no inputs
  whatever mix is saved, and the saved mix comes back with the next pick. On an
  RTMP or SRT ingest the Source card keeps `audio-source-select` (live,
  `audio-source-readonly`) reading "No audio" instead of
  `audio-source-embedded`, and the Audio dialog and the live summary say "No
  audio" too. The live summary uses `audio_off_active` for explicit off.
  A saved pick alone is a next-start preference, not a live source.
- `active_audio` is optional. An ordinary status update that omits it keeps
  the last snapshot. A full status pull, new Start or link loss clears the
  old snapshot. Only omission allows the legacy fallback to saved settings.
  `active_audio: null` withdraws the live source and mix controls, not the
  separate mix or off flags. `{source: null, inputs: null}` reports no
  device or mix inputs. By itself it proves neither off nor silent Auto.
- While the USB camera mic lookup is pending, a missing match is not a
  live result. Without a mix, the summary and Audio dialog report silent
  Auto only for a confirmed live stream with
  `audio_mix_active` and `audio_off_active` both false, `resolved_asrc` null
  and `resolved_asrc_reason` equal to `no-same-device-audio` or
  `ambiguous-same-device-audio`. In that case Start sends neither an audio
  device nor a mode.
  This does not prove the wait expired or the camera lacks a microphone.
  A running mix shows as a mix even if Auto found no main input.
- A later device listing, saved pick or pending follow does not change the
  launch decision. Recovery keeps recorded Auto silence or a mix without
  its missing main input. After Stop, the next Start uses the saved source
  and delay, not the previous draft.
- For a confirmed single mic (manual or Auto), the summary and Audio dialog
  keep the label from `active_audio.source` (`inputs: null`). A matching
  selectable row is checked as Main input.
  Its mixer controls are locked defaults, not measured settings. Match by
  launch `stable_id` when present, otherwise by picker ID. With only a
  picker ID, a replacement at the same key can look identical.
  `active-audio-lost-banner` warns when the roster shows the launched mic
  is missing, not when only a future pick disappears. A different stable ID
  at the same key leaves the warning up and the replacement unchecked.
  The original mic's return clears the warning. An empty roster or a same-key
  row with no stable ID cannot establish loss.
- When Start uses a saved mix, the backend's `effectiveAudioInputs` adds an
  available main input outside that mix first at its defaults on Track 1, or
  gives it the first available entry's place and tracks if the active mix is
  full. It does not insert an unavailable main input that is outside the saved
  mix. This projection does not write to disk; opening Live and starting a
  stream do not save the projection.
- The backend binds the submitted inputs at dispatch. Once confirmed,
  `active_audio.inputs` lists the admitted mix in order, even if the roster
  changes. For a bound device, status, meters and edits use the picker ID (`Pocket`),
  not the engine selector (`hw:CARD=Pocket`). Embedded audio uses the source
  ID. If a device selector has no unique picker row, `audio_mix_active` can
  still be true but `active_audio` is null. Show the mix without live edits.
- In a confirmed live mix, a supplied device row names its input. A rowless
  `rtmp` or `srt` input is **Embedded audio**. Other rowless inputs stay
  unconfirmed. The embedded label alone does not mean **Main input**.
  Show that badge for embedded audio only when `active_audio.source` is
  null, `audio_off_active` is false and `active_audio.embedded_primary_id`
  names the sole admitted gateway input, whose `source` must also be null.
  A matching device primary takes precedence. Conflicting or duplicate
  inputs cannot prove an embedded Main. Do not offer edits for a repeated ID.
  A replacement `active_audio` object without the field clears the badge.
  Never infer the role from order, track, idle preview or a later saved pick.
- An audio picker change first sends `setConfig({ asrc, audio_pick: true })`.
  The backend decides the membership in the same synchronous write, against its
  own current saved mix and current main input (Auto's resolution included):
  a device outside the mix joins it, and in a full mix it replaces the main
  input it actually replaces and takes its tracks. Surviving inputs keep their
  saved relative order. An unavailable source or a pick that exceeds the
  saved slot limit restores the previous selection and shows the refusal,
  without retrying. Other mix refusals still retry with `asrc` alone. A pick
  already in the mix changes only `asrc`. Start stays pending until the picker
  saves settle, including newer picks made while waiting, and uses the settled
  selection. A refusal of the pick Start waits for, or a refusal received
  during the wait, cancels that Start. A superseded refusal already shown
  before the press does not.
- The rule itself is `audioMixWithPrimary` in `@ceraui/rpc/schemas`, shared by
  the backend and the strips.
- Meters: before going live, the main strip carries today's meter (the
  picker's meter moves into it, so the card never shows the same bars twice)
  and every other strip says its level shows once live. Live on a mix session,
  every enabled strip shows that input's own level from the `inputs[]` of the
  `audio-level` message, which reads unavailable when the input has no reading
  or the socket is down; a muted input reads silent. Today's meter stays in
  `LiveSummaryStrip` while live.
- Idle, a change sends only that input's delta to `streaming.setAudioMix`: a
  level, mute or delay value, one track on or off (`track`), or the input in or
  out (`include`). The client never sends a whole `audio_inputs` array: the
  device composes each delta on its own current saved mix in one synchronous
  write (main input first, `audio_inputs` cleared once only the main input is
  left at its defaults). An unanswered edit shows as the choice for that
  input and control.
  A subsequent click starts from that choice, even before a reply. Only the
  latest reply for the control settles it: a success shows the applied value
  unless a newer broadcast changed or cleared that field, and a refusal
  restores the confirmed value and describes the affected control.
- Live on a confirmed mix, only admitted inputs allow edits. Level, mute and
  delay call `streaming.setAudioMix` with only the changed field (the level
  at most every 100 ms while dragging and once on release). Use the value
  the engine acknowledged unless newer live status changed that field.
  A saved preference cannot override it. On Stop, withdrawal or session
  replacement, discard pending live choices and ignore their late replies.
  A level still queued when the mix session ends or the mixer unmounts
  is dropped, never sent. The switches and chips are disabled and described by
  `audio-mixer-next-start` ("Applies on next start"). Live on a session started
  without the mix, every strip control is disabled with that text. While a mix
  session runs, the source picker is read-only with `audio-source-mix-locked`.
- Every refusal shown is the keyed copy of one backend token
  (`live.audioMixer.error.<token>` for `audio_mix_unsupported`,
  `audio_input_unknown`, `audio_input_primary`, `audio_inputs_empty`, `audio_input_duplicate`,
  `audio_inputs_too_many`, `audio_tracks_invalid`, `audio_tracks_gap`,
  `audio_gain_range`, `audio_delay_range` and `audio_mix_active`); any other
  token, such as an engine refusal, reads as a generic refusal and never as the
  raw token. The server owns validation. The UI checks delay locally and
  prechecks track edits when there are no excluded legs. When an excluded leg
  is present, it sends the track delta for the server to validate against the
  effective mix rather than treating unavailable routing as active.
- The mock backend does not bridge `audio-level` to the main socket (its meter
  bridge is skipped under mocks), so `audio-mixer.spec.ts` injects that frame
  when it checks the per-input meters.

#### The layout designer [EXISTS]

- `LayoutDesigner` draws the inset `layout-inset` over the preview picture in
  `program-desk`, only while composition is on (a saved `composition`), the
  engine advertises `composition-geometry` and `preview-disclosure` is open.
  It covers the picture's letterboxed area (`videoBox`); while the preview is
  off or unavailable, `PreviewCanvas` gives it an empty 16:9 stage, so placing
  never needs the preview to play. Without the capability no designer node
  exists. The canvas renders `compact`: the disclosure supplies the card chrome.
- The inset is where the compositor puts the second input: the saved `rect`
  for `custom`, else the preset's own rectangle (`presetRect`: half of each
  axis, a 5% margin for the four insets). It drags with pointer capture,
  resizes from four corners and, focused, moves with the arrow keys by 1%
  (Shift 5%) and resizes
  with Alt and the arrow keys. It is a native button with an accessible name
  and a polite live description of its position, size and keys, including
  that Escape before letting go puts it back; during a
  pointer drag the description keeps the starting position. Rectangles are
  fractions of the output frame, so they never mirror right to left.
- Each corner resizes from a 44 px box centred on it
  (`layout-inset-handle-<corner>`, `data-corner`) that sits under the inset,
  plus a cap in the inset's own corner (`data-corner-cap`) of at most 22 px and
  at most a quarter of each side. Each cap extends across the inset's 2 px
  border, so the border at a corner resizes rather than moving the inset.
  On a normal inset the corner keeps its whole
  44 px zone; at the smallest size on a 375 px phone (about 30 by 17 px) the
  caps stay small, so most of the inset, its middle included, still moves it.
  The caps and the boxes share one pointer path on the picture-area layer; the
  keyboard path is the focused inset button.
- The rectangle moves locally while a pointer or an arrow key is held and is
  sent once, on release, already clamped (`clampRect`: inside the frame, each
  side at least `COMPOSITION_RECT_MIN`), as
  `streaming.setConfig({ composition_rect })`, with `apply_now: true` while
  live. A press that does not move it sends nothing. Escape during a pointer
  drag or a held key puts it back, lets the pointer go and sends nothing.
- The device decides the composition. `resolveCompositionWrite` composes the
  placement onto the composition it has saved now, in the same synchronous
  write (`layout: 'custom'` and the rectangle; the second input and the
  opacity stay the device's). The layout card sends each of its changes the
  same way, as that one field (`composition_patch`: layout, second input or
  opacity) merged onto the saved composition; only turning composition on or
  off sends the whole `composition`. Quick drags and a stale second tab
  therefore compose with every other change; no client sends its own copy of
  the other fields. A rectangle is accepted only with `custom`, only with
  `composition-geometry` and only when it fits the frame
  (`compositionRectFits` in `@ceraui/rpc/schemas`); a rectangle sent with an
  explicit preset layout is a contradiction and is refused. Every refusal
  happens before anything is written: `composition_geometry_unsupported`,
  `composition_rect_invalid`, `composition_unsupported`, `composition_off`
  for a change to a composition the device no longer has, or, live,
  `composition_running_unknown` for a layout-only change to a stream CeraUI
  adopted after a restart (its copy says to stop and start the stream).
- Every composition write of a tab, from the card and the designer alike,
  goes through one ordered lane (`lib/streaming/compositionWrites.svelte.ts`):
  one write in flight at a time, in the order made. A placement released
  before the answer waits for it and replaces any older waiting placement; any
  newer write (a layout, second input, opacity, on or off) drops a placement
  still waiting, unsent, so an older drag can never undo a newer choice. While
  waiting or in flight, the newest placement is what the inset shows. A
  refused write shows the keyed copy of its token (`live.layout.error.<token>`)
  or the engine's outcome; the designer then falls back to the device's saved
  rectangle, in an alert over the picture that is mounted for the whole
  session.
- Start waits for earlier composition writes. A confirmed End through the
  Live bar, the toast host, or unconfirmed-stream Retry waits for the layout
  RPC's reply or 30-second timeout and saves the layouts already waiting at
  the press without applying them live. If the first write times out, Stop is
  sent first. Queued saves are attempted once on the same link. A refusal or
  unconfirmed save appears in a toast even if the preview is closed. Start
  waits only for that attempt to settle. Stop drops feedback from the held edit,
  and newer queued transitions cannot send ahead of Stop. This does not delay
  Stop behind other live setting changes. A watchdog read or resend is not a
  new operator intent and does not reclassify queued edits.
- When status carries `stop_authority: true` at the press or at any read during
  that Stop, the device settles its own Stop and may adopt another live stream
  when the target ends. The stop watchdog then only reads for the rest of that
  Stop, even if a rollback later clears the field: it never resends by itself,
  and only its Retry (a person's press) sends again. The field travels with
  `stream_lifecycle`: a lifecycle frame or full pull without it clears it.
  Without the field the watchdog keeps its one resend.
- A save-only entry never sends `apply_now`, even if a Start answers before the
  entry is sent. If reconnect withdraws Stop before it is sent, or Stop fails,
  the entries marked at the press still only save. If the stream keeps running,
  the controls can show the new saved value while the video still uses the old
  one, until the operator edits the control again or the stream restarts.
  For other writes the lane decides when it SENDS them:
  `apply_now: true` while the device reports a live stream
  (`getIsStreaming`) or right after this tab's Start was answered, before that
  status arrives. Callers pass no directive. Sending `apply_now` to an idle
  device only saves; a live write without it would be saved for the next Start
  only, which is the split this rule prevents. A session that ends or starts on
  its own (engine failure, a dropped socket, another tab) reaches the lane
  through the device's status. Only this tab's writes are ordered: a Start from
  another tab or the cloud, or the device's own restart, can still land between
  another write and the engine reading the saved composition.
- With `composition-geometry`, `composition-layout-selector` gains a seventh
  radio, `composition-layout-custom`. Choosing it sends `custom` alone; the
  device takes the rectangle of the preset it has saved. With the preview
  closed the radio is described by `live.layout.openPreviewToPlace`.
- Under mocks, Start records the launch, and a live layout-only change
  reaches the mock engine (`changeMockComposition`), as `set-audio-mix` does.

#### The final design pass [EXISTS]

An audit of the screen as changes 1 to 5 left it, idle and live, at the four
sizes, in both themes and in English, Spanish and Arabic. It changed no region,
order or test id, reworded no string (it added one, the Escape hint) and changed
no control's effect; it set these rules, each pinned by
`apps/frontend/tests/e2e/live-design-a11y.spec.ts`:

- Every slider on the screen and in the Encoder dialog is a `LabeledSlider`
  (`apps/frontend/src/lib/components/custom/LabeledSlider.svelte`): its name,
  description and value text sit on the thumb, the element that takes focus,
  and it runs with the reading direction, so in Arabic the maximum is on the
  left like the Live bar's plus button. The shadcn `Slider` primitive put the
  name on its root and drew no track or fill (its `data-horizontal:` classes
  never match bits-ui's `data-orientation`).
- In touch layout a slider thumb keeps its 12 px dot and reaches 44 px through
  its `::after` hit area, the switch mechanism in `app.css`; an info button
  does the same through `data-touch-target="hit-area"`.
- Below 640 px (`sm`) every control in the Audio card, the layout controls
  and the Live bar is at least 44 px on its shorter side in the default layout
  too: those regions carry `data-touch-region`, which sets
  `--touch-target-min` to 44 px there, and the touch-layout rules in `app.css`
  (button `min-height`, switch and slider-thumb `::after`) apply to them.
  Spacing keeps its default scale; no component hard-codes 44 px.
- Text meets AA in dark and light: the preview encoding helper, the target
  bitrate in the telemetry card, the encoder cell's "not reported" text and a
  muted strip's Mute label use full
  `text-muted-foreground` or `text-foreground`; a muted strip keeps its warning
  tint and icon.
- At phone width the Output card's Edit buttons keep their words for screen
  readers, and the destination check shows its words, not only its dot. Setup
  values and reasons wrap instead of being cut. A source tile's name wraps to
  two lines.
- Under `prefers-reduced-motion: reduce` nothing on the screen keeps animating;
  the live dot in the summary stays lit and still.

Deliberately left, with reasons, in `docs/DESIGN-FOLLOWUPS.md` section 5.

#### The Source and Stream setup pass [EXISTS]

The owner read both cards on a phone as unorganized and the desktop as two
thirds empty. This pass changed no readiness, selection, capability gate,
disabled state, audio meter rule or dialog, and added no string or test id. It
set these rules:

- **One option pattern.** Every source option is a framed tile in one column:
  the kind icon (a Not connected row takes the icon of the device kind that
  bridges to its pipeline, so HDMI shows the cable whether or not anything is
  plugged in), the name, one subtitle line (the capture kind, unless the
  name already says it, so "HDMI Input" shows no "HDMI" under it; or the ingest
  service state; then the chips: Selected first, then Lost, Degraded, No
  signal, Not connected or Includes audio, each wrapping on its own when the
  line is full) and, when it has one, its help at the inline end, inside the
  frame. Every chip is the same pill; only its tone changes. Anything more (the
  summary, capture formats, warnings, reasons and How to publish) sits under
  them, inside the same frame. The selected option is outlined (its
  border plus a one-pixel ring in the primary colour), never tinted: muted text
  inside a lime-tinted frame measured 4.23:1 in dark, below AA.
  Every "?" inside an option (its help, the capture-format help and the
  summary's help) is a real 44 px box at every width, kept 8 px from every other
  control in the option (`DESIGN.md` TT-2), so its hit area is its box: the
  touch layout's `::after` overlay on the old 24 px icon reached 10 px into the
  select button at 1024x600, so a tap meant for Select opened Help. The
  capture-format heading is one short line of text, and the choices follow it
  on that line where they fit, else on their own line under it. The
  capture-format "?" ends the choices at the inline end of the option (the
  owner moved it there so it sits where every option's "?" sits), centred on
  them and 8 px from the last one; where the choices do not fit beside it they
  wrap among themselves, never under it. An option with formats opens 2 px
  higher (10 px), and its select gives 8 px of its bottom padding back while
  the formats are the first thing under it (keeping a 44 px minimum), so the
  formats sit 12 px under the subtitle as the summary does; under the summary
  the formats add nothing to the summary's 12 px. On a 390x844 phone's first
  screen the heading and the "?" are above the Live bar. The note under the
  choices shows only while a format can be picked: live, or with the camera
  gone, the choices are locked and the note steps back. A format choice stays
  selected until both the latest save succeeds and a camera list received
  after the click confirms it. They can arrive in either order. A change or
  clear of the saved format also releases the choice after success. Only the
  latest save settles the field. If it fails, the roster selection returns. Switching
  cameras, losing the camera or withdrawing the format also ends the hold.
  Against main, on the first screen at 320, 375 and
  390 px, nothing selected and with HDMI selected, in en, de and ar, the "?"'s
  whole 44 px target sits nearer the top here in every case; main shows it
  whole only at 390 px in ar with nothing selected, and so does this layout
  (in en and de its target ends 1 px under the bar, where main's ended 12 px
  under). The summary's "?" sits at the inline end of its
  Source max line, reaching only into the space above it where nothing can be
  tapped; when the summary stands alone above the options it reaches 14 px
  below as well, so a one-line summary keeps no empty band under its text (the
  first option is 20 px further down). The 8 px rule is for a help beside
  another control; the capture-format choices keep their 6 px gap (with 4 px of
  inline padding and a 44 px minimum, 4 px after the heading, and the "?"
  target reaching 8 px into the option's end padding, "Format", both choices
  and the "?" share one line on a phone from 375 px). An option with no help or switch beside its select renders no
  slot and no gap there, so the select keeps the header's whole width (a longer
  title still wraps, up to two lines).
- **The summary belongs to the selected option.** `source-active-config` sits
  inside the selected option and names its settings ("Automatic", the Encoder
  dialog's word, while no format is saved) and the hardware ceiling, never the
  source again: the old panel above the list repeated the option
  ("srt", a raw id) and said "Audio source" for what the option already called
  "Includes audio". It stands alone above the list only while no option on
  screen is the selection.
- **Vertical rhythm, measured against main.** Matched captures of main and
  this layout, in en, de and ar at 320x640, 375x812, 390x844, 768x1024,
  1280x800 and 1024x600 touch, on the first screen (nothing selected) and with
  the first enabled source selected; a help counts as shown when its icon is
  painted above the Live bar. At 375 and 390 px the Source card is between
  51 px shorter and 14 px taller than main, and nothing main's first screen
  showed falls under the bar, in any locale, the capture-format heading and its
  "?" included. With a source selected and the cockpit in view, the RØDE
  camera's format note ends 44 px above the bar at 375 px in en and de and
  60 px in ar (main: 27, 1 and 17), and 86 to 102 px above it at the kiosk
  (main: 57 to 95). At 320 px the card is 46 px taller on the first screen and
  7 px taller with a source selected, where the Source max line, now inside
  the selected option, falls under the bar. From 768 px the options sit one per
  line where main tiled them two across (the owner chose one per line), so the
  card is up to 144 px taller and a wide first screen shows fewer options: at
  1280x800 SRT Ingest (and, on the first screen in en and ar, the Test Pattern
  title), at 768x1024 with a source selected the Audio heading and the Test
  Pattern title, and at the kiosk with the cockpit in view SRT Ingest's title
  (in ar also its state and help). Each is reached by scrolling: every idle
  region's last control scrolls whole above the bar and takes a tap at
  390x844, 1024x600 touch and 1280x800. The growth that remains is intended:
  the selected option holds the summary the removed panel above the list held,
  a framed option adds its border and 12 px of bottom padding, and the kind is a
  subtitle line under the name.
- **One audio box.** The Audio heading carries the help and "Codec & delay";
  the picker and its level meter share one box under it; notices about the
  pick follow the box.
- **One setup row pattern.** Every Stream setup row is a status dot, the title,
  one summary line and one trailing action at the same inline end (the words
  and a chevron, the chevron alone below 640 px). The encoder row says the
  bitrate once, at the end of its summary, and that figure is the
  bitrate-ceiling chip (`bitrate-ceiling-chip`): it was a separate pill that
  repeated the summary. It still opens the Encoder dialog while Edit waits for
  a source, so the bitrate stays editable before a pick. Its text is one line
  tall, so an `::after` overlay 12 px past each edge makes the target 44 px at
  every width, and the summary line pads 12 px and gives it back as a negative
  margin so the overlay stays inside the line's own box. The destination check is a
  chip beside the title, and the dot follows it: a destination that passes the
  gate but was never checked shows a hollow dot (`data-tone="unchecked"`),
  because green claimed a check that never happened.
- **One type scale.** Card titles `text-base` semibold (Preview, Source,
  Stream setup), group headings (Output, Connections, Audio) `text-sm`
  semibold in the foreground colour, row titles `text-sm` medium, summaries in
  the UI face. Nothing on these rows is monospace; the meter's status lines
  use the UI face too.
- **Two balanced columns** from 1024 px, as "Screen sizes" states.

Pinned by `StreamSetupChain.test.ts` ("one row pattern" and "keeps the
bitrate editable while Edit waits for a source"), `SourceSection.test.ts` ("one
option pattern", "ends the format choices with their help, beside them on one
line" and "shows the restart note only while a format can be picked"), the column and fold checks in
`apps/frontend/tests/e2e/visual/live.visual.spec.ts` (at 375 px and 1024x600
touch the capture-format note sits whole between the header and the Live bar),
its Live page baselines (the first screen at 1280x800 and 390x844, as on main,
and beside it the whole page, which keeps every option the first screen leaves
below the bar), the idle snapshot in
`apps/frontend/tests/e2e/visual/audio-mixer.visual.spec.ts` (the whole Audio
card between the sticky header and the Live bar, failing first if anything
covers the heading, its help or Codec & delay), and
`apps/frontend/tests/e2e/live-design-a11y.spec.ts`, whose 44 px gates now
measure the Output card too and which scrolls each idle region (Preview, the
source options, Audio, Output, Connections, Roadmap) to its end at 390x844,
1024x600 touch and 1280x800 and requires its last control named, enabled, whole
above the bar and under a tap at its centre, and
`apps/frontend/tests/e2e/source-option-targets.spec.ts` (in en, ar and de, in the
default layout at 320, 375, 768 and 1280 and in touch at those and 1024x600, with
the selected option's How to publish open: no help hit area overlaps or comes
within 8 px of another control, every help and select is at least 44 px, the
RTMP and SRT options carry a help and the test pattern none; a tap beside the
help selects and a tap on it opens it, by touch at 1024x600 and 375 in touch
and by mouse at 375; and on a 390x844 phone's first screen, in en, de and ar,
the capture-format heading and its help's icon end above the Live bar and a tap
at the help's centre reaches it; in ar, where main shows the help's whole
target, the whole 44 px target ends above the bar, with nothing selected and
with HDMI selected).

### 1. Job and audience

- **Operator, before going live.** Sets up a bonded stream on a phone in the
  field, a tablet at an event, a laptop or desktop in a studio, or the 1024x600
  kiosk touchscreen, often under time pressure (`PRODUCT.md`, Users). The job
  is to pick what to stream, see it, set the picture layout, check the audio,
  confirm where it goes and over which links, then press Start.
- **Operator, while live.** Watches the picture and the telemetry and reacts:
  switches the source, changes the layout or the audio, nudges the bitrate,
  stops. The screen must give status at a glance and one obvious control for
  each action.
- **Cloud dashboard user.** Works with the Encoder, Audio and Server dialogs
  through the federated bundles listed under "Dialogs". This screen must open
  those same dialogs and must not change them.

### 2. Outcome and proof

- **Primary action.** Start when idle, Stop when live. It must stay on screen
  in the Live bar, on every size, without scrolling.
- **Success.** Every concept must be one hop away on one screen: the picture
  and its layout in the desk, the source and its audio in the Source card, the
  encoder and the destination in the Output card, the links in the Connections
  card.
- **Product truth.** The engine decides what is possible. A control the engine
  cannot honor must contribute no DOM node (`DESIGN.md` section 1, CT-1 to
  CT-5). The Live bar must take readiness from `deriveGoLiveReadiness` and must
  not derive its own.
- **Proof the changes must show.**
  - Order tests for the idle order, the live order and the preview's open
    state, with each changed expectation listed before and after.
    `StreamSetupChain.test.ts` and `LiveView.idle-order.test.ts` must pass
    unedited.
  - Screenshots on the mock stack at 375x812, 768x1024, 1280x900 and 1024x600,
    in dark and light, in English, Spanish and Arabic.
  - At 1024x600, `document.documentElement.scrollWidth <= 1024` and the Start
    button's bounding box inside the viewport without scrolling.

### 3. Selected direction

- **Visual authority.** The Ground Control world of `.impeccable.md`. This
  work must refine the screen within that world and must add no token.
- **Structural thesis: desk, cards, bar.** The picture is the instrument's
  display, so it leads, in the desk. Configuration follows in cards ordered the
  way the signal flows: source and its audio, then output, then connections.
  The one consequential action must live in a bar that does not scroll away.
- **References, structure only.** The owner named
  [eirl-encoder](https://github.com/enhanced-irl/eirl-encoder) (program
  preview, sources, layout buttons, an audio strip per source) and
  [irl4you-pip](https://github.com/IRL4YOU/irl4you-pip) (task-ordered cards
  with a Live bar at the bottom). Their look must not be borrowed.
- **Focal moment.** Idle: the Live bar's readiness line and Start. Live: the
  program picture with the summary of what is on air.
- **Implementation consequence.** A `ProgramDesk` wrapper must host the preview
  and the layout controls. `StreamSetupChain` must group its rows into the
  Output and Connections cards and host the Live bar. `LiveCockpit` must
  regroup its children into the desk, the telemetry card and the bar. No
  component may move state, RPC calls or handlers to another component.

### 4. Scope and boundaries

- **In scope.** The regions, their order, the Live bar, the two-column layout,
  the preview's default open state, and the states below.
- **Fidelity.** Production. Each change must ship behind its own tests.
- **Must not change.** `deriveGoLiveReadiness` and its gate order; the Encoder,
  Audio and Server dialogs as surfaces; anything `LiveView` renders above the
  cockpit roots except the confirmed-live compact header; the HUD;
  the Network and Settings destinations; the design
  tokens; any deprecation shim registered in `docs/TECHNICAL_DEBT.md`; the test
  ids listed above.
- **Anti-goals.**
  - No inline mega-form: configuration complexity must stay in focused
    dialogs (`PRODUCT.md`, principle 3).
  - No bordered card inside another bordered card. `audio-card`, `output-card`
    and `connections-card` must render as titled groups separated by a hairline
    divider inside their host card.
  - No hero metric, no gradient text, no side-stripe accent, no per-section
    uppercase eyebrow label (`PRODUCT.md`, anti-references).

### 5. States and ranges

The screen must handle each of these states:

- **Sources.** None, one, several, and many on a USB hub, with names from
  "HDMI" to long camera names. German and Hindi labels must serve as the
  overflow probes.
- **Layout.** No `composition` feature, the stale notice, idle, and live.
- **Preview.** Closed, open but not started, playing, paused after it goes
  unwatched, and unavailable.
- **Readiness.** Ready, blocked, warned (which must not block Start), starting,
  and engine unavailable or channel disconnected.
- **Stream lifecycle.** Idle, starting, live, stopping, the post-stream summary
  window, and a failed start or stop.
- **Live.** Zero or several banners, the source switch shown or not, and the
  post-stream summary window.
- **Audio.** One source picker and its meter without `audio_mix`; up to four
  input strips with a meter each while live with `audio_mix`.
- **Languages.** **Today** `LOCALES` lists ten locales
  (`packages/i18n/src/locale-lifecycle.ts:28-38`). **Today** an end-to-end test
  that runs on the desktop project expects `dir="rtl"` on the document after
  Arabic is chosen in the locale selector
  (`apps/frontend/tests/e2e/locale-parity.spec.ts:114-123`). Every
  locale must render without overflow, and Arabic must mirror the layout.

### 6. Interaction and layout

- **Hierarchy.** Idle: the picture, then what feeds it and its audio, then
  where it goes and over which links, then the roadmap. Live: alerts first,
  then the Stream glance below 1024 px, the picture and what is on air,
  audio, then engineering telemetry.
- **Two columns.** The desk column must be the wider one, because the preview
  is 16:9. "Left" means the inline-start side. Inside `live-cockpit` the
  banners must lead the cards column.
- **Source tiles.** Each source must be a framed tile with its name, its kind
  and its state, keeping the row's test ids and selection semantics. Tiles
  stand in one column at every width, so every frame has one width and every
  slot sits in the same place; a tile's detail opens inside its own frame (see
  "The Source and Stream setup pass").
- **Live bar content.** The reason or ready line must be words, not color
  alone, must wrap to at most two lines, and must not change the bar's height.
- **Focus order.** In the DOM the bar must sit where the order lists it, so
  keyboard and screen-reader order follows reading order.
- **Motion.** Any motion added must respect `prefers-reduced-motion`
  (`DESIGN.md`, RM-1).
- **Touch.** In touch mode, targets must be at least 44 px with 8 px between
  neighbors, through the token layer that `DESIGN.md` TT-3 requires (`DESIGN.md`,
  TT-1 to TT-3).

### 7. Constraints and open decisions

- **Platform.** The work must reuse `Card`, `Button`, `AppDialog`,
  `StreamControlButton`, `BitrateAdjuster` and the design tokens, with no new
  dependency.
- **Accessibility.** WCAG AA in dark and light, logical properties for
  right-to-left, and the 1024x600 kiosk fit (`PRODUCT.md`, Accessibility).
- **Localization.** Every new string must be a new key in each
  `packages/i18n/messages/*.json` file, written natively per locale. A change
  must not alter the text of a key it did not add, and nothing may write
  `packages/i18n/tests/fixtures/*.rendered.json`.
- **Decided in the final design pass.** Both columns scroll with the page and
  the split stays three fifths for the desk (now with the stream setup under
  it), two for the source card. Pinning the desk
  was rejected: live at 1024x600 the desk (preview, now-streaming summary, source
  switch, layout controls) is taller than the space between the header and the
  Live bar, so a pinned desk would hold its own lower controls out of reach
  until the cards column ended.

#### Assumptions made without an interview

The structure above came settled, so no discovery interview ran. These
readings fill gaps in it and can be corrected in a later change:

1. "Left" for the desk column means the inline-start side, mirrored in Arabic.
2. Inside `live-cockpit`, the banners must lead the cards column at 1024 px
   and wider; anything `LiveView` renders above the cockpit must stay full
   width.
3. Regions named "card" inside a host card must be titled groups, not second
   bordered surfaces.
4. `composition-stale-notice` must keep its id and take the place of
   `layout-controls` inside `program-desk` when `composition` is not
   advertised.
5. The 768 px default must be read once, at first render. Resizing later must
   not flip it, and the operator's own toggle is the one choice to store.
6. The stored value must be the string `true` or `false`; any other value must
   be treated as absent.
7. On a short landscape kiosk narrower than 1024 px (for example 800x480) the
   screen must be one column and the Live bar must sit at the viewport bottom,
   because `DESKTOP_CHROME_QUERY` (see "Screen sizes") matches that size.
8. Framed tiles in one column, each holding its own detail, are this brief's
   reading of "rows shown as tiles".
