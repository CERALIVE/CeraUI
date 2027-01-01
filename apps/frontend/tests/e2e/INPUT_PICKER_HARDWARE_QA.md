# Input-picker hardware gate

This is the required real-hardware proof for the input-picker live-switch
contract. The normal PR E2E run keeps the `@hardware` case visible as an
annotated skip with an exact prerequisite; its deterministic mock-negative cases
remain useful, but they are not a hardware pass.

Use this procedure on any compatible physical device. A pass covers only
the tested model, build, capture implementations, inputs and modes. Run the
full procedure separately for each distinct capture path, even on the same
model. Do not extend a result to another board that shares a chipset.
Proof is pending until the dedicated case passes once without a skip or
retry and the operator verifies every observation and non-empty artifact below.
Never infer a hardware pass from the mock suite, a skipped test, source
inspection, or a prior run.
The dedicated command fails nonzero when any required environment value is
absent or malformed; only the ordinary PR project represents missing hardware
as an annotated skip. Both routes remove stale pass/report JSON, including
the previous filenames, before deciding. The renamed case requires a fresh
[CI census and lane receipts](../../../../docs/E2E-CI.md) for the reviewed
revision. Neither a previous test ID nor discovery with `--list` is proof.

## Preconditions

- The streaming device is running the exact CeraUI commit under review from its
  device-hosted production build. `ceralive.service` and `cerastream.service`
  are active.
- The CeraUI process has `NODE_ENV=production`; `MOCK_MODE`, `MOCK_SCENARIO`, and
  dev server overrides are unset.
- Use an authorized, idle lab device with two physical capture inputs showing
  distinguishable moving pictures. Keep an independent receiver watching the
  outgoing stream throughout. Never interrupt an existing broadcast.
- The device already has a password. The test refuses the first-run password
  form instead of changing device credentials.
- Run Chromium headed so the operator can time the two physical actions from
  the visible Live cockpit.

## Preflight and original settings

From the clean workstation runner checkout root, use a private Bash session.
Enter both full commit IDs from the independently approved pairing, not from
the checkout or the device. The product is the build deployed on the device.
The runner supplies the test only. Their commits can differ. Never deploy
the runner's web files in place of the product's. Replace the example
host with the authorized device. Keep the bundle in the ignored `f3-qa/`
directory, **outside `apps/frontend/test-results/`**. Playwright cleans that
output directory at startup. Do not use a symlink into it or run another
Playwright command until both generated files have been collected. Preserve
any previous results in their own private bundle before preflight. Never
reuse restored files or rename an old report to qualify a new run.

```bash
set -euo pipefail
set +x
umask 077
DEVICE_HOST='capture-device.example'
RUN_STARTED_UTC="$(date -u +%Y%m%dT%H%M%SZ)"
RUN_STARTED_JOURNAL="$(date -u '+%Y-%m-%d %H:%M:%S UTC')"
mkdir -p f3-qa
test ! -L f3-qa
RUN_DIR="$(mktemp -d "f3-qa/input-picker-hardware-$RUN_STARTED_UTC.XXXXXXXX")"
printf '%s\n' "$RUN_DIR"
IFS= read -r -p 'Approved product SHA: ' PRODUCT_SHA
IFS= read -r -p 'Approved runner SHA: ' RUNNER_SHA
[[ "$PRODUCT_SHA" =~ ^[0-9a-f]{40}$ && "$RUNNER_SHA" =~ ^[0-9a-f]{40}$ ]]
verify_runner() {
  local head changes
  head="$(GIT_MASTER=1 git rev-parse --verify HEAD)" || return 1
  changes="$(GIT_MASTER=1 git status --porcelain -- . \
    ':(exclude)apps/frontend/input-picker-hardware-report.json')" || return 1
  [[ "$head" == "$RUNNER_SHA" && -z "$changes" ]]
}
verify_runner
printf '%s\n' "$RUNNER_SHA" >"$RUN_DIR/runner-commit.txt"
deployed="$(ssh "root@$DEVICE_HOST" 'cat /opt/ceralive/revision')"
test "$deployed" = "$PRODUCT_SHA"
printf '%s\n' "$deployed" >"$RUN_DIR/ceraui-commit.txt"
ssh "root@$DEVICE_HOST" '
  set -eu
  date -u
  cat /proc/sys/kernel/random/boot_id
  uname -r
  for field in /proc/device-tree/model /proc/device-tree/compatible \
    /sys/class/dmi/id/product_name /sys/class/dmi/id/board_name; do
    if test -r "$field"; then
      printf "%s: " "$field"
      tr "\0" "\n" <"$field"
    fi
  done
  systemctl is-active ceralive.service
  systemctl is-active cerastream.service
  pid=$(systemctl show ceralive.service -p MainPID --value)
  tr "\0" "\n" </proc/$pid/environ |
    grep -E "^(NODE_ENV|MOCK_MODE|MOCK_SCENARIO|CERALIVE_DEVICE_TYPE)="
  cat /opt/ceralive/revision /opt/ceralive/build-id
  dpkg-query -W -f="\${Package} \${Version}\n" ceralive-device cerastream
' >"$RUN_DIR/preflight.txt"
```

