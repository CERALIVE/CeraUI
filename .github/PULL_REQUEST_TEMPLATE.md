<!-- No statistics dumps, no auto-generated changelogs, no diffstat blocks, no AI narration. -->

**Affected repo & language:**

## What

<!-- What changed? One paragraph, plain English. -->

## Why

<!-- Why does this change exist? Link issues/specs if relevant. -->

## How to verify

<!-- Concrete steps a reviewer can follow to confirm it works. -->

## Risks

<!-- What could break? Rollback plan if needed. "None" is fine if genuinely none. -->

---

**Checklist**

- [ ] Rule A: update affected authoritative docs in this PR for every behavior or structure change. Review [AGENTS.md](../AGENTS.md#hard-rules) and [README.md](../README.md#documentation); edit only affected claims, navigation or instructions. Keep instructions within budget and affected docs/, versions.yaml, architecture and OpenSpec current.
- [ ] User docs (Rule G): no user-visible change, OR ceralive-docs PR <link> updates English and Spanish, plus ceralive-website PR <link> if a landing claim changed
- [ ] Started from updated main; branch rebased on latest canonical branch (Rule B)
- [ ] Rule D local-scratch reference check passes for tracked files
- [ ] Tests pass; QA evidence attached or linked
