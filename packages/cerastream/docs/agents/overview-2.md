## Overview

`@ceraui/cerastream` provides Zod schemas, inferred types and a Bun-native
JSON-RPC 2.0 client over NDJSON and Unix sockets. `connect()` drives the
transport. `NotImplementedError` remains exported for compatibility.
The workspace version and `SCHEMA_VERSION` are independent. The Rust engine
owns the wire contract. See [source of truth](source-of-truth.md).