Verify the **actual model** of this lab asset on its current boot. Use the
device-tree model and compatible entries where available, or equivalent
platform inventory such as specific DMI product and board records. If those
fields are absent or generic, include independent current platform evidence
in `preflight.txt`. Match it against the physical asset and the booted image.
A chipset, hostname, configured hardware value or `CERALIVE_DEVICE_TYPE=real`
does not identify the board. Unknown stays unknown and blocks signoff.

`preflight.txt` must show both services active, `NODE_ENV=production`, and
no `MOCK_MODE` or `MOCK_SCENARIO` line. Reject emulation and dev overrides.
Match the installed revision and build ID to the reviewed full commit using
the product build record. Verify the running executable and served frontend
hashes against that record on this boot. Verify the test files, dependency
lock and browser against the runner record. Record both sets of hashes,
the authorized pairing and the product build ID in `signoff.md`. Recheck
on the same boot after the case, before restoring any software. A short
revision, version or local HEAD alone is
not proof. Stop on any mismatch, unknown build, emulation or missing evidence.

**Before changing a cable, selecting a camera or pressing Start**, record in
`$RUN_DIR/signoff.md` the original connections and ports, saved camera identity,
input ID, mode, orientation, resolution and frame rate. Note the saved audio
choice (Auto or the exact manual selection), resolved input and any pending
audio follow separately. Use only the relevant CeraUI fields. Never export a
configuration, credentials or a raw RPC session. If a choice is unknown,
unrestorable or already pending, stop before setup. A switch can persist the
target and defer Auto audio follow until the next Start. Read the restoration
steps below now; they apply even if setup or the test fails.

## Identify both cameras and confirm the primary Start

With both inputs attached once, start on the primary input and read the exact
engine input IDs from the live switch rows in DevTools:

```js
[...document.querySelectorAll('[data-source-switch-row]')].map((row) => ({
  id: row.getAttribute('data-source-switch-row'),
  label: row.textContent?.trim(),
}))
```

For each input, match the row to its physical device and port. Record the
actual capture implementation, driver or plugin version, source format and
negotiated mode in `signoff.md`. Cite the running engine's capture diagnostics
and installed build records for this boot. Verify the path again while each
input is on air. A capability list or an installed package alone does not
show which path ran. Stop if the path is unknown or changes unexpectedly.

