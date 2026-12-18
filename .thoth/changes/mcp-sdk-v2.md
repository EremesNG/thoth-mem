# Change: mcp-sdk-v2

**Classification**: substantial
**Scope**: cross-cutting
**Uncertainty**: medium
**Risk**: high

## Log

Verbatim request (2026-12-17):

> Ahora quiero atacar la migracion que tenemos pendiente, solo entonces pensamos en un PR.

Context: the pending migration recorded after `mcp-tool-call-ergonomics` is the move from `@modelcontextprotocol/sdk` 1.x to the SDK v2 packages and protocol revision 2026-07-28.

Human decisions (2026-12-17, question tool):

- Scope: "SDK v2 + servidor en ambas eras; clientes internos en 2025".
- Branch: "Rama nueva encima de la actual" — `feat/mcp-sdk-v2` created from `fix/mcp-tool-call-ergonomics` (f4e2859).
- Plan ready (2026-12-17): the human chose "Parar". No plan review was run and nothing is implemented. Authorization stays pending.
- Resumed with: "Retomemos, adelante con la revisión con oracle". This is conditional consent: implementation starts on a valid OKAY.

Final verification round 1 (Oracle, FAIL, 1 blocker) and repair (commit 2944c9f):

- R-2/S-2, S-5: SDK 2.5.0 lifts `_meta['io.modelcontextprotocol/clientInfo']` into `ctx.mcpReq.envelope` on 2025-era requests as well. `describeRequest` preferred the envelope over `initialize` client info, so on a 2025 connection a first sessionless save that claimed `thoth-mem-pi` suppressed the generic session and its final summary, and the inverse claim created a generic session for an initialized Pi client.
- Repair: `createConnectionServer(runtime, era = 'legacy')`, where `runStdioServer` passes the factory context's `era`. Modern connections read only the envelope; legacy connections read only `getClientVersion()`.
- Regressions:
  - `tests/tools/connection-session.test.ts` covers both conflicting directions in-process.
  - `tests/integration/mcp-stdio-shutdown.test.ts` covers the `runStdioServer` legacy path end to end, through finalization.
  - All three fail on 4b03125 source and pass on the repair.
- The 2026 `thoth-mem-pi` envelope case still passes.
- Checks: `pnpm run build`; `pnpm test` (1446 passed, 3 skipped); `pnpm run integration:verify`; `git diff --check`.

Implementation notes (root, 2026-12-17, commit 4b03125):

