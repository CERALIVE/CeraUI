# Live session switching

Status: [PARTIAL] Consumer implementation uses the private `@ceraui/cerastream` workspace;
U6 hardware acceptance remains **0/10**. No board commands are part of this work.

## Session truth, not discovery

`active_encode.switch_targets` is the engine-owned live roster. Each target carries
an opaque `input_id`, `kind` (`capture`, `synthetic`, `network`) and optional
source dimensions and frame rate. The shared RPC package imports the schema
and re-exports its type from `@ceraui/cerastream/session-switch`.
There is no local wire declaration, fake capture origin, or synthetic discovery row.

Membership means the engine has a built leg, a linked switch-owned pad and an
admissible switch state. It is not an idle capability, a health measurement, or a
reservation. Passthrough and composition publish `[]`: neither has the program
switch this control needs.

Two distinct roster members form a switchable pair, including one HDMI capture
plus one synthetic leg. The current leg renders the ordinary Active affirmation,
not a button, except for [the swap of a waiting layout](#swapping-a-waiting-layout-partial).
Synthetic labels use the translated Test Pattern name plus the
session identifier, in both the selector and live summary. Discovery can supply
capture display names, but cannot add or remove a session target.

The roster has three distinct readings:

| Reading | Operator surface |
|---|---|
| Absent | Legacy two-capture gate, with an explicit “targets not reported” notice |
| `[]` | No switch actions; an explicit “no source switches in this session” notice |
| Populated | Only reported legs, subject to the existing two-source threshold |

Not being in the switch roster does not itself prove a capture device disappeared.
The existing device-loss and frame-liveness signals retain their separate jobs.
A reported active synthetic leg is not mislabeled as a lost capture device.

## Admission and effects

The existing authenticated `streaming.switchInput` procedure takes a fresh
`list-switch-targets` snapshot before a live switch. A non-member is refused
before any engine switch or capture-config write, with the neutral `SWITCH_FAILED`
result. In particular, a stale synthetic target cannot establish a physical unplug
and must never produce `SOURCE_LOST`. The existing localized switch-failure toast
reports the refusal without inventing a hardware cause. Only JSON-RPC method-not-found
permits the legacy device-registry path; connection, query and final switch errors
never retry via discovery. The engine performs final admission against its current
session, so a target retiring after the snapshot is a normal possible refusal.
The registry gate in `devices.ts` remains unchanged.

A switch belongs to a running stream. One that arrives while nothing is streaming, for example
after another browser's Stop, is refused as `NOT_STREAMING` before discovery, with nothing saved.
So is one whose stream ends while the legacy path looks for the camera. The page shows the same
switch-failure toast, or nothing when it already knows that the stream has ended.

Successful capture switches retain durable source selection and deferred Auto-audio
follow. Synthetic/network switches are session-only: they do not overwrite the
next-start capture configuration or retarget program audio. No new start phase,
boot-readiness behavior, or `change-config` transaction is introduced.

## Swapping a waiting layout [PARTIAL]

Host and browser tests only. No board has run it.

When the main camera of a two-camera layout is lost, the engine shows the second one
alone and waits. `switch-input` to that second camera, although it is on air already,
swaps the two and keeps the layout: it returns with the cameras in their new places once
the missing one is back. Any other `switch-input` ends the layout, also a second one to
the camera that has just become the main one.

- **One rule.** While a layout waits, a switch to a camera is offered and made only when it can
  be saved at once: both cameras of the resulting pair have a proven identity. The engine's
  status names a camera by its number alone. So `provenCamera` takes the identity from the
  engine's own list, and only while no plugged in or pulled camera is still to be listed and
  the kernel has no other camera on that number. The missing main camera is known from the
  record of the running stream.
- **Offer.** `status.layout_switch` names each source that has Switch while the layout waits,
  and whether it can be pressed now. A camera is there with `false` only while a list is due
  after a plug event (`isListDue`), because only that can still name it. If the list cannot, or
  CeraUI has no record of the running stream, it is left out, and is back when a later list
  names it. The camera on air is there only for the swap: not
  without a proven program, a stable identity of the main camera or a leg that can be switched
  to, not during a change, and not after one that left a picture the engine could not prove.
  Nor with an engine without `live-program-output`: that feature and the swap come in the same
  release. The field is null when no layout waits.
- **Control.** `LiveSourceSwitch` shows the ordinary Switch beside Active on that row, also
  when it is the only one. While a list is due, Switch stays in its place, inert, and is
  described by **Checking…**. A camera that the field leaves out has no Switch. A press uses the
  swap up until the next status. While Match or an Encoder Apply of this browser runs, the page
  keeps the field as it was at the press, and the button is inert beside Match, with the same
  **Applying…**
  ([one live change at a time](agents/apply-now-config-change-frontend-half.md)).
- **Press.** `judgeSwitch` judges a press right before the engine is asked, by the same rule,
  and refuses with `SWITCH_FAILED` without sending anything. With nothing reported of the
  program, it refuses before anything else, unless the record says that the stream has no layout.
  Another tab can press the camera on air before it has seen the swap: that is answered with
  success, and nothing is sent. This needs the identity of the main camera, or its number while
  the engine reports live that the layout does not wait: another camera can have that number.
- **Save.** The judged pair goes with the request. When the engine has made the switch,
  `applySwitchInputFollow` saves exactly that pair, in the settings and in the record of the
  running stream. Nothing is looked up by number after the press, and nothing is saved later. If
  the stream has ended meanwhile, the switch counts as failed and nothing is saved.
- **Place of a lost camera.** The engine gives a camera that is new to the stream the place of a
  lost one when it gets that one's number. So Switch to such a camera on the number of the second
  one swaps too, on air or not. While one has the place of the main camera, there is no swap to
  save. A camera that the stream already had comes back as itself, on any number. Then the
  engine waits for the lost one by its identity, and `isWaitedFor` reads that.

Without a waiting layout, a switch is made and saved as before.

A is the main camera and missing, B the second one, C a backup of the stream, D a new camera.
`src/tests/layout-swap.test.ts` runs the table:

| Situation | Switch | Saved after a press |
|---|---|---|
| B is on air and listed, under any number, also A's old one | can be pressed | B and A |
| Any camera, while a list is due after a plug event | Checking… | nothing |
| Any camera that the last list does not name, or has on another number | none, until a list names it | nothing |
| B is on air, and D has got A's number and place | none | nothing |
| B is on air, and A has no stable identity | none | nothing |
| C covers, B is back and listed, under any number | can be pressed | B and A |
| C covers, A is back and listed | can be pressed, ends the layout | A and B, as before |
| C or D is on air, D is listed on B's old number | can be pressed | D and A |
| C is listed on B's old number | none on air, else can be pressed and ends the layout | C and B |
| C covers, D is listed on another number | can be pressed, ends the layout | D and B |
| C covers for both | none on C | nothing |
| Second press, from any tab, also after a restart of CeraUI | | B and A already, nothing sent |
| Second press after an answer of the engine that got lost, or nobody knows what the stream runs | none | nothing |
| Late press while nothing is reported of the program | | nothing |

## Historical npm dependency boundary (September 2026)

Both `apps/backend` and `packages/rpc` pin **`@ceralive/cerastream@2026.9.10`**
exactly, from npm, with schema **0.20.0** and registry `gitHead`
`0b063784eb67ed6e72682b255d4e4eda16ad8960`. That bump is additive over the
`2026.9.9`/`0.19.0` roster contract described above: `active_encode` gains only
the optional `encoder_restarts`, `kernel_faults` and `skip_to_live` fields.
The generated Bun lockfile carries
the registry artifact integrity. No producer link or local tarball is used.

The inherited work was blocked correctly: its installed local producer claimed
2026.9.5 while exposing unpublished schema 0.18.0. Those earlier green results
are not registry evidence. The real 2026.9.6 contract also differs from that
candidate: the query field is `switch_targets`, not `targets`, and targets have
no `label` or `available`. Consumer tests now exercise the actual published shape.

## Current workspace coverage

`apps/backend` and `packages/rpc` both use `@ceraui/cerastream` as `workspace:*`.
`session-switch-wire.test.ts` verifies that both resolve to the exact
`packages/cerastream/src/index.ts` entry and `packages/cerastream/package.json`
manifest, checks the package name and pins the wire schema version.

Coverage includes JSON plus producer-Zod plus backend extraction plus consumer-Zod
round-trips for absent, empty and populated rosters; a real local NDJSON/UDS exchange
through the workspace client;
procedure-level empty-roster and query/switch-failure negatives; and rendered
synthetic switching, legacy behavior and distinct absent/empty notices.

`session-switch-adapter.test.ts` additionally drives the real backend adapter and
authenticated procedure through the workspace client over a local Unix socket.
Numeric `-32601` alone takes the legacy path. Other standard, server and unknown
RPC codes refuse even with “method not found” in their message; socket loss, a
closed/missing client, timeout, malformed JSON, malformed target data and malformed
error envelopes never consult discovery. Every negative case checks the request
list, capture-follow entry, config writes and disk bytes, resolved audio and an
already-pending audio selection. Stale synthetic requests cover both empty and
populated fresh rosters. The browser regression exercises LiveView's actual
localized error mapping and keeps the current source selected after refusal.

## U6 hardware boundary

This implements the operator path, not the ten-cycle drill. **U6 remains 0/10.**
The producer tags synthetic A/ball `bt709` (`2:3:5:1`) and B/SMPTE `2:4:7:1`
(limited/BT.601/sRGB/BT.709). Neither leg is untagged. UI labels do not prove
capture colorimetry, negotiated caps or muxed VUI.

The separate encoder `fix/srgb-transfer-vui` change (`7e2e5f5`) is independently
reviewed; this consumer work neither changes that plugin nor establishes muxed-output
acceptance. The later hardware drill must verify the prescribed distinct color
vectors and fail on stale or missing VUI, drive the live selector for ten cycles,
and establish receiver continuity plus unchanged encoder-restarts and pipeline
identity. A host browser test or a successful switch RPC is not that evidence.

## Consumer validation — 2026-09-14

The post-registry gate completed with terminal exit **0** at 12:08:01Z:

| Gate | Result |
|---|---|
| Frozen registry install | exit 0 |
| `bun run lint` (includes all package typechecks) | exit 0; 29 pre-existing Biome warnings, 3 infos; Svelte 0 errors/warnings |
| RPC unit suite | 512 passed |
| i18n unit suite | 709 passed |
| Backend `bun test --parallel` | 6,102 passed; 2 unchanged prerequisite skips; 0 failed |
| Frontend Vitest | 6,299 passed across 381 files |
| Frontend hardware-prerequisite guard (host-only) | 4 passed; no hardware contacted |
| Tech-debt gate | exit 0 |
| `BUILD_ARCH=amd64 bun run build` | exit 0 |
| `live-source-switch.spec.ts`, desktop, one worker | 5 passed; exit 0 |

Runtime: Bun 1.4.2; Node 26.7.0 for Node-based tools. The first background-launch
attempt was terminated during lint by the harness and is not counted. The
replacement used a detached process session and recorded every step's exit.

Failing-first receipts: the published-shape frontend fixtures failed four cases
on inherited code (missing synthetic action/affirmation, false loss and lost
summary label). The backend fixtures failed nine cases on the inherited query
shape. The new absent/empty notice tests failed three cases before the notices
were added. No existing test was skipped or weakened to obtain the passing gate.

Manual component-browser evidence covers capture-active, synthetic-active, empty
and unknown states at 375/768/1280 px. Pointer switch to B and keyboard return to
HDMI each reached the existing callback; no page errors or horizontal overflow.
This uses the real component with injected props, not a media engine. The e2e
spec separately exercises the mounted cockpit and authenticated socket path.
The QA run produced local, ephemeral artifacts (logs and screenshots) that are
not retained in the repository.