For a capture source with `kind=mjpeg` and scalar `pipelineId=v4l_mjpeg`,
prove exactly one unambiguous JPEG family on that same source row. Count
JPEG claimants before checking their fields, and reject any competing JPEG
claim. The matching family may appear anywhere in `inputModes`; do not
assume index zero. It must match `selectedInputMode`, `pipelineId` and
`mediaType`, and its nonempty mode ladder must equal the source's flat
`modes` ladder. Require at least one positive rate in `framerates` or
`other_framerates`; every explicit rung media type must be `image/jpeg`.
Confirm exactly one `v4l_mjpeg` offer for that camera. Unrelated non-JPEG
offers, such as a peer's `libuvch264`, are allowed. USB MJPEG evidence is
unchanged. Never substitute another camera's row or ladder.

For a dual-format UVC camera reported as `uvc_h264` or `uvc_h265`, the JPEG
route is supported only when that same camera has matching evidence for both
its codec format and its unambiguous JPEG split. Confirm the camera's matching
dual split and the JPEG route before treating the row as available. This
exception does not apply to scalar-only cameras or prove physical capture
operation. Ordinary `libuvch264` selection and legacy USB behavior remain
unchanged.

Full `/dev/videoN` IDs such as `/dev/video0` and `/dev/video12` are valid
when reported by the engine. Use `0` or a positive decimal number without
leading zeros. A bare
`videoN` is valid if that is the actual ID, but `video7` and `/dev/video7`
do not identify two inputs. Use the IDs verbatim, not labels, other paths
or values with whitespace. A node number can change or be reused. If the
mapping changes or preflight rejects an actual ID, stop and resolve it before
a new run. Do not edit the ID to pass preflight.

Record both IDs. Stop the setup stream, confirm idle, unplug only the target
and select the primary. Press **Start** and wait for confirmed streaming,
fresh `active_encode.active_input` naming the primary, its capture entry in
`switch_targets` and its moving picture at the receiver. Record that UTC
time. The last confirmed Start determines which absent camera is remembered.
Restarting a service does not clear that persisted state. Do not restart
either service. If the target remains in the initial inventories or picker,
hold the run rather than clearing state.

## Independent physical evidence

Keep all three timed V4L2 inventories below. At **each** stage also record
the actual primary and target identities, physical ports and UTC time in
`signoff.md`, referencing independent evidence: for example, a USB topology
snapshot with port and device identity, or time-matched hardware logs and
labelled setup photos showing the devices, leads and ports. Tie the same
physical devices to the engine IDs from setup. Show the primary still
connected throughout and the target absent, present, then absent.

H.264/H.265 capture through libuvc can keep working without a kernel
`/dev/videoN` node. A missing node proves neither absence nor unplug.
Keep the timestamped listing even when empty and require independent proof
of the physical sequence above. Do not rebind a driver. If identity or
attachment cannot be established at every stage, use a compatible setup
for a new run. A timestamp alone, a UI change or a tool error is not proof.

```bash
ssh "root@$DEVICE_HOST" 'date -u; v4l2-ctl --list-devices' >"$RUN_DIR/v4l2-before.txt"
```

## Invocation and physical actions

Prepare a second shell at the checkout root **before** starting the case.
Use the same host and the exact path printed by the first shell:

```bash
set -euo pipefail
umask 077
DEVICE_HOST='capture-device.example'
RUN_DIR='<paste the exact path printed by the first shell>'
test -s "$RUN_DIR/preflight.txt"
```

In the first shell, substitute the two recorded IDs. Set `UI_ORIGIN` to
the authorized device page's exact `location.origin` (HTTP or HTTPS,
including any nondefault port, no path, trailing slash or credentials).
Check it against the device, not the report. The RPC origin must use the
same host and port, with `ws` for HTTP or `wss` for HTTPS. Check both
clocks against UTC. Enter the existing device password at the hidden prompt,
never in command history, the URL or output.

