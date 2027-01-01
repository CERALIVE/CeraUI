# Passive radio health

## What the device reports [EXISTS]

Open Network, expand a modem's Details and select Radio health. The card
shows the current registration and connection summary. The dialog adds
signal measurements, observation times, other links and recent history.
Opening the dialog reads the device cache. It never scans, reconnects,
changes the bond or opens a modem port.

The active ModemManager adapter supplies registration. A connected bearer
doesn't prove Internet access. Service limited to SMS or emergencies isn't
ordinary data service. A router dongle's Ethernet link doesn't establish
its cellular registration. Missing values stay unavailable.

Two warnings have separate requirements:

- An explicit denial must match the SIM's home network and name a subscriber
  or service rejection. Searching, roaming, congestion, a rejected device
  or an old rejection after recovery aren't grounds to blame the SIM.
- An attached and registered modem must have two recent consecutive failed
  checks on its own interface. The existing steering policy still waits
  for three failures. These checks can fail while traffic continues, so
  the panel doesn't recommend disconnecting the modem.

The device samples about every 30 seconds. Each modem retains at most 120
samples and 128 USB events in memory. Broadcasts carry the latest sample. The local dialog
requests history for the matching reading. A modem or SIM change withdraws
the old history and clears references to it in other rows. Registration and
samples expire after 65 seconds. A failed-check warning expires when the
older of the two failures reaches 15 seconds. Recent USB events refer to the physical
port, not a proven cause. A rise in sent bytes shows traffic; a flat counter
doesn't prove radio silence. Radio records stay out of gateway status.

## Measurement limits [PARTIAL]

Which fields appear depends on the observations the device already has.
The panel keeps the LTE and 5G measurements separate when ModemManager
supplies both. It never treats a single summary as two measurements.
Only a reported band is shown. CeraUI doesn't query vendor firmware, use a secondary serial port,
infer a band from a channel, or claim that a neighboring modem caused
interference. The D-Bus and command-line adapters need not supply the same
detail. Demo mode doesn't inspect the host journal or interface counters.

To disable sampling, create `/run/ceralive/radio-health-disabled`. Remove
it to allow the next poll. The file doesn't change modem settings.

## Verification

The backend producer, runtime, committed snapshot and replay tests cover
registration changes, probes, history, SIM replacement and synthetic
interference contrasts. The separate serial prototype runs only as test
fixtures. Its pseudoterminals do not qualify physical hardware. The panel
component tests and browser spec exercise the local operator view.
Hardware qualification still requires measurements on the actual modem,
firmware, connection and carrier in use.
