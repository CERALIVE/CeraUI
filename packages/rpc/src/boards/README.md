# Add USB socket names for a board

**Settings > USB devices works without a board profile.** It shows devices
with generic port labels. Add a profile when you can point to a physical
socket, such as “Blue USB-A (upper)”, and show which Linux paths lead to it.
A profile groups those paths under one name and distinguishes built-in
hardware from external sockets. It does not enable USB support.

## Before you plug anything in

Agree on a time with everyone using the board. Work off air, with no update
in progress. **Never unplug power.** Leave boot storage, the control connection
and any busy socket alone. Mark those sockets untested. Use only data sockets.

Agents: keep board access read-only. Have the person at the board move the
devices. Do not install tools, change settings or cycle hub power in software.
Switching a hub off and on is not a plug test and can leave the port dead
until reboot. Ask the owner before rebooting and separately before pushing.

Lay the board flat, components up. Face the sockets and agree on names for
each position. Use a landmark for side-by-side sockets. Have these ready:

| Device | What to look for |
| --- | --- |
| USB 3 stick or reader with a USB 3 data cable or adapter, no hub | At least 5000 Mb/s on a USB 3 socket |
| USB 2 device that runs at 480 Mb/s | The USB 2 path, including on a USB 3 socket |
| Full-speed device such as a 12 Mb/s security key | A possible separate companion controller for slower devices |

A camera or reader running at 480 Mb/s proves only the USB 2 side. On the
Orange Pi 5 Plus, the USB 3 root appeared when a key was connected to USB-C,
but it took a camera running at 5000 Mb/s in storage mode to confirm that
path. That did not prove video support.

## Record the board without changing it

Use two existing board shells. Keep the filtered output on your workstation.
Never save an unfiltered event stream, serial numbers or MAC addresses.

In the first shell, get the date and the exact `compatible` value from
`[system]` in `/etc/rauc/system.conf`:

```sh
date -u
awk '/^[[:space:]]*\[/ { system_section = ($0 ~ /^[[:space:]]*\[system\][[:space:]]*$/) }
     system_section && /^compatible[[:space:]]*=/ { print }' /etc/rauc/system.conf
```

Copy the value after `=` without surrounding whitespace. Keep case and
punctuation. Stop if there is not one `[system]` section with one unambiguous
value. Never substitute a model name. The reader uses
[`readRaucCompatible`](../../../../apps/backend/src/modules/system/update-orchestrator/os-identity.ts)
and an exact match. Leave `ceralive-x86-minipc` unmapped.

In the same shell, define `usbcheck` and take an idle snapshot. It prints
the device or root, speed, bus and device numbers, and resolved path.
The last lines show any root port peer links.

```sh
usbcheck() (
  cd /sys/bus/usb/devices || exit 1
  date -u
  for d in usb[0-9]* [0-9]*-*; do
    case "$d" in *:*) continue ;; esac
    [ -r "$d/speed" ] || continue
    printf '%s %s Mb/s bus=%s dev=%s %s\n' "$d" "$(cat "$d/speed")" \
      "$(cat "$d/busnum")" "$(cat "$d/devnum")" "$(readlink -e "$d")"
  done
  for p in usb*/[0-9]*-0:1.0/usb*-port*/peer; do
    [ -L "$p" ] && printf '%s -> %s\n' "$p" "$(readlink -e "$p")"
  done
)
usbcheck
```

In the second shell, start the passive recorder. Wait for the monitor
startup message before the first insertion. Leave it running throughout.

```sh
udevadm monitor --kernel --udev --property --subsystem-match=usb/usb_device |
  grep --line-buffered -E '^(monitor will print|KERNEL\[|UDEV[[:space:]]*\[|ACTION=|BUSNUM=|DEVNUM=|SEQNUM=|PRODUCT=)'
```

## Test one socket at a time

1. Cue the person for **one** move: “Upper blue socket, USB 3 reader.
   Leave it there.” Write down the position now. Do not reconstruct the
   order from memory later. Repeat a visit if the order is uncertain.
2. Wait for `add`. Run `usbcheck` twice in the first shell while the device
   is still connected. Match bus and device numbers to the event. Keep the
   new line and its `usbN` root line. Kernel and udev messages with the
   same `SEQNUM` describe one event. A camera changing modes may disconnect
   and reconnect without anyone moving it.
3. Ask for removal. Do not mount storage. If it mounted automatically, stop
   and have the person eject it safely first. Wait for `remove`, then run
   `usbcheck` to confirm the line disappeared.
4. Repeat with the other devices before moving on. For USB-C data, repeat
   with the hole on the plug facing up and down. Record **hole up** and
   **hole down** separately. Missing or conflicting readings mean unconfirmed,
   not empty. Stop the monitor with Ctrl+C after the final idle snapshot.