```bash
UI_ORIGIN="http://$DEVICE_HOST"
case "$UI_ORIGIN" in
  http://*|https://*) RPC_ORIGIN="ws${UI_ORIGIN#http}" ;;
  *) printf 'Invalid device origin\n' >&2; exit 1 ;;
esac
export CERAUI_INPUT_HARDWARE_URL="$UI_ORIGIN/"
export CERAUI_INPUT_PRIMARY_ID='<running input_id>'
export CERAUI_INPUT_TARGET_ID='<unplugged target input_id>'
verify_runner
IFS= read -rs -p 'Device password: ' CERAUI_INPUT_HARDWARE_PASSWORD
printf '\n'
export CERAUI_INPUT_HARDWARE_PASSWORD
export CERAUI_INPUT_HARDWARE=1
CASE_START="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
if PLAYWRIGHT_JSON_OUTPUT_NAME=input-picker-hardware-report.json \
  bun run --filter frontend test:e2e -- \
    --config=tests/e2e/playwright.hardware.config.ts \
    --headed --reporter=line,json; then
  PLAYWRIGHT_EXIT=0
else
  PLAYWRIGHT_EXIT=$?
fi
unset CERAUI_INPUT_HARDWARE_PASSWORD
CASE_END="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
printf '%s\n' "$CASE_START" "$CASE_END" >"$RUN_DIR/case-window.txt"
printf '%s\n' "$PLAYWRIGHT_EXIT" >"$RUN_DIR/playwright-exit-code.txt"
```

Require one device-origin `/ws` RPC connection for the entire sequence.
Observe it passively, without interception, injection or mock calls. Do not
combine evidence across reconnects or count preview traffic as RPC evidence.
After the initial snapshots, require increasing sequence numbers within
each topic. Do not compare counters across topics. In `signoff.md`, record
the exact `sources.hardware` family, not the raw source snapshots.
Require the same value before attach, while attached and after detach.
Compare it with the verified platform and capture evidence. Never derive the
model or capture implementation from this field or substitute a guessed family.
Use only a value accepted by the reviewed `hardwareTypeSchema`. A `generic`
report is not a model and cannot fill gaps in the platform evidence. Never
use mock, test, network or synthetic inputs as the two physical cameras.

1. **Attach.** Wait for the live cockpit on the device origin. Confirm the
   primary picture is on air. Both `devices` and `sources` must show the
   primary and not the unplugged target. Check the live switch roster also
   excludes the target and there is no target row or Switch button. If
   capture details are present, `live_inputs` must also exclude the target
   before attach, including its alternate `videoN` or `/dev/videoN` spelling.
   Unrelated live backups are allowed. A degraded state does not by itself
   mean the primary is lost. A status that omits `active_encode` is a partial
   update and retains the last encode evidence. An explicit
   `active_encode:null` is different. Plug in
   the target capture device, not just its video signal. Leave the primary
   attached. Keep both sources running. Capture
   the attached state in the second shell before unplugging:

   ```bash
   ssh "root@$DEVICE_HOST" 'date -u; v4l2-ctl --list-devices' >"$RUN_DIR/v4l2-attached.txt"
   ```

2. **Switch.** Do not touch the UI. Require fresh `devices` and `sources`
   broadcasts showing the attached video device and its available capture
   row with the same ID and device path.
   The primary must still be active. Verify the target appears in fresh
   `active_encode.switch_targets` as a capture input and has an enabled Switch
   control. Let the test click Switch. Require a successful
   `streaming.switchInput` reply matching the request ID, naming the target
   in `active_input`, with an explicit integer `gap_ms` from 0 through 67
   inclusive and a matching `Switched in Nms` toast. This is the
   **backend command duration (<=67ms)**, including the session target lookup
   and switch call, not a media gap, frame-loss measurement or viewer
   latency. The toast can display zero for a missing value. Neither that
   fallback nor a stopwatch is evidence. Only a status frame received in the
   `sent` or `accepted` phase after this valid request was sent can treat
   `active_encode:null` as transient, and only when that frame explicitly has
   `is_streaming:true` and `stream_lifecycle` absent or `streaming`. Such a
   null clears the prior encode observation, including an earlier apparent B
   activation; it does not prove activation, a stopped stream or viewer
   interruption. A status omitting `active_encode` retains the current
   observation and cannot restore evidence cleared by null. Any null lacking
   explicit `is_streaming:true`, carrying a non-streaming lifecycle, or
   outside these phases fails the check. Any invalid status or indication of
   actual interruption also fails the check.
