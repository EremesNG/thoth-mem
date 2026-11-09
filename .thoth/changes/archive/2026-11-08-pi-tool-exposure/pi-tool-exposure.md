# Change: pi-tool-exposure

**Classification**: substantial
**Scope**: coordinated
**Uncertainty**: medium
**Risk**: medium

## Exploration

- Pi registration lives only in `src/integration/pi/index.ts` (`createPiExtension`, `:95`; registration loop `:120–149`). It registers five tools from the shared `MEMORY_TOOL_CATALOG` (`src/tools/index.ts:435–439`), excluding `mem_session`, forwarding the shared `description`/`inputSchema` unchanged (`:125–126`); only `mem_recall`/`mem_save` get `promptSnippet`/`promptGuidelines` (`:127–134`). Execution delegates to the owned MCP child via `client.callTool` (`:137`). MCP registration consumes the same catalog (`src/tools/index.ts:382–386`), so Pi-only options can diverge locally without touching MCP.
- Measured current Pi model-facing size (description + schema JSON + snippet + guidelines, chars → chars/4): mem_save 5,609 → 1,402; mem_project 1,565 → 391; mem_recall 1,014 → 254; mem_context 627 → 157; mem_get 308 → 77; total 9,123 → 2,281 (budget test serialization: 9,478 chars). Matches the user's Pi 1.5.0 context view (~2.2k).
- Installed Pi 1.5.0 docs (`docs/extensions.md:2738–2768`) and types (`dist/core/extensions/types.d.ts:414–517, 1252–1307`) support `exposure` (`direct|model-only|codemode|deferred|hidden`), `namespace {name, aliases?, description?, instructions?}`, `defaultActive`, `getActiveTools()`/`getAllTools()`. Same-name re-registration replaces the entry and refreshes tools (`loader.js:235–244`), so exposure can change at runtime. Registration is allowed during load, `session_start` and later handlers. `before_agent_start` supports structured additional guidelines. Non-declared tools contribute no prompt guidelines.
- The repo pins `@earendil-works/pi-coding-agent` 1.0.1 (lockfile, `scripts/verify-integration-package.mjs:25`); its types already include `ToolExposure`, `exposure`, `namespace`, `defaultActive` and active-tool APIs.
- Packaging: `package.json#pi` (`./dist/pi.js`, Skill `./integrations/pi/skills/thoth-mem`); build `scripts/build.mjs:23`. Focused tests: `tests/integration/pi-native-plugin.test.ts`, `pi-tool-budget.test.ts`, `pi-tool-error.test.ts`, `pi-lifecycle.test.ts`, `pi-mcp-client.test.ts`, `tests/setup/pi.test.ts`; Pi lane in `docs/agent/testing.md:43–61`.
- Risks found: the Pi Skill says the five tools are exposed natively and called directly; recovery notices (`src/memory-core/continuation.ts:8–9`, shared core, unchanged) name `mem_recall`; moving recall/save off declarations removes their tool-level guidelines; deferred tools are invisible without `tool_search` or codemode; existing mocks expose only `registerTool`/`on`.
- Governing specs: `.thoth/specs/harness-integration/spec.md` (Pi exposes the five tools "with the shared compact definitions"; no database-derived recovery or identity in Pi system prompts). Constitution P1 (MCP exactly six tools), P3 (harness capability detection at adapter boundary, explicit degradation), P5 (stable testable public boundaries).

## Intent

Cut thoth-mem's per-turn Pi tool-declaration cost by using Pi 1.5 tool exposure and Pi-only trimmed definitions, while keeping `mem_recall`/`mem_save` reliably reachable, the rare tools discoverable through a `thoth_mem` namespace, the recall/save behavioral rules always visible, and every memory and identity semantic unchanged.

## Non-goals

