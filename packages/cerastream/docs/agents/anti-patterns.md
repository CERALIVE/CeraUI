## Anti-patterns

- Never publish this private workspace or use registry pins or sibling links.
- Keep the transport Bun-native. Never rename or remove exported symbols.
- Use the echo server for live tests, not a device service.
- Never hand-edit fixtures. Follow [the producer contract](source-of-truth.md).