3. **Confirm activation before detach.** After the reply, wait for fresh status
   naming the target as `active_encode.active_input` with that capture in
   `switch_targets`. Require fresh on-air B after the successful
   request-correlated reply and, if one occurred, the latest qualifying null.
   Its status-topic sequence must increase. Do not detach until this B is
   observed. Confirm its Active row and the target's moving picture at the
   receiver. A saved choice or success reply alone is insufficient. Record
   the time and IDs. Only then physically unplug the target, leaving the
   primary connected. Immediately capture:

   ```bash
   ssh "root@$DEVICE_HOST" 'date -u; v4l2-ctl --list-devices' >"$RUN_DIR/v4l2-detached.txt"
   ```

4. **Prove physical detach.** After activation and unplug, require a fresh
   `devices` inventory confirming the target is gone and a fresh, complete
   `sources` snapshot. The target is either retained as unavailable
   (`available:false, lost:true`) or removed from that snapshot. In both
   cases correlate the three inventories with the independent physical
   evidence above.
   A missing field, stale frame, hidden picker, socket loss or a row disappearing
   by itself proves nothing. Verify **no selectable target**: the target's
   Switch control is absent or disabled and the target is no longer Active.
   After both inventory updates, require a new live status whose
   `active_encode.switch_targets` excludes the target. A missing roster is
   not an empty roster. If capture details are present, `live_inputs` must
   also exclude the target.
5. **Verify continuity and recovery.** Follow the same live session through
   unplug. Require fresh `is_streaming:true` status and receiver evidence of
   continuing output, with no Stop/Start, disconnect or service restart.
   The cockpit must stay visible. Keep the target unplugged. Within the same
   120-second detach window, require the original primary active again with
   its capture entry in the fresh roster. If capture details are present,
   require that primary in `live_inputs` with consistent state and source.
   `continuedInput` must be the exact primary ID. Standby can show removal,
   but cannot finish the test. The seven-minute overall limit still applies.

   **Separately verify the outgoing video.** In `receiver-evidence.md`, link
   the independent receiver's timestamped decoder and connection records for
   this case. Record the route, both commits, case window and UTC observations
   of distinguishable moving A before attach, moving B before unplug and
   moving A again after unplug. Show one uninterrupted receiver session and
   advancing decoded frames throughout. Record every black, standby or frozen
   interval and its duration. A frame counter alone does not prove movement.
   Neither the UI, preview, device status nor the command duration proves
   what viewers saw. Missing, inconsistent or standby-only evidence blocks
   signoff even if the browser passed.

If the automated gate cannot verify the sequence, retain the evidence and
report the gate as incomplete. Never substitute a manual pass, inject a frame,
recreate a row or change a receipt.

## Restore the device on every outcome

After the observations, or immediately on failure or interruption, follow
these steps even if a shell exited early or no report exists. Recovery during
the stream and restoring the saved choices afterward are separate checks.

1. Stop only the QA stream through CeraUI and confirm idle. Do not assume a
   failed test left settings untouched. Return the original physical devices
   to their recorded ports and verify identities before selecting anything.
2. Compare the saved settings with the pre-run notes. In CeraUI restore only
   changed camera choices and their original mode, orientation, resolution
   and frame rate, then the original audio choice if changed. Preserve Auto
   as Auto, not the microphone it happened to resolve to. Do not touch other
   settings or secrets, replace configuration files or start another stream
   to clear a pending choice.
3. Reload the device UI and verify a fresh readback of the saved camera and
   audio selections against the notes. Check that the QA switch left no
   pending follow (`pending_audio_follow_asrc: null`) and, if originally
   selected, Auto resolves as before with the original inputs. A missing
   field is not confirmation. The previous live microphone is not proof of what the
   next Start will use. Confirm the device remains idle. Record the operator,
   UTC time, before/after comparison and restoration outcome in `signoff.md`.
   If the device is unreachable, a choice cannot be restored or verified, or
   another operator changed it, stop and report the discrepancy to the owner.
   Do not guess, overwrite their changes or sign off.

