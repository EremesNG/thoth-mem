# Change: mcp-tool-call-ergonomics

**Classification**: substantial
**Scope**: coordinated
**Uncertainty**: medium
**Risk**: medium

## Log

Verbatim request (2026-12-17):

> Necesito que hagas una investigación sobre MCP, ya que creo que nos hemos quedado desactializados, en el sentido que ultimamente he sentido que los modelos fallan al llamar nuestras tools y no saben bien como llamarlas, sus parametros y demás...
> Me han pasado cosas como esta C:\Users\EremesNG\AppData\Local\Temp\orca-paste-1797555145161-52d218ec-9d6b-426b-9550-ada22a7dd4af.png

Follow-up after the research report proposed points 1-4 (strict top-level keys, unified corrective errors, mem_save common-call guidance, annotations) as one substantial change:

> Si adelante con el plan

Exploration (root, 2026-12-17):

- The screenshot shows three failed `mem_save` attempts before success: (1) missing `project_name`; (2) memory fields sent at the top level, answered only with `send exactly one of evidence, observation, observation_review, observation_promotion` (no mention of `memory`); (3) a retry as `observation`, which demanded unrelated fields. Each was reproduced exactly against `dist/index.js` over stdio with a temporary data dir.
- Root cause of (2): `registerTools` (`src/tools/index.ts`) registers `z.object(shape).meta(publishedSchema)`; the non-strict top-level object makes MCP SDK 1.29 pre-validation silently strip unknown top-level keys before the handler runs. Verified side effects: a valid save with a top-level `topic_key` succeeds with `memory.topicKey = null` (silent data loss); `mem_recall` with `limt: 3` succeeds and ignores it. `mem_recall` and `mem_get` handlers do not parse a full strict schema at all and rely on SDK pre-validation.
- Two error formats reach models: SDK pre-validation returns text-only `MCP error -32602: Input validation error: Invalid arguments for tool <name>: [zod JSON]`; handler/superRefine errors return the `thoth-mem.mcp.error` envelope. `tests/tools/published-schema.test.ts` and `tests/integration/pi-native-plugin.test.ts` currently pin this split (`error: 'sdk' | 'handler'`).
- Bridge consequence: `mcp-child-client.ts` passes only `thoth-mem.mcp.error` envelopes through; any other `isError` result is thrown. Pi surfaces it as `thoth-mem Pi bridge failed: MCP error -32602 ...`; the OpenCode native tool catches it and returns `tool_request_failed` / `Memory tool failed; retry the request.` with `retryable: true`, hiding the validation reason entirely.
- `mem_save` publishes five optional branches (4,668-char schema); no description shows the common call `{ evidence: { kind: "explicit_save", content }, memory: { kind, title, content, topic_key? } }`. `memory` is described only as "requires evidence without metadata". Pi has its own trimmed descriptions in `src/integration/pi/tool-surface.ts`; OpenCode reuses `MEMORY_TOOL_CATALOG`.
- No tool publishes `title` or `annotations`.
- External baseline: MCP spec 2026-07-28 requires input validation errors as tool execution errors (`isError: true`) for model self-correction and allows any JSON Schema 2020-12 keyword in `inputSchema`; MCP has no `input_examples` field, so examples must live in descriptions. Anthropic tool guidance: descriptions are the most important factor; use examples for nested/complex inputs. Claude Code truncates upfront descriptions at 4,096 chars (16,384 when deferred). SDK v2 (`@modelcontextprotocol/server` 2.6.0) implements 2026-07-28; SDK 1.32.3 still tops out at 2025-11-25.

Final verification round 2 (Oracle retry, FAIL, 1 blocker) and repair (commit f5c6c24): R-1 and the privacy repair passed. Remaining S-1/R-4 issue: Zod reports nested unknown-key groups first and each group had its own budget, so nested unknown keys inside `memory` could truncate or crowd out the top-level `topic_key` correction. Repair: top-level unknown keys are reported first, and one 240-code-point budget and the 10-key quota span all groups. Regressions with four long and ten short nested keys, plus a Pi bridge case with five long nested keys, fail on f8be9b1 and pass on the repair.

Final verification round 1 (Oracle, FAIL, 3 blockers) and repairs (commit f8be9b1):

