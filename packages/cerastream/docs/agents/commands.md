## Commands

From the CeraUI root:

```bash
bun install --frozen-lockfile
bun run --filter @ceraui/cerastream check
bun run --filter @ceraui/cerastream test
bunx biome check packages/cerastream
```

The `cerastream-client-live` job builds `ipc-echo-server` at the revision in
`packages/cerastream/fixtures/SOURCE.json`. For the same coverage locally,
set `CERASTREAM_TEST_ENGINE` to that binary and `CERASTREAM_REQUIRE_ENGINE=1`.
Only `bun packages/cerastream/scripts/sync-fixtures.ts <commit>` may refresh the corpus.