- Dependencies resolved to `@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.5.0 (lockfile). `@modelcontextprotocol/sdk` 1.29.0 stays in the lockfile only as a transitive dev dependency of the Pi 1.5.0 SDK.
- The low-level-`Server` assumption was dropped: v2 marks `Server` `@deprecated` for non-advanced use, so `McpServer` is kept. It is constructed without declared capabilities, so it installs no eager handlers, and thoth-mem's `tools/list` and `tools/call` (registered by method string) are the only tool handlers.
- Client-name resolution moved out of `src/tools/index.ts` into `src/server.ts` as `ToolSessionPolicy.describeRequest(ctx)`. A value import of `CLIENT_INFO_META_KEY` in `tools/index.ts` had made `dist/pi.js` and `dist/opencode.js` import `@modelcontextprotocol/server`; both bundles now import only `@modelcontextprotocol/client`.
- Each `createConnectionServer` finalizer is idempotent and remembers its first failure; later calls rethrow it. The SDK `onclose` path swallows the failure so that `runStdioServer`'s shutdown can report it.
- Wire-level parity follows the round-2 caution: the e2e test records raw JSON-RPC results through its own child transport and compares `JSON.stringify(result.tools)` from the wire.
- Mutation checks, each reverted afterwards:
  - The plan's original `envelope.clientInfo` lookup fails the 2026 `thoth-mem-pi` test.
  - Closing the store in a connection's `onclose` fails the probe-discard test.
  - Bridge `versionNegotiation: 'auto'` fails the one-child assertion with two child PIDs.
- POSIX: the real-SIGTERM case (skipped on win32) passed in WSL Ubuntu (Node 22.22.1, `pnpm install --frozen-lockfile` on a clean clone of the branch), together with `mcp-stdio-shutdown` and `mcp-stdin-eof` (8/8).
- Checks on Windows:
  - `pnpm run build`
  - `pnpm test`: 92 files passed and 1 skipped; 1443 tests passed and 3 skipped. This includes the packed four-host smoke in `tests/packaging/first-product.test.ts`.
  - `pnpm run integration:verify`
  - `git diff --check`
  - No `@modelcontextprotocol/sdk` reference remains outside the lockfile, `dist`, `node_modules` and archived records.

Plan review round 1 (Oracle, REJECT, 3 blockers) and repairs:

- S-5/R-3: the plan read `ctx.mcpReq.envelope?.clientInfo?.name`. In both 2.5.0 and 2.6.0 the envelope keeps the namespaced key `io.modelcontextprotocol/clientInfo` (`CLIENT_INFO_META_KEY`), and the published `RequestMetaEnvelope` type is `{}`; root confirmed this in `index-Bw6eohQt.d.mts:377`. Repair: a type-guarded lookup by `CLIENT_INFO_META_KEY` on modern connections, `getClientVersion()` on legacy ones, and native admission stays marker-only.
- S-3: two independent saves cannot be literally identical, because session, evidence and memory IDs, timestamps, and modern `_meta`/`resultType` differ. Repair: definitions, instructions and error envelopes must be byte-identical; saves must be equal after normalizing generated values; each save's IDs, session link and text/structured agreement are checked per era; SDK-owned metadata is excluded. The delta wording is aligned.
- Round 2 (Oracle retry): OKAY, all three blockers resolved. Caution taken into implementation: compare the wire-level `tools` array for byte identity rather than SDK-parsed objects, whose `inputSchema` key order differs between codecs.
- S-4/R-1: `serveStdio(factory, { onerror })` hides its transport, SIGTERM is not graceful on Windows, and nothing tested a finalization failure. Repair: an explicit `StdioServerTransport` passed through `options.transport` with a chained `onclose`, and one centralized idempotent shutdown. Real-signal checks run on POSIX only; on all platforms an in-process test with injected streams covers a synthetic signal, transport close, a forced finalization failure (stderr and exit code 1) and probe disposal.

Exploration (root, 2026-12-17):

- Current SDK use: `@modelcontextprotocol/sdk` ^1.29.0 in `package.json` dependencies.
  - Server: `src/server.ts` (`McpServer`, using only `server.server` low-level handlers since the ergonomics change), `src/tools/index.ts` (`ListToolsRequestSchema`/`CallToolRequestSchema` handlers, `ToolAnnotations`), `src/index.ts` (`StdioServerTransport` + `server.connect`; own stdin `end`/`close` and signal listeners because SDK 1.29 stdio does not report stdin EOF).
  - Client: `src/integration/mcp-child-client.ts` (`Client`, `StdioClientTransport`, patched `transport.close` for the Windows tree kill), used by Pi (`src/integration/pi/mcp-client.ts`, client name `thoth-mem-pi`) and OpenCode (`src/integration/opencode/plugin.ts`).
  - Tests: 13 test files import the SDK (`Client`, `InMemoryTransport`, `StdioClientTransport`, `LATEST_PROTOCOL_VERSION`, `InitializeResultSchema`). `tests/packaging/first-product.test.ts` pins the dependency list; `tests/setup/pi-project.test.ts` links `@modelcontextprotocol/sdk` into a fixture `node_modules`.
  - `scripts/build.mjs` bundles with `packages: 'external'`, so the SDK packages stay runtime dependencies of `dist/index.js`, `dist/pi.js` and `dist/opencode.js`.
- SDK v2 facts (published tarballs of `@modelcontextprotocol/server`/`client` 2.6.0 and the official migration guides `upgrade-to-v2.md` and `support-2026-07-28.md`):
  - Packages split into `@modelcontextprotocol/server` (+ `/stdio`) and `@modelcontextprotocol/client` (+ `/stdio`); both re-export shared types and `InMemoryTransport` (halves of a linked pair must come from one package). Node >= 20, zod ^4.2.0 (repo has ^4.4.3).
  - `setRequestHandler` takes method strings (`'tools/list'`, `'tools/call'`); handler context is `ctx`; handler returns are spec-typed.
  - A hand-wired `server.connect(new StdioServerTransport())` serves only the 2025 era. `serveStdio(factory)` serves both eras: the opening message selects the era and one factory instance is pinned per connection; the factory may also build one discarded probe instance. Its transport closes itself on stdin EOF.
  - On 2026-pinned connections `getClientVersion()` returns `undefined`; per-request identity is in `ctx.mcpReq.envelope` (`clientInfo` is a SHOULD and attribution-only).
  - The 2026 codec strips the deleted `execution.taskSupport` member; v2 advertises no `execution.taskSupport`. Declared draft-07 `$schema` keeps draft-07 validation semantics.
  - `McpServer` instructions are returned in both the `initialize` and `server/discover` results.
  - Client `versionNegotiation` defaults to `'legacy'` (plain `initialize`). With `'auto'` or `{ pin }`, the base `StdioClientTransport` probes on a disposable sibling process spawned from the same parameters; subclasses probe in place.
  - Behavior changes: no `MCP error <code>:` prefix on relayed errors, in-flight handlers are aborted on transport close, list verbs auto-aggregate pages, stdio caps a single message at 10 MB, non-JSON stdout lines are skipped.
  - `InMemoryTransport` connects 2025-era instances only; 2026 coverage over stdio needs a spawned `serveStdio` process.
- Release age: `@modelcontextprotocol/server` 2.6.0 was published 2026-12-17T18:55Z and 2.5.0 on 2026-12-08. The workspace enforces pnpm's `minimumReleaseAge` (it has `minimumReleaseAgeExclude` entries), so the install resolves the newest version old enough to pass the gate rather than excluding 2.6.0.
- Relevant memory: concurrent processes opening an uninitialized database can race in schema bootstrap, and revision-11 migration took 70–80 s on a real database. A sibling probe process per Pi/OpenCode connection would open the database twice; this is why internal clients stay on the 2025 handshake.

## Specs

### Intent

thoth-mem runs on the MCP SDK v2 packages, and its stdio server serves both 2025-era clients and clients that negotiate protocol revision 2026-07-28 from one tool registry. Every existing client keeps the same tools, instructions, results, error envelopes, connection sessions and shutdown behavior, and the Pi and OpenCode bridges keep their single child process per connection.

### Non-goals

- Streamable HTTP serving, auth, `requestState`, multi-round-trip `input_required`, `subscriptions/listen` features, cache-hint tuning, and logging via `ctx.mcpReq.log`.
- Moving the Pi and OpenCode internal clients to 2026-07-28 negotiation.
- Changing tool names, schemas, descriptions, annotations, error codes or messages, apart from dropping `execution.taskSupport`.
- Version bump, release, push or PR.

### Acceptance

- S-1: The SDK v2 packages replace `@modelcontextprotocol/sdk`. `@modelcontextprotocol/server` and `@modelcontextprotocol/client` are the only MCP runtime dependencies, at the newest 2.x version that passes the workspace release-age gate. No source, test, script, packaging test or current doc imports or names `@modelcontextprotocol/sdk`; archived records are excluded. `pnpm run build` and the TypeScript check pass.
- S-2: A 2025-era client (`initialize` handshake, including Claude Code, Codex and generic stdio clients) gets the same server info, instructions, capabilities, six tool definitions and `tools/call` results and envelopes as before. The only exception is that `execution.taskSupport` is no longer advertised; this is a deliberate re-baseline of `tests/tools/fixtures/tools-list-baseline.json`.
- S-3: A client pinned to 2026-07-28 over stdio connects to the built server without an `initialize` handshake.
  - Instructions, the six tool definitions, and the `thoth-mem.mcp.error` envelopes for the same invalid inputs (an `invalid_request` with an unknown key, and `unknown_tool`) are byte-identical to the 2025 ones.
  - A successful save is equivalent to the 2025 save once the generated values are normalized: session, evidence and memory IDs, and timestamps.
  - Each era's save is also checked on its own: its IDs are well-formed, it is linked to that connection's `mcp` session, and its `text` content is the JSON of its `structuredContent`.
  - SDK-owned protocol metadata (result `_meta`, `resultType`) is excluded from cross-era comparisons.
- S-4: Process lifecycle in both eras: one `MemoryService` per server process is shared by every factory instance. Each connection's generic `mcp` session is finalized exactly once with a derived summary on stdin EOF, transport close, SIGINT or SIGTERM. The database is closed after finalization and the process exits 0 with empty stderr. A finalization failure is reported on stderr with exit code 1. Signal delivery to a real child process is verified on POSIX; on Windows, where `child.kill` terminates abruptly, the signal path is verified in-process. A discarded probe instance never creates, finalizes or closes anything shared.
- S-5: Connection attribution in both eras: the `THOTH_MEM_NATIVE_HOST` launch marker still decides native admission. The `thoth-mem-pi` client name still opts out of the generic connection session, read from `initialize` client info in 2025 and, in 2026, from the request envelope entry keyed by the exported `CLIENT_INFO_META_KEY` (`io.modelcontextprotocol/clientInfo`) through a type guard, because the published `RequestMetaEnvelope` type is `{}`. A generic 2026 client gets one unverified per-connection session, as in 2025.
- S-6: The Pi and OpenCode bridges use the v2 `Client` and `StdioClientTransport` with legacy negotiation, so they spawn exactly one server process per connection and no probe sibling. Their observable behavior is unchanged: envelope pass-through and sanitization, bounded errors, startup and request timeouts, abort, stale-connection handling, and the Windows process-tree close.
- S-7: The tools spec, `docs/agent` routes and `AGENTS.md` describe the SDK v2 packages and the two-era stdio server, and the packed-plugin verification passes.

## Decisions

- Human: scope is SDK v2 plus a two-era stdio server; internal clients stay on the 2025 handshake (see Log).
- Human: work on `feat/mcp-sdk-v2`, stacked on `fix/mcp-tool-call-ergonomics`; PR decisions come after the migration.
- Assumption (technical, reversible): use a dependency range of `^2.5.0` and let the lockfile resolve the newest version that passes `minimumReleaseAge`. Do not add a release-age exclusion for 2.6.0.
- Assumption (technical, reversible): build tools on the low-level v2 `Server` instead of `McpServer`. thoth-mem already owns `tools/list`/`tools/call`, and v2 `McpServer` eagerly installs handlers for declared capabilities. If the low-level `Server` lacks instructions in `server/discover`, keep `McpServer` and verify that its eager handlers are replaced by ours.
- Assumption (technical, reversible): split `createServer` into a shared runtime (configuration, `MemoryService`, launch marker) and a per-connection server builder. `createServer` keeps its exported shape for in-process tests and library users.
- Assumption (technical, reversible): the stdio entry builds its own `StdioServerTransport(stdin, stdout)`, passes it as `serveStdio(factory, { transport, onerror })`, and then chains onto the `onclose` that `serveStdio` installs on that transport. Shutdown is also triggered by stdin `end`/`close`, SIGINT and SIGTERM.
  - Shutdown is one idempotent function: it finalizes every live instance (instances are tracked per factory call), collects finalization errors, then closes the `serveStdio` handle and the shared service, and reports any error on stderr with exit code 1.
  - `server.onclose` finalization stays idempotent and records errors for this shutdown to report instead of throwing inside the SDK.
  - The entry is exposed as a function that takes stdio streams, so in-process tests can inject streams and a finalization fault.
- Assumption: `execution.taskSupport: 'forbidden'` is dropped because the tasks feature was removed from v2 and the 2026 codec strips it. Omitting it means the same as `forbidden`.

## Risks

- R-1: Shutdown and session finalization regress under `serveStdio`: sessions finalized twice or never, the database closed before finalization or by a discarded probe instance, a hung process, or lost finalization errors (S-4).
- R-2: Wire regressions for existing 2025 clients or the Pi and OpenCode bridges: changed tool definitions, results, error text or envelope routing, timeouts, or the Windows tree kill (S-2, S-6).
- R-3: A 2026 connection is attributed incorrectly: a generic client admitted as native, a native client given a generic session, or a crash when `getClientVersion()` is `undefined` (S-3, S-5).
- R-4: Dependency and packaging regressions: an unvetted fresh release, missing runtime packages in the packed tarball or Pi project install, or the OpenCode Node boundary importing a forbidden module (S-1, S-7).

## Deltas

- `ADDED tools` **The stdio Server MUST Serve Both Protocol Eras** — The stdio MCP server MUST serve clients that open with the 2025-era `initialize` handshake and clients that negotiate protocol revision 2026-07-28 from one tool registry, with the same server instructions, six tool definitions, and error envelopes in both eras, and `tools/call` results that differ only in generated identifiers, timestamps, and SDK-owned protocol metadata. Each connection MUST receive its own connection-session state in either era, and shutdown MUST finalize each generic connection session exactly once before the shared store closes. Pi and OpenCode bridges that launch the server as a child MUST keep the 2025 handshake and MUST NOT spawn an additional server process for protocol-version probing.
  - GIVEN the built server launched over stdio; WHEN one generic client connects with `initialize` and another pins 2026-07-28, each lists tools, saves a memory, sends an unknown key and an unknown tool, and closes stdin; THEN both receive identical tool definitions, instructions and error envelopes and equivalent save results (generated identifiers, timestamps and SDK-owned protocol metadata excepted), each save belongs to its own finalized `mcp` connection session, and each process exits 0 with empty stderr.

## Plan

Approach. Tests come first: the new two-era stdio e2e test and the re-baselined tools fixture are written before the source migration and must fail on the current branch.

Dependency step:
- `pnpm remove @modelcontextprotocol/sdk`
- `pnpm add @modelcontextprotocol/server@^2.5.0 @modelcontextprotocol/client@^2.5.0`
- Confirm the resolved version in `pnpm-lock.yaml` and that it passes the release-age gate.

Source migration:
- Rewrite imports in place. The codemod is not run; manual edits are reviewed file by file.
- Change `setRequestHandler(Schema, …)` to method strings.
- Make tool handlers read `ctx`.
  - `connectionSession` receives the client name. On modern connections it comes from a type-guarded lookup of `ctx.mcpReq.envelope?.[CLIENT_INFO_META_KEY]` (an object with a string `name`); on legacy connections it comes from `getClientVersion()?.name`.
  - Native admission stays marker-only.
- Remove `execution` from the definitions.
- `src/index.ts` creates `new StdioServerTransport(stdin, stdout)`, calls `serveStdio(factory, { transport, onerror })`, chains onto the `transport.onclose` that the SDK installed, and runs the centralized shutdown described in Decisions.
  - The shared runtime and per-instance finalizers live in `src/server.ts`.
- `mcp-child-client.ts` keeps the legacy negotiation default, set explicitly as `versionNegotiation: { mode: 'legacy' }` so the no-sibling behavior is intentional, and keeps the patched close.
- Tests use the `@modelcontextprotocol/client` `InMemoryTransport` for both halves.
- Error-text assertions that pinned the `MCP error -32602` prefix are updated to v2 messages.

Focused checks:
- `pnpm exec tsc --noEmit -p .`, or the repo's type-check path through `pnpm run build`.
- `pnpm exec vitest run tests/tools --config vitest.unit.config.ts`
- After `pnpm run build`: `pnpm exec vitest run tests/integration/mcp-stdin-eof.test.ts tests/integration/mcp-two-era-stdio.test.ts tests/integration/mcp-child-client.test.ts tests/integration/pi-native-plugin.test.ts tests/integration/opencode-native-plugin.test.ts tests/integration/pi-mcp-client.test.ts --config vitest.integration.config.ts`
- A manual stdio replay against `dist/index.js`, once with `initialize` and once with a pinned 2026 client.

Broad checks: `pnpm run build`, `pnpm test`, `pnpm run integration:verify`, `git diff --check`, and `grep -rn "@modelcontextprotocol/sdk"` outside `.thoth/changes/archive`, `dist`, `node_modules` and `.claude/worktrees`.

- [x] S-1: Swap dependencies and migrate every import
  - Commit: 4b03125
  - Owner: root
  - Writes: package.json, pnpm-lock.yaml, src/index.ts, src/server.ts, src/tools/index.ts, src/integration/mcp-child-client.ts, tests (13 files that import the SDK), tests/packaging/first-product.test.ts, tests/setup/pi-project.test.ts
  - Check: `pnpm run build` passes; the dependency list test expects `@modelcontextprotocol/client` and `@modelcontextprotocol/server`; the grep finds no `@modelcontextprotocol/sdk` in the scoped paths (R-4).
- [x] S-2: Keep the 2025 wire unchanged except `execution`
  - Commit: 4b03125
  - Owner: root
  - Writes: src/tools/index.ts, tests/tools/fixtures/tools-list-baseline.json, tests/tools/published-schema.test.ts, tests/tools/mcp.test.ts
  - Check: the paired `tools/list` regression matches the re-baselined fixture with only `execution` removed. Every existing `tests/tools` envelope assertion passes unchanged, and `mcp-stdin-eof.test.ts` passes with an `initialize` client (R-2).
- [x] S-3: Serve 2026-07-28 over stdio with the same registry
  - Commit: 4b03125
  - Owner: root
  - Writes: src/index.ts, src/server.ts, tests/integration/mcp-two-era-stdio.test.ts (new)
  - Check: the new test spawns the server twice over stdio, once with a 2025 client and once with a client pinned to `2026-07-28`. The 2026 client uses an in-place-probing `StdioClientTransport` subclass so the test itself never launches a sibling. Each lists tools and gets instructions, saves, sends an unknown top-level key and an unknown tool, and closes stdin. The test asserts:
    - byte-identical definitions, instructions and error envelopes;
    - save payloads that are equal once session, evidence and memory IDs and timestamps are normalized;
    - for each era: valid IDs, the save's session is that connection's `mcp` session, and `text` equals the JSON of `structuredContent`;
    - no comparison of `_meta` or `resultType`;
    - the negotiated version is `2026-07-28` (R-3).
- [x] S-4: Two-era shutdown and finalization
  - Commit: 4b03125
  - Owner: root
  - Writes: src/index.ts, src/server.ts, tests/integration/mcp-two-era-stdio.test.ts, tests/integration/mcp-stdin-eof.test.ts
  - Writes (also): tests/integration/mcp-stdio-shutdown.test.ts (new, in-process)
  - Check (R-1):
    - Spawned processes, both eras, all platforms: stdin EOF gives exit `[0, null]`, empty stderr and exactly one finalized `mcp` session summary per connection.
    - Spawned, POSIX only (skipped on win32): a real SIGTERM to the child gives the same result.
    - In-process, all platforms, with injected `PassThrough` streams:
      - `process.emit('SIGTERM')` and closing the injected transport each finalize once and close the service.
      - A forced finalization failure (spy on `service.lifecycle` that throws) writes the error to the injected stderr, sets exit code 1, and still closes the service.
      - A factory-built probe instance closed before the pinned one leaves the service open and creates no session.
- [x] S-5: Attribution in both eras
  - Commit: 4b03125
  - Owner: root
  - Writes: src/server.ts, src/tools/index.ts, tests/tools/connection-session.test.ts, tests/integration/mcp-two-era-stdio.test.ts
  - Check: existing connection-session cases pass in the 2025 era. In the 2026 era, a client named `thoth-mem-pi` without the marker gets no generic session, and a generic client gets an `mcp` connection session. Only the marker admits native fingerprints (R-3).
- [x] S-6: v2 bridges with legacy negotiation
  - Commit: 4b03125
  - Owner: root
  - Writes: src/integration/mcp-child-client.ts, tests/integration/mcp-child-client.test.ts, tests/integration/pi-native-plugin.test.ts, tests/integration/opencode-native-plugin.test.ts
  - Check: the existing bridge suites pass. A test asserts that one bridge connection spawns exactly one child process: a fixture launcher counts its starts (R-2).
- [x] S-7: Specs, docs and packed verification
  - Commit: 4b03125 (the tools spec delta is applied at archive)
  - Owner: root
  - Writes: .thoth/specs/tools/spec.md (at archive), docs/agent/surfaces.md, docs/agent/testing.md, docs/agent/native-lifecycle.md, AGENTS.md
  - Check: `pnpm run integration:verify` passes, packed plugins included. The docs name the v2 packages and two-era stdio serving (R-4).

## Authorization

**Plan review**: OKAY
**Implementation**: AUTHORIZED

Plan review round 2 (Oracle task subtask_thoth-oracle_1797563574099_043be012) returned OKAY. The human's "Retomemos, adelante con la revisión con oracle" was conditional consent to implement on OKAY.

## Verification

**Oracle envelope**:

```thoth-result
PENDING
```

- S-1: PENDING | check | evidence
- S-2: PENDING | check | evidence
- S-3: PENDING | check | evidence
- S-4: PENDING | check | evidence
- S-5: PENDING | check | evidence
- S-6: PENDING | check | evidence
- S-7: PENDING | check | evidence
- Source: .thoth/specs/tools/spec.md | sha256:PENDING

**Archive**: PENDING