- R-1: on the generic connection path, `attribute()` filled the session pair before validation. So `mem_context` with `root_session_key: ""` or a blank `project_key` succeeded, and a blank `mem_save` key reached the service. Repair: `mem_save` (base schema) and `mem_context` validate the caller's own fields before attribution, and `attribute()` again rejects a blank `project_key` with `project_key is required`. A generic-client regression covers all three cases.
- R-4 privacy: unknown keys were clipped before bridge redaction, so a private closing tag could be cut off and the private text leaked. Repair: the server neutralizes controls and runs `sanitizePrivateContent` on every caller-supplied key and tool name before clipping, and any name containing a private delimiter becomes `[REDACTED]`. Regressions cover MCP, Pi and OpenCode with short and over-limit private markers, a credential and control characters.
- S-1/R-4 bounds: the suggestions came after the whole key list, so `memory.topic_key` fell past the 300-code-point bridge cap; the 1,000-unit slice could also split a surrogate pair. Repair: each `(did you mean memory.<key>?)` hint sits beside its key; key names fit a 240-code-point segment that ends with `+N more`; the usual save call is a separate trailing message; error text is clipped on code-point boundaries. Regressions cover the multi-key case and astral-character keys. The new tests fail on b3a7d10 and pass on f8be9b1.

Implementation notes (root, 2026-12-17, branch `fix/mcp-tool-call-ergonomics`):

- Before any code change, the `tools/list` output of the unchanged build was captured into `tests/tools/fixtures/tools-list-baseline.json` for the paired regression check. Server capabilities were `{"tools":{"listChanged":true}}` and every tool had `execution: {"taskSupport":"forbidden"}`.
- S-1 to S-4 all edit the same handlers and registration code in `src/tools/index.ts`, so they are verified and committed together instead of in one commit per unit. S-5 (budgets and docs) is included because the budget pins move with the definitions.
- Within S-3 scope: when misplaced memory fields arrive without `evidence`, the unknown-key message also appends the usual save call. Zod skips the `mem_save` refinement while base issues exist, so the refinement's example would otherwise never appear.
- The `mem_recall` query check moved into the strict schema, so the message is now `query: query must be a non-empty search string`. The whitespace-only `project_key` check stays a preserved handler error.
- Tests touched outside the planned list: `tests/tools/project-admission.test.ts` (a caller-supplied `workspace_project_key` is now rejected by name as an unknown field instead of being silently stripped, still with zero side effects) and `tests/integration.test.ts` (new `evidence` field description).

Plan review round 2 (Oracle retry, REJECT, 2 blockers): the original three findings were resolved, but (a) S-3 changes two published field descriptions that S-4/R-3 declared byte-identical, and (b) the rewritten delta dropped the `mem_recall.scope` keyword exception. Repair: the byte-identity claims now allow only those two description values, which are asserted separately, and the delta keeps "nested `additionalProperties`" plus an explicit `mem_recall.scope` exception.

Plan review round 1 (Oracle, REJECT, 3 blockers) and repairs:

- Blocker 1 (Pi pre-validation, five native tools, schema parity): Pi 1.5.0 validates arguments against the published schema before `execute` (`pi-ai/dist/utils/validation.js`, `Validation failed for tool ...` naming the path and echoing received arguments), and Pi/OpenCode forward five tools (no `mem_session`) with trimmed Pi prose. Repair: S-1/S-2 bridge guarantees now cover forwarded calls only; host pre-validation messages are host-owned and out of scope. Publishing top-level `additionalProperties: false` is dropped, so unknown top-level keys pass host pre-validation and reach the server's corrective message; published `inputSchema` stays byte-identical. Parity is structural (Pi compared without descriptions), as in `tests/integration/pi-tool-exposure.test.ts`.
- Blocker 2 (SDK boundary): a loose `McpServer.registerTool` schema still returns SDK `-32602` text when `arguments` is omitted, and optional/default wrappers erase published properties. Repair: thoth-mem owns `tools/list` and `tools/call` through the low-level `server.server.setRequestHandler` with the SDK `ListToolsRequestSchema`/`CallToolRequestSchema` (public API) instead of `McpServer.registerTool`. Omitted arguments become `{}` and are validated by the handler. Unknown tool names return the envelope. One documented exception: the SDK request parser drops `__proto__` keys before thoth-mem sees them. A paired list/call regression pins the listed definitions.
- Blocker 3 (error classes and bounds): S-2 now distinguishes normalized schema/refinement errors from preserved handler-rule and domain/policy errors that keep their existing codes and messages, including `correlation_id_too_long`. Unknown-key reporting is bounded and fits the bridges' 300-code-point cap.
- Probe (2026-12-17, current `dist`): MCP `tools/list` entries carry `name, description, inputSchema, execution` with `$schema: http://json-schema.org/draft-07/schema#`; omitted arguments yield `MCP error -32602: Input validation error ...`; an unknown tool yields isError text `MCP error -32602: Tool nope not found`.

