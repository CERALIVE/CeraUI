# Production notification coverage [EXISTS]

Run `bun scripts/ci/notification-bundle.ts` after a production SPA build. An
optional argument selects another **trusted** built assets directory. The guard
executes emitted JavaScript; do not point it at an untrusted bundle.

The fresh frontend build also passes `--compare-columns`. It renders each
production key in every language with six sample counts and compares the
result with the original Paraglide functions. This catches reordered columns
even outside the notification set. Restored package caches run the notification
guard without needing generated source files.

Rolldown's parser collects complete `notifications.*` literals from backend
production source, including constants and event/reason tables. Notices also use
texts from `live`, `network` and `settings`, so every literal there with three or
more segments counts too, such as `live.startFailed.source_unavailable`. That
includes the few source-list reasons with such a key. The scan goes by the shape
and not by the catalog, so a renamed text fails the build. Tests and mocks do not
define the production requirement. Computed `notifications.*` template or
concatenation families are refused: enumerate their complete keys instead. A
notice from any other namespace needs an explicit scanner extension.

The guard imports the emitted namespace chunks. For each language in the
inlang settings it requires exactly one `locale-<code>-<hash>.js` file,
loads it to register its compiled functions, then calls each required message with distinct placeholder values
and an explicit locale. It compares the result with the corresponding JSON
catalog pattern. Missing functions, wrong copy, wrong locale dispatch and wrong
interpolation fail. It never imports the generated source registry, eager test
registration or sourcemaps. Those chunks share code with the app, so the guard
first installs a jsdom page: Svelte's browser runtime reads `window` as it loads.
An empty scan or missing/ambiguous namespace chunk
also fails rather than passing vacuously.

The chunk naming/export contract is intentional: a bundler-layout change must
update the guard, not silently fall back to source translations. Notification
patterns are currently strings; a future plural/select pattern needs explicit
variant coverage before the guard can accept it.

`scripts/ci/tsconfig.json` type-checks the TypeScript guards using the existing
root Node and backend Bun type packages; it introduces no dependency. The
release-package contract suite runs that check alongside the guard tests.

This is build-artifact coverage, not browser-cache, deployed-package provenance
or installed-board qualification. The frontend unit test separately drives the
real facade and notification resolver in every locale. No label or translation
is changed; English and es-419 user documentation is unaffected.