## Required artifact bundle

The UTC-dated `RUN_DIR` is the artifact bundle. Preserve the required facts
below. Do not record passwords, tokens, stream keys, raw WebSocket payloads
or unrelated environment variables. Review logs before retention and redact
secrets. Keep any physical setup photos free of screens and credentials.

1. `ceraui-commit.txt`, containing the verified deployed product commit, and
   `runner-commit.txt`, containing the separate workstation test commit.
2. `preflight.txt`, satisfying the exact model, service, production-mode, and
   no-mock checks above.
3. `v4l2-before.txt`, `v4l2-attached.txt`, `v4l2-detached.txt` and the
   independently correlated physical evidence for all three stages.
4. `playwright-exit-code.txt`, containing exactly `0`, and `case-window.txt`
   with the host's UTC millisecond bounds for this Playwright invocation.
5. `input-picker-hardware-report.json`, the Playwright JSON reporter output.
   Verify one successful desktop execution in `input-picker.spec.ts` under
   `Input picker live-switch gate @hardware`, not just the summary counts.
   The `input-picker-hardware` JSON attachment is a provisional diagnostic
   body, not a path to the receipt. It can survive a failed run. Never use
   it as a pass or substitute it for either required JSON file.
6. `input-picker-hardware.json`, the automated receipt. A `passed` result
   has scope `device-status-only`, not independent video proof. It records both
   origins, the stable source hardware family (`deviceClass`, not a model),
   input IDs, switch command duration, active state and attach/detach evidence.
   Match both origins and IDs exactly. `generatedAt` must be a valid UTC
   timestamp within this case's recorded start and end, not the wider
   setup or journal window. Reject a stale or future receipt. The legacy
   `switchGapMs` field holds the backend duration. `realDetachLostBroadcast`
   and `realDetachRemoved` describe the source snapshot. Exactly one is true.
   `detachUi: "removed"` means no row and no button, even if the source was
   retained as lost. Only a retained lost source can yield `"lost-disabled"`:
   one visible inactive row with one disabled Switch button. Check recovery
   at the receiver even if `continuedStreaming` is true. The runner writes
   this file only after attaching the diagnostic and rechecking recovery.
   A later failure or interruption still invalidates the run.
7. `journals.txt`: after restoration, including on failed runs, review
   both service journals from the first shell. Save the run interval with
   UTC times and relevant events, removing credentials before writing it:

   ```bash
   RUN_ENDED_JOURNAL="$(date -u '+%Y-%m-%d %H:%M:%S UTC')"
   ssh "root@$DEVICE_HOST" 'cat /proc/sys/kernel/random/boot_id'
   ssh "root@$DEVICE_HOST" \
     "journalctl -u ceralive.service -u cerastream.service --since '$RUN_STARTED_JOURNAL' --until '$RUN_ENDED_JOURNAL' --utc --no-pager"
   ```

8. `signoff.md`: both full commits and build checks above, deployed package versions,
   actual model, lab asset ID, booted image, kernel and matching boot IDs
   before and after, observed source family and evidence for both capture paths,
   expected UI and RPC origins, operator
   names and roles, UTC start/end and
   action times, exact primary/target devices, ports and IDs, command exit
   code and explicit backend duration in ms. Give a pass/fail line for
   attach, switch, target activation, physical detach (unavailable or removed),
   no selectable target, stream continuity and recovery. Include the original
   settings and verified restoration result. Review `receiver-evidence.md`
   and its supporting records against this case. Reference the receiver
   observations, logs and photos where applicable.

Copy the generated JSON files into `RUN_DIR`, then verify the bundle before
claiming a pass. Enter the source family from your independent notes, not
the receipt. This local comparison does not configure the hardware test.