- No change to the MCP server, the shared tool catalog (`src/tools/`), core, CLI, or the OpenCode, Codex and Claude Code integrations.
- No package version bump, no Pi SDK dev-dependency bump, no change to the user's global Pi config, no push or merge.
- No change to recovery-message content or lifecycle hooks behavior.

## Acceptance

- AC-1: Pi registers `mem_save`, `mem_recall`, `mem_context`, `mem_get`, `mem_project` with Pi-only trimmed descriptions and schema property descriptions whose schema structure (types, required, enums, constraints, branch shape) is identical to the shared catalog; `mem_save` still states identity rules (verified project_key copied verbatim, never derived; root_session_key and harness together or neither), the handoff stable `topic_key` rule, and exactly-one-branch exclusivity; the shared catalog and MCP surface are byte-identical to before.
- AC-2: Default (`auto`) exposure: `mem_recall` and `mem_save` use `codemode` exposure when the `codemode` tool is active and `direct` otherwise; `mem_context`, `mem_get`, `mem_project` use `deferred` exposure when `codemode` or `tool_search` is active and `direct` otherwise; all five carry namespace `thoth_mem` whose description and instructions carry the rare tools' usage; exposure is re-evaluated at `session_start` and `before_agent_start`, only changed tools are re-registered, and the host active tool set is reconciled through `setActiveTools` so that thoth-mem tools with non-direct exposure are removed from it and direct ones are present in it, preserving every unrelated active tool; capability lookup before runtime binding (extension load, or hosts/mocks without `getActiveTools`/`setActiveTools`) is guarded and treated as "not active" (direct).
- AC-3: Exposure is configurable through `THOTH_MEM_PI_EXPOSURE` = `auto` (default) | `direct` (all five direct, trimmed); an unrecognized value falls back to `auto` with at most one bounded warning per session.
- AC-4: A compact static always-visible guideline (recall with task key terms before exploring non-trivial work; save verified decisions/root causes/conventions unprompted; how to reach the tools in codemode/namespace) is supplied every turn regardless of exposure, contains no database-derived content, and replaces the per-tool recall/save prompt guidelines.
- AC-5: The Pi-only Skill reference `integrations/pi/skills/thoth-mem/references/pi.md` describes how the tools are reached under each exposure; the canonical `SKILL.md` copies stay byte-identical to `plugin/skills/thoth-mem/SKILL.md`.
- AC-6: Tests cover each tool's exposure and the resulting active tool set (actual declarations, not registration metadata alone) in auto with codemode active, with only tool_search active, with neither (fallback to direct), the re-evaluation switch in both directions with unrelated active tools preserved, the unbound-runtime guard, the env override and invalid value, schema structural equivalence, mem_save semantic markers and the always-on guideline; the budget test reflects the new sizes; build, Pi lane, full test suite and `integration:verify` pass; a before/after per-tool token table (chars/4) is reported, including the codemode declaration estimate.

## Clarifications

- Exposure choice for recall/save follows the user's recommended option (codemode when active, direct fallback); rare tools follow the user's stated preference (deferred). Fallback to direct for rare tools when neither `codemode` nor `tool_search` is active is a safe bounded assumption that preserves reachability.
- No other material human-owned decision remains.

## Decisions

- D1: Pi-only definitions live in a new Pi module derived from the shared catalog: structure cloned, description strings replaced by Pi-specific trimmed text; MCP keeps the shared definitions.
- D2: Capability detection uses `getActiveTools()` membership of `codemode` / `tool_search` at the adapter boundary (P3); missing APIs (older hosts, test mocks) or a throwing call before runtime binding (Pi 1.5 `loader.js:109–133`) mean "not active" → direct. Tools are registered direct at load; the first reconciliation happens at `session_start`.
- D2a: Re-registration alone does not drop an already-active declaration (Pi 1.5 `agent-session.js:1191–1197, 2887–2970`), so after re-registering, the extension reconciles the active set: `setActiveTools(active minus owned non-direct names plus owned direct names)`, called only when the set actually changes, never touching unrelated tool names.
- D3: Configuration is the single env var `THOTH_MEM_PI_EXPOSURE` (`auto|direct`); no settings file.
- D4: Behavioral guidance moves to one static `before_agent_start` additional guideline (stable text to preserve prompt caching), never a full `systemPrompt` replacement and never database-derived; the Skill and `thoth_mem` namespace instructions carry detailed usage.
- D5: The codemode inline budget is shared; if listing overflows, `searchTools`/`describeTool` and namespace instructions still make the tools reachable. The worker documents the observed overflow behavior from the Pi docs.

