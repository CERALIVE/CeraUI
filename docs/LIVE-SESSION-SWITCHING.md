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

- **Offer.** `status.layout_swap_input` names the camera on air whose Switch swaps the
  pair, or is null. `getLayoutSwapInput` needs a proven program, a layout that waits for
  its main camera, no change under way, a leg that can be switched to, a record of the
  running pair with a camera as the main source, and the second camera in the camera list
  under that number. The engine can have it on air again up to one list earlier. A picture that a failed live change
  could not prove withholds it, because the engine would end the layout. So does an engine
  without `live-program-output`: that feature and the swap come in the same release.
- **Control.** `LiveSourceSwitch` shows the ordinary Switch beside Active on that row, also
  when it is the only one. A press uses the offer up until the next status. While Match or an
  Encoder Apply of this browser runs, it stays there inert beside Match, with the same
  **Applying…**, so nothing moves
  ([one live change at a time](agents/apply-now-config-change-frontend-half.md)).
- **Late press.** Another tab can press before it has seen the swap. `judgeOnAirSwitch`
  lets a press on the camera on air through only when it is the offered swap, or when that
  camera is surely not one of the pair. For the main camera it answers success and sends
  nothing. For any other, and as long as an earlier switch is not saved yet, it answers
  `SWITCH_FAILED` and sends nothing.
- **Save.** The engine's answer decides what is saved, and the pair is judged by the stable
  identity of each camera, never by its number: a camera can come back under another number,
  or under the one that the missing camera had. `applySwitchInputFollow` takes the identity
  from when the engine was asked, if the engine's list was up to date about that number then.
  If not, `saveSwitch` holds the switch. The saved pair and the record of the running stream
  stay as they are until a list names the camera by its USB device, and later switches wait
  behind it, so all are saved in their order. A Stop, a new launch or a main camera saved
  since ends the wait, and the last good pair stays. `layoutAfterSwitch` gives the old main
  camera the second place, and gives no pair unless it is two different cameras. So the next
  Start and a restart after a crash run the swapped pair.

A is the main camera and missing, B the second one, C one that nobody chose.
`src/tests/layout-swap.test.ts` and `src/tests/layout-swap-identity.test.ts` run the table:

| Situation | Offer | Press on the camera on air | Saved |
|---|---|---|---|
| B is on air and in the list, under any number, also A's old one | B | swaps | B and A |
| B is on air and not in the list yet, or the list has another camera on its number | none | refused | nothing |
| Another camera is on air on the number where the list still has B | none | refused | nothing |
| The list loses B, or gives its number to another camera, before the engine answers | B, before | swaps | B and A |
| Second press, from any tab, also after a restart of CeraUI | none | success, nothing sent | B and A already |
| Second press after an answer of the engine that got lost | none | refused, nothing sent | nothing |
| Nobody knows what the stream runs | none | refused | nothing |
| C covers, B is back under any number and not in the list yet, Switch on B | none | refused until B is named | B and A, with the first list that names B |
| The same, then a Stop, or B goes again before a list names it | none | refused | A and B, as before |
| The same, then Switch on C before a list names B | none | refused until B is named | C and A, with the first list that names B |
| C covers, A is back, Switch on A | none | success, nothing sent | A and B, as before |
| C covers for both | none | ends the layout | C, and B stays the second camera |

A third camera that covers for both cameras of the layout is not one of the pair, so its row
has no Switch.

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
