<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## THE EXACT-CAPABILITY RULE LIVES HERE, ONCE

### Producer-owned platform, source, and encoder capability shapes [EXISTS]

`intersect-caps.ts` imports `PlatformCaps` and `VideoSourceCap` from the in-repo
`@ceraui/cerastream/messages` subpath. `streaming.schema.ts` imports
`platformCapsSchema`, `videoSourceCapSchema`, `encoderCapsSchema`, and
`encoderCapabilitySchema` from its browser-safe `@ceraui/cerastream/messages` module and
re-exports the resulting `EncoderCapability` type. `capabilitiesMessageSchema`
adds only CeraUI-owned freshness/compatibility fields around those producer
schemas. Never replace these imports with a local interface or `z.object()`;
`producer-wire-type-shadow.test.ts` is the blocking gate.

`capabilities/device-mode-truth.ts` is cerastream ADR-0008 §10 in code: a device's
per-`media_type` mode ladder is the ONLY truth, and a consumer "may filter and it
may display, but it may not construct a mode the engine did not report, and it may
not merge two media types' ladders into one list."

That clause names TWO consumers, which is why the rule lives in this package rather
than in either of them:

- the frontend `ValidationAdapter` decides what the operator is OFFERED;
- the backend `streaming.setConfig` decides what may be PERSISTED.

They must agree BY CONSTRUCTION. An offering the save path would reject is a lie
told to the operator; a save the offering would have disabled is a bypass of the
rule. Two implementations of one rule drift — the frontend #244 defect (unioned
ladders offering a pairing the device could not deliver, failing `not-negotiated`
at the leg) was exactly that class, one layer up. Do NOT fork a per-consumer copy.

`evaluateDeviceMode` answers the SAVE-TIME verdict; `nearestDeliverableMode` answers
the LOAD-TIME clamp target. Both fail OPEN on an unknown — an absent ladder, an
un-normalizable rung, or a kind naming no advertised format never subtracts,
because refusing on an unknown blocks a save the hardware can honour.

### Which tier a camera size serves [EXISTS]

`modesByTier` (`streaming.schema.ts`) is the only answer, for the page, the save, the clamp
and the launch. Never classify a camera's `WxH` with `normalizeResolutionToRung`: that reads
the height alone and is for output sizes and platform limits. It counted 1080x1920 as 1440p.

- **H.264, H.265 and MJPEG (`isCommandedMode`)**: the engine asks the camera for exactly the
  pixels of the tier (`sources/spec.rs`), so only a mode with those pixels serves it. 1920x1200
  is not 1080p, 640x480 is not 480p, and a portrait size serves none. One size is one size,
  not a ceiling: nothing makes it smaller.
- **Raw video (HDMI, Cam Link)**: the engine opens it as it is and scales, so it never refuses
  a size. The height alone counts, also for a portrait signal, and one mode is a ceiling
  (`singleModeSourceCeiling`). Never give a raw size no tier: that disables the whole dialog.
- **A camera with none of the exact sizes** (4:3 only), or with none at a rate that is a setting
  (only 15 fps): its modes count by their short side, as nothing right can be offered. The
  engine decides.
- **With an orientation** (`orientedOutputCaps`): the engine picks the best mode of that
  orientation within the requested size and rate, so a larger request is fine, and one below
  every such mode is refused. `nearestOrientedOutput` is the clamp target then. Any rate that
  the camera lists counts for that, also one that is no setting: a camera with 30 and 24 fps
  answers a request for 25 with 24. Those are in `other_framerates`, only in the list of one
  format (`inputModes`). A saved film rate, 24 or 23.98, is never refused.