## Durable deltas

- `MODIFIED harness-integration` **Every Native Plugin MUST Bundle Hooks, MCP, and Skills** — Every supported host bundle MUST package its supported lifecycle hooks, one registration path for the shared memory tool surface, and the same canonical memory Skill without stale copied contracts; MCP-configured hosts expose the exact six-tool surface, while Pi and OpenCode MUST register `mem_save`, `mem_recall`, `mem_context`, `mem_get`, and `mem_project` through their native tool APIs (the Pi extension API and the OpenCode `ctx.tool.transform` registration) and MUST NOT expose `mem_session` to the model because their lifecycle hooks perform every root lifecycle operation through the integration's own MCP client; OpenCode MUST use the shared compact definitions, while Pi MUST use Pi-only trimmed descriptions with schema structure identical to the shared definitions, MUST group the five tools in the `thoth_mem` namespace, and by default MUST expose `mem_recall` and `mem_save` as `codemode` tools when the host `codemode` tool is active and as `direct` tools otherwise, and `mem_context`, `mem_get`, and `mem_project` as `deferred` tools when `codemode` or `tool_search` is active and as `direct` tools otherwise, unless `THOTH_MEM_PI_EXPOSURE=direct` forces direct exposure; Pi MUST supply one static, non-database-derived guideline every turn telling the model to recall before exploring and save verified knowledge unprompted; Pi and OpenCode MUST delegate execution to one owned, lazy, reconnectable MCP stdio child running the existing MCP server rather than registering a host MCP server, requiring a community adapter, or importing the SQLite runtime into the host process; OpenCode MUST register the canonical Skill from its installed package path through `ctx.skill.transform` and MUST NOT copy it into host configuration.
  - GIVEN the native Pi package is loaded in a host whose active tools include `codemode` but not `tool_search`, and separately in a host with neither; WHEN Pi starts a session and runs a turn; THEN in the first host `mem_recall` and `mem_save` are codemode tools and `mem_context`, `mem_get`, `mem_project` are deferred tools, all in namespace `thoth_mem`, in the second host all five are direct tools, both hosts receive the static recall/save guideline, `mem_session` is never registered, and every call still executes through the owned MCP child with unchanged validation and identity semantics.

## Plan