## Specs

### Intent

Models calling thoth-mem tools through MCP, or through the Pi and OpenCode native tools that forward to it, get one unambiguous contract: unknown fields are never silently dropped, every input validation failure that reaches the server returns the same structured, corrective `thoth-mem.mcp.error` envelope that each bridge passes to the model, `mem_save` advertises its common call shape up front, and every MCP tool declares a title and behavior annotations.

### Non-goals

- Migrating to MCP SDK v2 or protocol 2026-07-28, or changing connection-session behavior.
- Adding, removing, renaming, or splitting tools; the exact six-tool MCP surface and five forwarded native tools stay.
- Changing persistence, retrieval, admission, observation semantics, or any valid-input behavior.
- Changing published `inputSchema` content (apart from the `description` values of `mem_save.properties.evidence` and `mem_save.properties.memory`), server instructions, or the packaged Skill text.
- Host-side pre-validation messages (Pi 1.5.0 `validateToolArguments`, OpenCode host checks) for inputs that violate the published schema, and Codex/Claude Code host-side schema conversion.
- Rewording existing handler-rule or domain/policy errors.

### Acceptance

- S-1: Unknown top-level arguments on all six MCP tools are rejected by the server with zero side effects, including calls forwarded by the five Pi and OpenCode native tools. Unknown-key issues come first in the message: at most 10 keys in received order, each clipped to 64 code points, then `+N more`. For `mem_save` keys that belong to `memory` (`kind`, `title`, `content`, `topic_key`, `outcome`, `supersedes_id`) the message suggests `memory.<key>`. The first unknown key and its suggestion fit within the bridges' 300-code-point message cap.
- S-2: Every schema-validation failure (missing field, omitted `arguments`, wrong type or enum, length/count/range/pattern, unknown top-level or nested key) and every `mem_save` cross-field refinement returns `isError: true` with the `thoth-mem.mcp.error` envelope, code `invalid_request`, `retryable: false`, and `<path>: <message>` text. Unknown tool names return the envelope with code `unknown_tool`. No SDK `-32602` text reaches MCP clients. Forwarded Pi calls reject with the envelope (not `bridge failed`), and OpenCode returns it instead of `tool_request_failed`. Preserved errors keep their current codes and messages: `mem_project` action-field rules, session-pair errors, `project_not_found`/`project_mismatch`, `correlation_id_too_long`, `envelope_no_fit`, `output_too_large`, and service errors. Every previously rejected input is still rejected. The only exception is `__proto__` keys, which the SDK request parser drops.
- S-3: `mem_save` guidance shows the usual call: the MCP and Pi descriptions state `evidence {kind:"explicit_save", content}` plus `memory {kind, title, content, topic_key?}` and that memory fields never go top-level; the `evidence`/`memory` field descriptions name this pairing; the missing-branch and memory-without-evidence errors start with a literal minimal valid call within 300 code points. Replaying the three screenshot attempts over MCP yields envelopes naming `project_name`, the `memory.<key>` suggestions, and the missing observation fields.
- S-4: `tools/list` gives every tool a `title` and `annotations`: `mem_recall`, `mem_context`, `mem_get`, `mem_project` have `readOnlyHint: true`; `mem_save` and `mem_session` have `readOnlyHint: false`, `destructiveHint: false`; `mem_session` has `idempotentHint: true`; all have `openWorldHint: false`. Each listed `inputSchema` (apart from the `description` values of `mem_save.properties.evidence` and `mem_save.properties.memory`, which S-3 changes), `$schema`, `execution` value, and tool order is byte-identical to before the change.
- S-5: Budget guards, durable docs, and canonical specs match the new contract: MCP, Pi, and OpenCode definition budgets and the tool-description ceiling are re-pinned with named growth constants; `docs/agent/surfaces.md` and `docs/agent/testing.md` describe the low-level tool boundary, the unified error form, and the new budgets; `pnpm run build`, `pnpm test`, `pnpm run integration:verify`, and `git diff --check` pass.

