<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## FEDERATION LIB BUILD (Task 39) [EXISTS]

`vite.federation.config.ts` is a SEPARATE Vite lib-mode build (not the SPA `vite.config.ts`)
that emits the Encoder/Audio/Server config dialogs as standalone ES-module bundles for the
version-federation hosting/signing contract (root `AGENTS.md` → version-federation). It runs
via `bun run build:federation` from the CeraUI root (delegates to the frontend
`build:federation` script).

- **Entries**: `src/lib/federation/{encoder-entry,audio-entry,server-entry}.ts` →
  `dist/federation/<ceraui-version>/{encoder,audio,server}.js` (`formats: ["es"]`,
  per-entry `fileName`). Each wrapper exports `federationAbiVersion` and
  `mountDialog`, owns the bundled Svelte mount/unmount lifecycle, and receives
  the typed host adapter. Shared graph code is split into sibling chunks
  co-located at the same versioned path.
- **`<ceraui-version>`** is read at build time from the workspace-root `package.json` `version`
(CalVer, `2026.12.2` prepared for release), the single source of truth, matching the platform's
  `ceraui-version` claim.
- **The catalog is STATIC here, not lazy.** Each entry still calls
  `registerFederationMessages()` (`@ceraui/i18n/eager`) at module scope and
  `applyFederationLocale(options.locale)` at mount. Federation alone compiles
  Paraglide with `outputStructure: "locale-modules"` into
  `node_modules/.cache/federation-i18n`; `vite.federation-i18n.ts` routes the
  generated barrels' direct message imports AND the runtime shim to that output.
  Only the namespaces the three dialogs render (`FEDERATION_NAMESPACES` in
  `lib/federation/messages.ts`) are bundled, each in all ten locales, with no
  externals or new catalog chunks; `tests/federation/federation-namespaces.test.ts`
  fails when a built bundle references a key from any other namespace. The SPA
  keeps its direct imports, message-module compiler output and lazy namespaces
  unchanged. Never route only messages: a second locale runtime
  would ignore the host's locale. The final hosted artifacts use full Rolldown
  output minification rather than ES-library whitespace preservation.
- **Size and parity gates:** after building both outputs, run
  `bun scripts/ci/bundle-report.mjs` from the root. The November 2026
  [dependency baseline](../../../../docs/agents/dep-baseline-as-of-2026-11.md#federation-budgets-and-size-analysis)
  records the measured toast-host/audio budgets and displaced ceilings.
  Before signing or upload, publication tests the built federation assets and
  enforces the gzip budgets with `--federation-only`;
  `sources-view-model` is the existing Audio/Encoder shared projection,
  now explicitly baselined. The federation harness also renders every locale
  module against the frozen catalog fixtures (`federation-catalog.test.ts`).
- **Isolation**: this build NEVER touches the SPA `dist/public` output, runs no
  PWA/service-worker plugin, and emits no `index.html`. The SPA and federation
  Vite configs share the added exact `tailwind-variants` alias; their output
  directories and PWA behavior remain separate. The federation Vite config
  excludes device-only layout, Live, Network, Settings, System Logs and development
  tabs from Tailwind's scan of `federation.css`. Hosted dialogs and their shared
  dependencies remain scanned. Shared Wi-Fi operation keys live in
  `src/lib/rpc/wifi-operation-keys.ts` so subscriptions need no Network view import.
  The same exclusion list rejects imports from those directories so a new
  component cannot silently lose its utility styles.
- **Device-only code**: `__DEVICE_AUDIO_DELAY__` is `true` in the SPA and unit-test
  configs and `false` here. `AudioDialog` builds its live-delay controller
  (`audio/liveAudioDelay.svelte.ts`) and `AudioDialogContent` renders its live
  markup only behind the raw global, so Rolldown drops both, templates included,
  before linking. A re-exported constant folds only after chunking and leaves the
  dead Svelte templates in `audio.js`.
- **Encoder live output**: Only `LiveView` supplies `liveProgram`. The SPA and
  unit tests enable `__DEVICE_LIVE_PROGRAM__`. Federation disables it so
  `encoder.js` omits session checks, native-mode validation for temporary
  output and the live Apply timing choice. Hosted saves still use the host's
  settings and capabilities. Revisit this boundary if the host gains a live
  program feed or streaming status. The device build checks the emitted
  JavaScript for the same live markers that `scripts/federation-assets.test.mjs`
  rejects in hosted entries and shared chunks.
- **CI ordering caveat**: the backend `build` script does `rm -rf ../../dist/`, so
  `build:federation` MUST run AFTER `bun run build` (the full SPA/backend build) — never before,
  or its output is wiped.
