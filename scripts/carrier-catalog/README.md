# Offline APN examples

CeraUI maintainers own the reviewed data in `deployment/carriers/`. The
device backend reads it only for [APN Help](../../docs/DEVICE-CONTROLS.md#mobile-data-settings).
It is not a source for profile creation or Automatic APN. Builds consume
checked-in bytes without fetching providers or running Python.

`sources.lock.json` records revisions, source hashes and license evidence.
Debian's mobile-broadband-provider-info is public domain. Android data uses
Apache-2.0 and ChromiumOS shill uses the BSD terms in the notices. Preserve
attribution, modification notes and license text in `THIRD_PARTY_NOTICES.txt`.
Review license, schema and tool changes before updating pins.

`selection.py` groups by exact home network code, including leading zeros.
One unambiguous data login can qualify. The generator and device allow up
to 128 Unicode code points each for the username and password. They reject
control characters, lone surrogates and line or paragraph separators.
Conflicting tuples, restricted
services, unsupported authentication or protocol requirements and missing
data produce no example. `decisions.json` keeps omissions and withdrawals.
A held code needs clear current data and explicit reviewed reinstatement
bound to the proposed lock digest. Do not rebuild from an empty ledger.

## Reproduce and validate

Run from the repository root. For refresh only, use isolated CPython 3.12
on Linux x86_64 with the hash-pinned binary wheels in `requirements.lock`
as in the watch workflow. `prefetch.py --locked` is the network step.
With the verified inputs already in `.cache/carriers/sha256`, use:

```sh
python3 -B scripts/carrier-catalog/prefetch.py --locked --offline
python3 -B scripts/carrier-catalog/generate.py --offline
bun scripts/carrier-catalog/verify.ts
bun test ./scripts/carrier-catalog/verify.test.ts
bun run test:release-package-contracts
```

Generation writes only `.cache/carriers/candidate/` and refuses a different
pending candidate. Compare `v1.json`, `decisions.json` and
`catalog-manifest.json` there with their checked-in counterparts. Inspect
`review.json` for changed fields, losses and holds. `--include-baseline` on
prefetch and `--compare-baseline` on generation reproduce the initial Debian
comparison only, not a normal refresh.

## Review, ship or roll back

The monthly `carrier-catalog-watch.yml` compares upstream inputs on the first
of the month. Check the last successful comparison in Actions. A missing,
failed or held report does not establish freshness. The review artifact
neither changes pins nor updates devices. Source revision dates do not date
individual APN changes.

Both `test_updates.py` and `verify.test.ts` use the repository's Bun
runtime to check the parsed workflow in `check-watch-workflow.ts`. Put
`bun` on the test runner's PATH. The scheduled comparison itself stays
Python-only.

For an update, reproduce proposed inputs separately against the last
accepted snapshot. Review the differences and notices before adopting the
lock, `prefetch.py` lock hash, ledger, manifest, payload and backend
`provider-catalog-digest.ts` together in an app change. Validate the accepted
set with the Bun checks above and `bun run build`. Verify the
[package paths](../ci/release-dependencies.md#offline-apn-help-payload)
and keep carrier files out of `dist/public`. Never install a watch artifact.

To roll back, restore the last reviewed set together, including its notices,
tools and digest, rerun validation and ship the matching app package.
Replacing JSON alone can break the digest check. A failed read leaves the
instructions available without an example and does not change saved profiles.