```bash
cp apps/frontend/input-picker-hardware-report.json "$RUN_DIR/"
cp apps/frontend/test-results/input-picker-hardware.json "$RUN_DIR/"
test -s "$RUN_DIR/ceraui-commit.txt"
test -s "$RUN_DIR/runner-commit.txt"
verify_runner
cmp "$RUN_DIR/ceraui-commit.txt" <(printf '%s\n' "$PRODUCT_SHA")
cmp "$RUN_DIR/runner-commit.txt" <(printf '%s\n' "$RUNNER_SHA")
test -s "$RUN_DIR/preflight.txt"
test -s "$RUN_DIR/v4l2-before.txt"
test -s "$RUN_DIR/v4l2-attached.txt"
test -s "$RUN_DIR/v4l2-detached.txt"
test -s "$RUN_DIR/playwright-exit-code.txt"
test "$(cat "$RUN_DIR/playwright-exit-code.txt")" = 0
test -s "$RUN_DIR/case-window.txt"
test "$(cat "$RUN_DIR/case-window.txt")" = "$(printf '%s\n' "$CASE_START" "$CASE_END")"
test -s "$RUN_DIR/input-picker-hardware-report.json"
test -s "$RUN_DIR/input-picker-hardware.json"
test -s "$RUN_DIR/journals.txt"
test -s "$RUN_DIR/receiver-evidence.md"
test -s "$RUN_DIR/signoff.md"
jq -e '.stats.expected == 1 and .stats.skipped == 0 and .stats.unexpected == 0 and .stats.flaky == 0' \
  "$RUN_DIR/input-picker-hardware-report.json" >/dev/null
IFS= read -r -p 'Observed sources.hardware: ' source_family
jq -e --arg primary "$CERAUI_INPUT_PRIMARY_ID" --arg target "$CERAUI_INPUT_TARGET_ID" \
  --arg family "$source_family" \
  --arg ui "$UI_ORIGIN" --arg rpc "$RPC_ORIGIN" \
  --arg first "$CASE_START" --arg last "$CASE_END" '
  def utc_ms:
    type == "string" and
    length == 24 and
    test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$") and
    (.[0:19] + "Z" | . == (fromdateiso8601 | todateiso8601));
  .schemaVersion == 1 and
  .status == "passed" and
  .scope == "device-status-only" and
  ($family | length > 0 and (test("\\s") | not) and
    . != "unknown" and . != "mock") and .deviceClass == $family and
  .uiOrigin == $ui and .rpcWebSocketOrigin == $rpc and
  ($first | utc_ms) and ($last | utc_ms) and (.generatedAt | utc_ms) and
  $first <= .generatedAt and .generatedAt <= $last and
  .primaryInputId == $primary and .targetInputId == $target and
  $primary != $target and
  .observed.realAttach == true and
  .observed.switchSuccess == true and
  .observed.switchGapSource == "backend-command" and
  (.observed.switchGapMs | type == "number" and . == floor and . >= 0 and . <= 67) and
  .observed.targetBecameActive == true and
  ((.observed.realDetachLostBroadcast == true and .observed.realDetachRemoved == false) or
   (.observed.realDetachLostBroadcast == false and .observed.realDetachRemoved == true)) and
  (.observed.detachUi == "removed" or
   (.observed.realDetachLostBroadcast == true and .observed.detachUi == "lost-disabled")) and
  .observed.continuedStreaming == true and
  .observed.continuedInput == $primary and $primary != "standby"
' "$RUN_DIR/input-picker-hardware.json" >/dev/null
```

**Passing jq alone is not proof.** Verify the build, physical sequence,
receiver observations and restoration with the operator. Keep any report
from a failed or interrupted run for diagnosis. Never sign it off, even if a JSON file
exists. Missing or contradictory evidence also blocks signoff. Traces,
screenshots, and videos are disabled because this gate enters a device password.