Keep one row per visit. For example, this Orange Pi reading came from the
[December 30, 2026 checks](../../README.md#usb-devices):

| UTC date | Socket | Device | Linux name | Controller | Port | Root Mb/s | Device Mb/s |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-30 | Upper blue USB-A | Reader | `2-1.4` | `fc400000.usb` | `1.4` | 5000 | 5000 |

## Turn readings into paths

For `2-1.4`, use `usb2` to find the root **in that snapshot only**. Keep
the entire port `1.4`. Take the first hexadecimal address ending in `.usb`
from the resolved path, not `xhci-hcd.N.auto`. For PCI hosts, check the
address accepted by [`controllerOf`](../../../../apps/backend/src/modules/devices/usb-tree.ts).
Never match by bus number. On a ROCK 5B+ reboot, buses 5 and 6 traded places.

- Use the **root** speed for `rootSide`: 480 means `usb2`, 5000 or more
  means `usb3`. A 12 Mb/s key on a 480 root still uses `usb2`. A dedicated
  12 Mb/s root has no `rootSide` value. See [ROCK 5B+](rock-5b-plus.ts).
- Never infer a path from colour or matching numbers. Reciprocal `peer`
  links can pair root ports, not outlets behind a hub. If one controller
  and port number belong to different pairs, specify `rootSide` on every
  affected path, including downstream paths. Leave ambiguous paths generic.
  Omitting `rootSide` claims both sides unless peer evidence contradicts it.
  That claim cannot overlap a side-specific path.
- Compare with idle readings. On the [Orange Pi 5 Plus](orange-pi-5-plus.ts),
  `1` is a built-in hub, `1.1` is internal wireless and `1.3` and `1.4` lead
  to external sockets. Verify what stays attached before using `place: 'built-in'`.
  A plugged-in peripheral is not proof of an internal device.

## Make the change on the workstation

1. Add one `.ts` file in `packages/rpc/src/boards/`. Follow the examples
   above: default-export a data-only `BoardProfile` with `compatible`, `title`
   and `ports`. Import it in [index.ts](index.ts) and add it to `boardProfiles`.
2. Use one unique `id` per position. Avoid `built-in` and `>` in IDs.
   Group verified paths for one external socket under `place: 'socket'`.
   The first path supplies the stable display address. If a side is unrecorded,
   list only confirmed paths and set `partial: true`. The socket gets its
   name when detected but CeraUI will not claim it is empty.
3. Assign a `network.devices.port.*` `nameKey` only to verified positions.
   Reuse an accurate label or translate the new key in all ten
   [catalogs](../../../i18n/messages/): `ar`, `de`, `en`, `es`, `fr`, `hi`,
   `ja`, `ko`, `pt-BR` and `zh` (`.json`).
4. Add `apps/backend/src/tests/fixtures/usb-captures/<compatible>.json`.
   Store a [JSON array of capture strings](../../../../apps/backend/src/tests/fixtures/usb-captures/ceralive-orangepi5-plus.json).
   Use `controller:port` for an unqualified path. Each qualified path needs
   its own `controller:usb2:port` or `controller:usb3:port` entry, such as
   `fc400000.usb:usb3:1.4`. A bare entry does not prove either side.
5. Add cases in [usb-tree.test.ts](../../../../apps/backend/src/modules/devices/usb-tree.test.ts)
   for the recorded positions, changed bus numbers, companion grouping,
   built-ins and any partial socket. Check that unknown paths stay generic.
   Synthetic boards test the reader, not the wiring.
6. Add a dated summary to the [RPC USB section](../../README.md#usb-devices).
   State the viewing direction, positions, speeds and limits of the checks.
   Keep raw logs out of the repository.

From the CeraUI root with the pinned Bun version, run:

```sh
bun install --frozen-lockfile
bun run lint
(cd apps/backend && bun test ./src/modules/devices/usb-tree.test.ts ./src/modules/devices/usb-monitor.test.ts)
bun run check:tech-debt
bash scripts/check-t18-doc-coverage.sh
```

Before a pull request, also run the [full project gates](../../../../AGENTS.md#commands)
including `bun run test`, `bun run test:e2e` and `bun run build` in a disposable
checkout. Update English and Spanish user docs for new labels in the same release.

## Review checklist

- [ ] The exact board value and idle readings support this profile.
- [ ] Each name traces to a physical visit, not a guess about plug order.
- [ ] Both USB-C orientations and all applicable speeds have results or noted gaps.
- [ ] No paths overlap. Unrecorded sides cannot produce false empty sockets.
- [ ] The registry, catalogs, fixture, tests and dated notes agree.
- [ ] Checks passed and the diff contains no private data.