## Decisions

- Tool boundary: `registerTools` stops using `McpServer.registerTool` and installs `tools/list` and `tools/call` on `server.server` with the SDK request schemas, registering the `tools` capability before connect. The list handler emits each catalog definition with `$schema` draft-07, the unchanged compact `inputSchema`, the current `execution` value, `title`, and `annotations`. The call handler passes `params.arguments ?? {}` to the existing handlers. This removes SDK pre-validation (stripping, `-32602` text, the omitted-arguments failure) without patching SDK internals. Recommended option; technical and reversible.
- Every handler parses a full strict schema first through `parseToolInput`; `mem_recall` and `mem_get` gain strict schemas. The `mem_recall` schema adds no `correlation_id` length bound, so the scoped `correlation_id_too_long` check keeps priority.
- Published input schemas stay unchanged apart from the `description` values of `mem_save.properties.evidence` and `mem_save.properties.memory`; `mem_recall.scope` keeps its existing closed, bounded projection. No top-level `additionalProperties: false` is published, because Pi's host validator would then reject unknown keys before the server's corrective `memory.<key>` message, and published schemas may stay looser than runtime validation.
- Annotation values follow user-visible memory effects: recall/context/get/project do not change stored memory (incidental session attribution or telemetry rows do not count), so they are read-only hints.
- Description ceiling: the six MCP descriptions grow by about 190 UTF-16 units (draft total 1,764); the ceiling becomes 1,850. Exact budgets are re-pinned at implementation from measured sizes with named growth constants, per `docs/agent/testing.md`.
- Implementation happens on branch `fix/mcp-tool-call-ergonomics` with one local commit per verified unit; no push, PR, release, or version bump without separate approval.
- Root implements directly (cohesive edits in one module and its bridges); no writer delegation planned.

## Risks

- R-1: Removing SDK pre-validation could let malformed input reach service code for a tool whose handler lacks a full strict schema (today `mem_recall`, `mem_get`), causing writes, crashes, or behavior changes instead of rejection. (S-1, S-2)
- R-2: Strict top-level rejection could break first-party callers that send extra keys (native lifecycle hooks, Pi/OpenCode bridges and lifecycle, `attribute()` session injection, the `fingerprints` guard), failing lifecycle or saves on supported hosts. (S-1)
- R-3: Replacing `McpServer.registerTool` with low-level handlers could change `tools/list` output (schemas, `$schema`, `execution`, order, capabilities) or the parity between the MCP catalog and the Pi and OpenCode definitions. (S-2, S-4, S-5)
- R-4: Error-path changes could leak unsanitized or unbounded text, mark validation errors retryable, or push the corrective part past the bridges' 300-code-point cap. (S-1, S-2, S-3)

## Deltas