1. New `src/integration/pi/tool-surface.ts`: Pi trimmed descriptions per tool, a schema transformer that clones the shared `inputSchema` and swaps property description strings for Pi-specific ones (or drops redundant ones), the `thoth_mem` namespace object, the exposure policy (`resolvePiExposure(mode, activeToolNames)` → per-tool exposure), env parsing, and the static guideline text.
2. `src/integration/pi/index.ts`: extend the local `PiExtensionApi` type with optional `getActiveTools`, `exposure`, `namespace`, `defaultActive`; register the five tools with Pi-only definitions and namespace; evaluate exposure at load (from env + active tools when available), at `session_start` and at `before_agent_start`, re-registering only tools whose exposure changed and reconciling the active tool set per D2a with a guarded capability lookup; supply the static guideline via `before_agent_start` structured additional guidelines (verify the exact field in Pi 1.0.1 types and 1.5 docs); drop per-tool recall/save `promptGuidelines`/`promptSnippet` duplicates.
3. Skill: update the Pi-only reference `integrations/pi/skills/thoth-mem/references/pi.md` (not synchronized from the canonical Skill, per `scripts/sync-plugin-distribution.mjs:35–52`); leave every `SKILL.md` copy unchanged.
4. Tests (test-first): extend `pi-native-plugin.test.ts` (or a new `pi-tool-exposure.test.ts`) for exposure matrix, re-evaluation, env override, namespace, guideline, structural equivalence, mem_save markers; update `pi-tool-budget.test.ts` to the new sizes; keep MCP catalog tests untouched and passing.
5. Measurement: per-tool before/after chars and chars/4 for the direct fallback and estimated codemode TS declaration size (use Pi 1.5's renderer if importable, otherwise a documented approximation).

Focused verification: `pnpm run build`, Pi lane per `docs/agent/testing.md`, `pnpm test`, `pnpm run integration:verify`; `git diff --stat` confirms `src/tools/`, other integrations and package versions untouched.

## Tasks

- [x] AC-1: Pi-only trimmed definitions and namespace with structural-equivalence and mem_save semantic tests
  - Outcome: Pi registers five tools with trimmed text, identical schema structure, `thoth_mem` namespace
  - Known entrypoints and skill paths: `src/integration/pi/index.ts`, `src/tools/index.ts` (read-only), `tests/integration/pi-native-plugin.test.ts`, `tests/integration/pi-tool-budget.test.ts`; skills `tdd`, `simplify`
  - Inputs: Exploration and Decisions D1 of this record
  - Dependencies: none
  - Output: `src/integration/pi/tool-surface.ts` plus updated registration and tests
  - Owner: thoth-worker
  - Writes: `src/integration/pi/**`, `tests/integration/pi-*.test.ts`, new `tests/integration/pi-tool-exposure.test.ts`
  - Interface boundaries: shared `MEMORY_TOOL_CATALOG` and MCP registration must stay unchanged
  - Focused check and PASS evidence: Pi lane tests green; structural-equivalence test green
  - Return milestone: with AC-2..AC-4 in one report
  - Stop / reassessment: any need to edit `src/tools/` or core
- [x] AC-2: Exposure policy with codemode/tool_search detection, fallback and re-evaluation
  - Outcome: auto policy implemented and re-evaluated at session_start/before_agent_start
  - Known entrypoints and skill paths: `src/integration/pi/index.ts`, installed Pi docs `docs/extensions.md` (Tool Exposure) and `dist/core/extensions/types.d.ts`
  - Inputs: Decisions D2, D5
  - Dependencies: AC-1 unit (same writer)
  - Output: policy code and exposure-matrix tests
  - Owner: thoth-worker
  - Writes: same as AC-1
  - Interface boundaries: Pi ExtensionAPI 1.0.1 types and 1.5 runtime
  - Focused check and PASS evidence: exposure-matrix tests green for codemode/tool_search/neither/switch in both directions, asserting the active tool set after reconciliation and unrelated tools preserved, plus the unbound-runtime guard
  - Return milestone: same report
  - Stop / reassessment: Pi API cannot detect active tools or re-register exposure
- [x] AC-3: `THOTH_MEM_PI_EXPOSURE` override
  - Outcome: auto default, direct override, invalid → auto with one warning
  - Known entrypoints and skill paths: `src/integration/pi/tool-surface.ts`
  - Inputs: Decision D3
  - Dependencies: AC-2 unit (same writer)
  - Output: env parsing and tests
  - Owner: thoth-worker
  - Writes: same as AC-1
  - Interface boundaries: none
  - Focused check and PASS evidence: env tests green
  - Return milestone: same report
  - Stop / reassessment: none expected
- [x] AC-4: Static always-on recall/save guideline
  - Outcome: one stable guideline each turn via before_agent_start, no DB-derived content
  - Known entrypoints and skill paths: `src/integration/pi/index.ts`, Pi docs `before_agent_start`
  - Inputs: Decision D4
  - Dependencies: AC-1 unit (same writer)
  - Output: guideline wiring and tests
  - Owner: thoth-worker
  - Writes: same as AC-1
  - Interface boundaries: existing recovery hidden-message flow must remain unchanged
  - Focused check and PASS evidence: guideline test green; lifecycle/recovery tests unchanged and green
  - Return milestone: same report
  - Stop / reassessment: no structured guideline API in 1.0.1 types and 1.5 docs
- [x] AC-5: Pi Skill reference reachability text
  - Outcome: Pi reference explains codemode/deferred/direct reachability; canonical SKILL.md copies unchanged
  - Known entrypoints and skill paths: `integrations/pi/skills/thoth-mem/references/pi.md`, `scripts/sync-plugin-distribution.mjs`, `tests/packaging/first-product.test.ts:189`
  - Inputs: AC-2 policy
  - Dependencies: AC-2 unit (same writer)
  - Output: updated Pi reference
  - Owner: thoth-worker
  - Writes: `integrations/pi/skills/thoth-mem/references/pi.md`
  - Interface boundaries: canonical Skill equality checks (`scripts/verify-integration-package.mjs:32–37`, `tests/packaging/first-product.test.ts:206–215`)
  - Focused check and PASS evidence: packaging tests and `pnpm run integration:verify` green; `git diff` shows no `SKILL.md` change
  - Return milestone: same report
  - Stop / reassessment: canonical Skill shared with other hosts would need edits
- [x] AC-6: Full verification and before/after token report
  - Outcome: checks green and per-tool token table
  - Known entrypoints and skill paths: `docs/agent/testing.md`, `package.json` scripts
  - Inputs: AC-1..AC-5 outputs
  - Dependencies: AC-1..AC-5 units
  - Output: check results and measurement table in the worker report
  - Owner: thoth-worker
  - Writes: none beyond the units above
  - Interface boundaries: none
  - Focused check and PASS evidence: `pnpm run build`, Pi lane, `pnpm test`, `pnpm run integration:verify` exit 0
  - Return milestone: final worker report
  - Stop / reassessment: unrelated pre-existing failures are reported, not fixed

## Authorization

Accepted values: Plan review: `OKAY | SKIPPED`; Plan review selection:
`EXPLICIT_REVIEW | EXPLICIT_SKIP | DEFAULT_REVIEW_AFTER_3`; Implementation:
`AUTHORIZED`. Put notes on separate lines below the fields, never on field lines.

**Plan review**: OKAY
**Plan review selection**: EXPLICIT_REVIEW
Round 1 REJECT (active-set reconciliation, Skill packaging) repaired; round 2 fresh Oracle OKAY, recordSha256 bab937b65065989dd4a11cca42c58a06bca233baddd9349f9021d836d2ebb033.
**Implementation**: AUTHORIZED
User selected Implement after plan-review OKAY.

## Verification

Accepted values: Reviewer: `oracle`; Independent from implementer: `Yes`;
Verdict: `PASS`; Reviewed record SHA-256: 64 lowercase hex characters hashing
exact UTF-8 bytes before the case-sensitive `## Authorization` heading. Use
exactly one SHA field line; put notes on separate lines below the fields.

**Reviewer**: oracle
**Independent from implementer**: Yes
**Verdict**: PASS
**Reviewed record SHA-256**: 6c842a01552a40d671a0301fe7514bf970ab213431b8835e43ff47909b0b7003
Fresh Oracle final verification (task subtask_thoth-oracle_1794200256141_815aadd6); delivered verdict valid, recordDigest match. Nonblocking caveat: one loaded full-suite run had two packed-smoke timeouts that passed in isolation.

**Oracle envelope**:

```thoth-result
{
  "schemaVersion": 1,
  "role": "oracle",
  "status": "complete",
  "conclusion": "PASS. The implementation satisfies the behavioral contracts, decisions and durable delta. Full-suite load failures remain a nonblocking test-stability caveat.",
  "evidence": [
    {
      "id": "E1",
      "kind": "record",
      "locator": ".thoth/changes/pi-tool-exposure/pi-tool-exposure.md",
      "claim": "Independently verified prefix SHA-256 matches 6c842a01552a40d671a0301fe7514bf970ab213431b8835e43ff47909b0b7003. SDD verify gate passes; canonical spec digest matches.",
      "basis": "observed",
      "uncertainty": ""
    },
    {
      "id": "E2",
      "kind": "diff",
      "locator": "git status, git diff and untracked implementation/test files",
      "claim": "Reviewed every changed file. Shared tools, memory-core, package.json, lockfile and all SKILL.md copies are unchanged. All five distributed Skill copies have identical hashes. Final status shows no added verification artifacts or fixture-report changes.",
      "basis": "observed",
      "uncertainty": ""
    },
    {
      "id": "E3",
      "kind": "implementation",
      "locator": "src/integration/pi/{index,tool-surface}.ts; tests/integration/pi-tool-exposure.test.ts",
      "claim": "Pi clones schema structure while trimming descriptions; preserves required identity, session-pair, stable handoff topic and exclusive-branch rules. Exposure matrix, guarded capability lookup, changed-only registration, unrelated-tool preservation, override and bounded warning match D1–D3/D2a. Static per-turn guidance uses promptGuidelines without replacing systemPrompt; recovery and MCP execution paths remain unchanged.",
      "basis": "observed",
      "uncertainty": ""
    },
    {
      "id": "E4",
      "kind": "host-contract",
      "locator": "Installed Pi SDK 1.0.1: agent-session.js, extensions/{loader,runner}.js, docs/codemode.md",
      "claim": "Host runtime supports replacement registration, active-set reconciliation and mutable structured guidelines. Codemode overflow omits declarations without removing callability; discovery and namespace guidance document D5 correctly.",
      "basis": "observed",
      "uncertainty": "Runtime source inspected at the pinned SDK baseline, not a live Pi 1.5 model session."
    },
    {
      "id": "E5",
      "kind": "execution",
      "locator": "Independent focused verification",
      "claim": "Eight Pi/recovery/exposure/budget test files pass: 114 tests. integration:verify, tsc --noEmit and git diff --check pass.",
      "basis": "observed",
      "uncertainty": ""
    },
    {
      "id": "E6",
      "kind": "measurement",
      "locator": "Independent in-memory measurements using current schemas and Pi codemode renderer",
      "claim": "Before→direct chars/4 per tool: save 1402.25→1060; recall 253.5→120.25; context 156.75→113.25; get 77→40.5; project 391.25→210.25. Total 2280.75→1544.25, plus 104 guideline tokens. Serialized direct budget is 6434 characters. SDK codemode listing contribution is 809.5 estimated tokens, consistent with the reported approximately 820.",
      "basis": "observed",
      "uncertainty": "Character-based estimates, not tokenizer measurements; codemode listing shares the host budget."
    },
    {
      "id": "E7",
      "kind": "reported-execution",
      "locator": "Root evidence supplied in delegated task",
      "claim": "Build passed. Full suite reported 1079 passes and two timeout/killed smoke failures; isolated reruns passed public-marketplace-smoke 2/2 and first-product 18/18.",
      "basis": "inferred",
      "uncertainty": "Root-supplied execution evidence; broad and packed suites were not independently repeated."
    }
  ],
  "verification": [
    {
      "check": "Record binding and reviewed baseline",
      "method": "Independent byte-prefix hashing and bundled verify validator",
      "outcome": "pass",
      "evidenceIds": ["E1"],
      "reason": "Record and canonical source digests match."
    },
    {
      "check": "AC-1 / D1: schema and identity preservation",
      "method": "Actual diff review and structural-equivalence/semantic tests",
      "outcome": "pass",
      "evidenceIds": ["E2", "E3", "E5"],
      "reason": "Only Pi descriptions change; validation structure, shared contracts and identity safety are preserved."
    },
    {
      "check": "AC-2–AC-3 / D2, D2a, D3: exposure and configuration",
      "method": "Exposure matrix, active-set transitions, capability guards and warning tests; host runtime inspection",
      "outcome": "pass",
      "evidenceIds": ["E3", "E4", "E5"],
      "reason": "Required policies and reconciled declarations preserve unrelated active tools."
    },
    {
      "check": "AC-4 / D4: always-on guidance and recovery",
      "method": "Handler review and focused guideline/lifecycle/recovery tests",
      "outcome": "pass",
      "evidenceIds": ["E3", "E4", "E5"],
      "reason": "Static guidance is exposure-independent and database-free; recovery remains a hidden message."
    },
    {
      "check": "AC-5 / D5: Skill packaging and discovery",
      "method": "Reference review, Skill hash comparison, inventory verification and codemode renderer inspection",
      "outcome": "pass",
      "evidenceIds": ["E2", "E4", "E5"],
      "reason": "Reachability and overflow behavior are documented without changing canonical Skills."
    },
    {
      "check": "AC-6: focused gates, budgets and token report",
      "method": "Independent focused execution and measurements; reuse supplied build and isolated smoke evidence",
      "outcome": "pass",
      "evidenceIds": ["E5", "E6", "E7"],
      "reason": "Focused checks pass and size reductions are verified; both broad-suite failing cases passed isolated reruns."
    },
    {
      "check": "Single full-suite execution",
      "method": "Review root-supplied pnpm test result",
      "outcome": "fail",
      "evidenceIds": ["E7"],
      "reason": "The loaded full-suite run was not entirely green: two smoke processes timed out or were killed."
    }
  ],
  "risks": [
    {
      "description": "A completely green single full-suite run remains unestablished. Isolated smoke passes and independent focused checks support a resource-load explanation, but do not eliminate test-stability uncertainty.",
      "severity": "medium",
      "blocking": false,
      "evidenceIds": ["E5", "E7"]
    }
  ],
  "openQuestions": [],
  "nextAction": "Record this verdict and hash with the full-suite caveat, then run the closeout gate.",
  "review": {
    "kind": "final-verification",
    "verdict": "PASS",
    "reviewedRecord": ".thoth/changes/pi-tool-exposure/pi-tool-exposure.md",
    "reviewedRecordSha256": "6c842a01552a40d671a0301fe7514bf970ab213431b8835e43ff47909b0b7003"
  }
}
```

- AC-1: PASS | tests/integration/pi-tool-exposure.test.ts structural-equivalence and mem_save semantic tests; Oracle diff review | src/tools, memory-core, SKILL.md copies, package.json unchanged
- AC-2: PASS | exposure matrix, bidirectional active-set reconciliation, unbound-runtime guard tests | Pi lane 100 tests green; Oracle 114 focused tests green
- AC-3: PASS | THOTH_MEM_PI_EXPOSURE direct override and single invalid-value warning test | focused tests green
- AC-4: PASS | static guideline tests in all capability configurations; recovery tests unchanged | focused tests green
- AC-5: PASS | references/pi.md updated; canonical Skill equality | pnpm run integration:verify PASS
- AC-6: PASS | pnpm run build, Pi lane, pnpm run integration:verify, budget test (6434 chars); pnpm test 1079 passed with 2 load timeouts re-run green in isolation (2/2, 18/18) | token table total 2280.75 -> 1544.25 direct, ~810 codemode listing + 104 guideline
- Source: .thoth/specs/harness-integration/spec.md | sha256:ec6a6fa624cffc2c2076f546e76ec6bf6baf26cba70a77f471007057d6f07fcd

## Closeout

Accepted value: Archive: `READY`. Put notes on separate lines below the field.

**Archive**: READY