- `MODIFIED tools` **MCP Surface MUST Be Compact and Workflow-Level** — The server MUST continue to expose exactly `mem_save`, `mem_recall`, `mem_context`, `mem_get`, `mem_project`, and `mem_session`, MUST publish concise server instructions that balance progressive recall with deliberate durable save/handoff behavior, and MUST publish a distinct action-oriented description, a `title`, and behavior `annotations` for each MCP tool; tool and field descriptions MUST state each operational constraint once in compact form without repeating a tool description inside a field description; published input schemas on the MCP, Pi, and OpenCode surfaces MUST be identical compact projections (apart from the `$schema` marker, which Pi and OpenCode omit, and Pi's trimmed prose) that keep property names, types, enums, and required lists but omit length, count, range, pattern, and nested `additionalProperties` keywords (except the closed, bounded `mem_recall.scope` object, which keeps its count bounds and `additionalProperties: false`) and express each object as a single variant; every input accepted by runtime validation MUST be accepted by the published schema, while runtime validation MUST keep enforcing the complete strict contract, including rejecting unknown top-level and nested keys, for every call that reaches the server; and the aggregate serialized size of the model-facing definitions on the MCP, Pi, and OpenCode surfaces MUST be locked by budget tests so it grows only through a deliberate definition change.
  - GIVEN the catalog; WHEN an MCP client lists tools, Pi and OpenCode sessions register their five forwarded tools, and a call that reaches the server carries an unknown top-level key or violates a strict-only constraint; THEN every surface publishes the same compact schemas within its pinned aggregate budget, every MCP tool carries a title and annotations, every strictly valid input matches the published schema, and the server rejects the violating input with zero side effects.
- `ADDED tools` **Tool Input Errors MUST Be Structured and Corrective** — Every input that reaches the server and fails schema validation (including omitted arguments, missing or mistyped fields, strict-only constraint violations, and unknown top-level or nested keys) or a `mem_save` cross-field rule MUST return `isError: true` with the bounded `thoth-mem.mcp.error` envelope (code `invalid_request`, `retryable: false`) whose message lists `<path>: <message>` issues with unknown-key issues first. Unknown keys MUST be reported as at most 10 keys clipped to 64 code points each, plus a `+N more` count. Unknown `mem_save` top-level keys that belong to `memory` MUST be named with a `memory.<key>` suggestion. `mem_save` missing-branch and memory-without-evidence errors MUST start with a literal minimal valid call. Unknown tool names MUST return the envelope with code `unknown_tool`. Existing handler-rule and domain/policy errors MUST keep their codes and messages. The Pi and OpenCode bridges MUST deliver server envelopes for forwarded calls to the model rather than a transport failure or generic retry message. Host pre-validation of published-schema violations remains host-owned.
  - GIVEN `mem_save` calls without `project_name`, with memory fields at the top level, and with `topic_key` at the top level, a `mem_recall` call with `limt`, and a `mem_get` call without arguments; WHEN each reaches the server through MCP or is forwarded by the Pi and OpenCode bridges; THEN each returns the `invalid_request` envelope naming the missing field or unknown key (with `memory.topic_key` suggested for `topic_key`), none persists any row, and none reports `tool_request_failed` or `-32602` text, while a scoped `mem_recall` with an over-long `correlation_id` still returns `correlation_id_too_long`.
- `MODIFIED tools` **Memory Guidance MUST Name Proactive Recall, Save, and Closure Triggers** — Server instructions, the relevant tool descriptions, and the shared Skill MUST direct unprompted recall before exploring non-trivial repository work, immediate saving of verified durable findings, and closure of completed recovered handoffs by saving their outcome under the same `topic_key`; the `mem_save` description MUST state the usual direct-save call shape (`evidence` with `kind` `explicit_save` plus `memory` holding all memory fields); server instructions and the Skill MUST exclude trivial or conversational turns; server instructions MUST remain at most 699 UTF-16 code units, the six tool descriptions MUST total at most 1850 UTF-16 code units, and the canonical Skill MUST remain below 7244 UTF-16 code units, with distributed Skill copies synchronized.
  - GIVEN the MCP server and packaged shared Skill; WHEN an agent loads their memory guidance; THEN it receives the task-start recall, verified-save, usual `mem_save` call shape, and same-key closure triggers within the stated text ceilings, with equivalent Skill guidance across supported distributions.

## Plan

Approach: write tests first in `tests/tools/published-schema.test.ts`, `tests/tools/mcp.test.ts`, `tests/tools/tool-budget.test.ts`, `tests/integration/pi-native-plugin.test.ts`, `tests/integration/pi-tool-budget.test.ts`, and `tests/integration/opencode-native-plugin.test.ts`.

In `src/tools/index.ts`:
- Replace `McpServer.registerTool` with low-level `tools/list` and `tools/call` handlers on `server.server`.
- Keep the definitions in catalog order, with `$schema` draft-07, the current `execution` value, `title`, and `annotations`.
- Call handlers with `arguments ?? {}`.
- Give every handler a full strict schema first (new `memRecallInputSchema` and `memGetInputSchema`; the others are already strict).
- Extend `parseToolInput` to put bounded unknown-key issues first, with `memory.<key>` suggestions.
- Make the two `mem_save` refinement messages start with the literal minimal call.
- Update `TOOL_DESCRIPTIONS.mem_save` and the `evidence`/`memory` field descriptions.

In Pi, update `DESCRIPTIONS.mem_save` and `PROPERTY_DESCRIPTIONS`. Bridges need no new routing once errors are envelopes; `mcpToolErrorEnvelope` sanitization and the 300-code-point bound still apply. Rebuild `dist` only through `pnpm run build`; `dist` is not committed.

Focused checks:
- `pnpm exec vitest run tests/tools --config vitest.unit.config.ts`.
- After `pnpm run build`: `pnpm exec vitest run tests/integration/pi-native-plugin.test.ts tests/integration/pi-tool-budget.test.ts tests/integration/pi-tool-exposure.test.ts tests/integration/pi-tool-error.test.ts tests/integration/opencode-native-plugin.test.ts tests/integration/mcp-child-client.test.ts tests/integration/lifecycle.test.ts --config vitest.integration.config.ts`.
- Replay over stdio against `dist/index.js` with a temporary data dir: the three screenshot attempts, a top-level `topic_key`, `limt`, an omitted-arguments call, and an unknown tool.

Broad checks: `pnpm run build`, `pnpm test`, `pnpm run integration:verify`, `git diff --check`.

- [x] S-2: Low-level tool boundary with full strict handler validation and one structured error form
  - Owner: root
  - Commit: b3a7d10, f8be9b1, f5c6c24
  - Writes: src/tools/index.ts, tests/tools/published-schema.test.ts, tests/tools/mcp.test.ts, tests/integration/pi-native-plugin.test.ts, tests/integration/opencode-native-plugin.test.ts
  - Check:
    - Every former `sdk` and `handler` invalid input in `published-schema.test.ts` returns the `invalid_request` envelope over MCP with zero side effects; omitted arguments and mistyped `mem_get`/`mem_recall` fields reject the same way (R-1); an unknown tool returns `unknown_tool`.
    - Preserved errors pass unchanged in the existing `tests/tools/mcp.test.ts` and `tests/tools/scoped-recall.test.ts` assertions.
    - Pi `execute` and the OpenCode native tool deliver the envelope for forwarded invalid calls, never `tool_request_failed` or `-32602` text, with messages sanitized, non-retryable, and at most 300 code points (R-4).
    - Paired list/call regression: `tools/list` `inputSchema` (apart from the `description` values of `mem_save.properties.evidence` and `mem_save.properties.memory`, asserted separately in S-3), `$schema`, `execution`, and order are byte-identical to a pre-change snapshot; `mem_recall.scope` keeps its count bounds and `additionalProperties: false`; the capabilities still include `tools` (R-3).
- [x] S-1: Unknown top-level keys rejected and named, bounded, with memory.<key> suggestions
  - Owner: root
  - Commit: b3a7d10, f8be9b1, f5c6c24
  - Writes: src/tools/index.ts, tests/tools/published-schema.test.ts, tests/tools/mcp.test.ts, tests/integration/pi-native-plugin.test.ts
  - Check:
    - Unknown top-level keys reject with zero side effects on all six tools, including the `memory.topic_key` suggestion on `mem_save`, `limt` on `mem_recall`, and an 11-key case reporting 10 clipped keys plus `+1 more`.
    - Forwarded Pi calls with an unknown key pass the published schema (`z.fromJSONSchema(tool.parameters)`) and receive the server envelope with the suggestion inside the 300-code-point cap (R-4).
    - Lifecycle, native-hook, Pi lifecycle, and OpenCode lifecycle suites still pass (R-2).
    - Structural schema parity (Pi without descriptions) still holds (R-3).
- [x] S-3: mem_save common-call guidance in descriptions and corrective errors
  - Owner: root
  - Commit: b3a7d10, f8be9b1, f5c6c24
  - Writes: src/tools/index.ts, src/integration/pi/tool-surface.ts, tests/tools/mcp.test.ts, tests/tools/published-schema.test.ts
  - Check:
    - Description assertions contain the usual-call sentence on MCP and Pi, and the new `mem_save.properties.evidence`/`memory` descriptions are asserted exactly on MCP and in the Pi property descriptions.
    - The missing-branch and memory-without-evidence errors start with the literal minimal call within 300 code points (R-4).
    - The stdio replay of the three screenshot attempts returns envelopes naming `project_name`, the `memory.<key>` suggestions, and the missing observation fields.
- [x] S-4: Tool titles and behavior annotations
  - Owner: root
  - Commit: b3a7d10, f8be9b1, f5c6c24
  - Writes: src/tools/index.ts, tests/tools/mcp.test.ts
  - Check: the `tools/list` test asserts the exact `title` and `annotations` object for each of the six tools, with `inputSchema` (apart from the `description` values of `mem_save.properties.evidence` and `mem_save.properties.memory`) and `execution` unchanged (R-3).
- [x] S-5: Budgets, docs, and full verification
  - Owner: root
  - Commit: b3a7d10, f8be9b1, f5c6c24
  - Writes: tests/tools/tool-budget.test.ts, tests/integration/pi-tool-budget.test.ts, tests/tools/mcp.test.ts (description ceiling 1,850), docs/agent/surfaces.md, docs/agent/testing.md
  - Check:
    - Budget tests pass with named growth constants equal to the measured sizes.
    - The docs describe the low-level boundary, the unified error form, the preserved error classes, and the new budgets.
    - `pnpm run build`, `pnpm test`, `pnpm run integration:verify`, and `git diff --check` pass.

## Authorization

Accepted values: Plan review: `OKAY` or `NOT_REQUESTED`; Implementation:
`AUTHORIZED`. In explicit skills-only work with direct authorization, use
`NOT_REQUESTED` for the formal gate; plan advice is not Oracle OKAY and cannot
satisfy conditional Oracle consent. Put notes on separate lines below the fields.

**Plan review**: OKAY
**Implementation**: AUTHORIZED

User chose "Review plan, then implement if OKAY"; Oracle plan review returned a validated OKAY on round 3 (task subtask_thoth-oracle_1797556106052_cc03fabb).

## Verification

In the full plugin, after PASS root pastes exactly one unchanged final-verification
envelope bound to this record's path and the SHA-256 of the exact UTF-8 bytes
before the case-sensitive `## Authorization` heading. In explicit skills-only work,
record only the matching standalone review receipt after a current PASS.

**Oracle envelope**:

```thoth-result
{
  "schemaVersion": 1,
  "role": "oracle",
  "status": "complete",
  "conclusion": "PASS. The remaining S-1/R-4 blocker is resolved. Mixed nested and top-level unknown keys preserve the first top-level correction across MCP, Pi and OpenCode. No blocking repair-diff regressions were found.",
  "evidence": [
    {
      "id": "E1",
      "kind": "frozen-inputs",
      "locator": "f8be9b1..f5c6c24; .thoth/changes/mcp-tool-call-ergonomics.md",
      "claim": "HEAD matches f5c6c24. The supplied digest helper and independent exact-byte hashing agree. The canonical tools baseline is unchanged, and git diff --check passed.",
      "basis": "observed",
      "uncertainty": ""
    },
    {
      "id": "E2",
      "kind": "source-inspection",
      "locator": "src/tools/index.ts:283-306",
      "claim": "The repair orders top-level groups before nested groups, retains key order within groups, and shares the key quota and character accounting across groups.",
      "basis": "observed",
      "uncertainty": ""
    },
    {
      "id": "E3",
      "kind": "boundary-replay",
      "locator": "src/tools/index.ts; src/integration/pi/index.ts; src/integration/opencode/tools.ts; src/integration/mcp-child-client.ts",
      "claim": "All 42 independent in-memory MCP and native bridge replay cases passed across the six misplaced memory fields. Four long, five long and ten short nested keys retained the leading memory.topic_key correction with +2, +3 and +1 more respectively. Both bridges returned identical non-retryable invalid_request envelopes within 300 code points. Astral and private-key controls passed; no service calls occurred.",
      "basis": "observed",
      "uncertainty": "Native execute paths used injected in-memory SDK connections, not external host processes."
    },
    {
      "id": "E4",
      "kind": "focused-tests",
      "locator": "tests/tools/published-schema.test.ts; tests/integration/pi-native-plugin.test.ts; tests/integration/opencode-native-plugin.test.ts",
      "claim": "Independent terminating Vitest runs passed all 28 published-schema tests and 12 selected native integration tests, including the new mixed-path regressions.",
      "basis": "observed",
      "uncertainty": "Full suite and build were not rerun; this retry was limited to the prior finding and repair-diff regressions."
    }
  ],
  "verification": [
    {
      "check": "S-1/R-4 mixed-path corrective-message ordering and bounds",
      "method": "Inspect the repair and replay the previous counterexamples through MCP, Pi and OpenCode with additional memory-field, Unicode and privacy controls.",
      "outcome": "pass",
      "evidenceIds": ["E2", "E3", "E4"],
      "reason": "Nested unknown-key groups no longer consume the quota before the first top-level correction. The correction remains complete inside both bridges' message cap."
    },
    {
      "check": "Repair-diff regressions and record binding",
      "method": "Inspect the three-file diff, rerun focused suites, verify frozen commit, source baseline and exact record-prefix digest.",
      "outcome": "pass",
      "evidenceIds": ["E1", "E2", "E3", "E4"],
      "reason": "No blocking regression was identified. The previously resolved identity and privacy findings remain closed."
    }
  ],
  "risks": [],
  "openQuestions": [],
  "nextAction": "root: validate result and archive",
  "review": {
    "kind": "final-verification",
    "verdict": "PASS",
    "reviewedRecord": ".thoth/changes/mcp-tool-call-ergonomics.md",
    "reviewedRecordSha256": "d04a832da9e6af3c6b1581b2910a2109c415f6988c26d3a76d865f515f9be8cc"
  }
}
```

- S-1: PASS | `pnpm exec vitest run tests/tools --config vitest.unit.config.ts` (128 passed after the repair); Pi/OpenCode forwarded cases in `pi-native-plugin.test.ts` and `opencode-native-plugin.test.ts` | an unknown top-level key is rejected on all six tools with zero projects created; `topic_key` gets the `memory.topic_key?` hint; `limt` is rejected; the 11-key case lists 10 keys (one clipped to 64 code points) plus `+1 more`; the stdio replay against `dist` returns the same envelopes; after the repair, the hint sits beside its key within 300 code points even with five extra 64-code-point keys, astral keys stay well-formed and keep `+N more`, and private markers, credentials and controls are redacted on MCP, Pi and OpenCode
- S-2: PASS | `published-schema.test.ts`, `mcp.test.ts`, `scoped-recall.test.ts`, `project-admission.test.ts`, Pi/OpenCode integration suites | every former SDK-level and handler-level invalid input returns the `invalid_request` envelope with no `-32602` text; omitted arguments become `id: ...` and an unknown tool returns `unknown_tool`; preserved errors (`correlation_id_too_long`, `mem_project` rules, session-pair, admission) are unchanged; on a generic client, blank `mem_context` and `mem_save` identities are still rejected before connection attribution; Pi throws the envelope (at most 300 code points, not `bridge failed`) and OpenCode returns it (not `tool_request_failed`)
- S-3: PASS | `published-schema.test.ts` screenshot replay, `mcp.test.ts`, `pi-native-plugin.test.ts`, stdio replay against `dist/index.js` | the MCP and Pi descriptions contain the usual call; the exact new `evidence`/`memory` field descriptions are asserted; the missing-branch and memory-without-evidence errors begin with the literal call (at most 300 code points); the replay names `project_name`, the memory.kind/title/content hints with the usual save, and `observation.proposed_memory/support_ids/generator`
- S-4: PASS | `published-schema.test.ts` baseline test | capabilities `{ listChanged: true }`; tool order, every `inputSchema` (except the two allowed `mem_save` descriptions), `$schema` and `execution` are byte-identical to `tests/tools/fixtures/tools-list-baseline.json`; exact `title`/`annotations` are asserted for all six tools; `mem_recall.scope` keeps its bounds and `additionalProperties: false`
- S-5: PASS | `tool-budget.test.ts` (12,219 = 11,920 + 299), `pi-tool-budget.test.ts` (Pi 7,012 = 6,771 + 241; OpenCode 9,570 = 9,271 + 299), description total 1,764 (ceiling 1,850); `pnpm run build` OK; `pnpm test` 1437 passed / 2 skipped (90 files) at f5c6c24 (also 1436 at f8be9b1, 1433 at b3a7d10); `pnpm run integration:verify` OK; `git diff --check` clean | docs/agent/surfaces.md and docs/agent/testing.md updated
- Source: .thoth/specs/tools/spec.md | sha256:12d0ce13341eb0b9b25cdaf5118b5984b7bb9d53b33094e49dcc659a78d1fa3d

**Archive**: READY
