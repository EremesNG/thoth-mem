# Change: cross-project-save-guard

**Classification**: substantial
**Scope**: coordinated
**Uncertainty**: medium
**Risk**: medium

## Log

Verbatim request (after the root explained the deferred save hardening): "A si, adelante, ataquemos eso primero"

Preceding question (verbatim): "De que se trataba la proteccion al guardar entre proyectos?"

- Origin: deferred from cross-project-recall (archived 2026-11-29, merged locally to master 27e0ae7). Branch `cross-project-save-guard` from master.
- Exploration (master 27e0ae7): direct `mem_save` trusts the caller's exact project selector; all four branches call `ensureProject` inside immediate transactions (src/memory-core/service.ts ~604, 663, 753, 790) and `ensureProject` inserts a project for an unresolved key (src/memory-core/sqlite/ledger.ts ~269-315, insert ~314). Only the ordinary evidence branch can commit a new project: structured evidence, observations (project or session scope), reviews and promotions already require same-project evidence or candidates and roll back otherwise. `resolveProjectIdentityKey` (ledger.ts ~54-62) is a read-only exact binding → alias → stored key → canonical merge resolver returning `undefined` on miss. The MCP server has no workspace identity: src/server.ts uses only the DB location and `THOTH_MEM_NATIVE_HOST`; generic MCP accepts several projects over one connection. Pi and OpenCode tools forward arguments to an MCP child client (src/integration/pi/index.ts ~140; src/integration/opencode/tools.ts ~28; child launch options in src/integration/mcp-child-client.ts with `env` and `nativeHost`); Pi caches local identity at session_start (pi/lifecycle.ts ~46-49), OpenCode resolves it on demand (opencode/tools.ts ~49-54, opencode/lifecycle.ts ~59,103). Lifecycle (`mem_session` → `service.lifecycle`), import writer and CLI lifecycle/import do not go through the `mem_save` tool handler. About 20 tool-layer test cases across tests/tools/mcp.test.ts, tests/tools/connection-session.test.ts, tests/tools/published-schema.test.ts, tests/integration.test.ts and tests/integration/mcp-stdin-eof.test.ts rely on `mem_save` auto-creating projects. Declaration budgets (whole surface): MCP 11,726, Pi 6,653, OpenCode 9,077.
- External evidence (librarian): Codex with plugin `cwd: "."` starts the server in the plugin root, advertises no MCP roots and injects no workspace env; app-server can share one process across chats. Claude Code sets `CLAUDE_PROJECT_DIR` (since 2.1.139) to the starting project and answers `roots/list`, but may keep plugin connections across `/cd`, so the starting project is not necessarily current.
- User decisions: (1) unregistered `project_key` on `mem_save` is rejected with zero side effects unless an explicit create opt-in is given; (2) where the host reliably knows its workspace, a save to a different canonical project is rejected unless an explicit foreign opt-in is given; merged/bound clones count as the same project; generic MCP cannot verify and this is documented; (3) Codex and Claude Code are included only if their server directory is verified to be the workspace — evidence shows it is not (Codex) or may drift (Claude Code), and the user chose to treat Claude Code like generic MCP in this change. Only Pi and OpenCode pin a workspace.
- Plan review round 1 (Oracle, REJECT, valid verdict): all four save branches can run admission before their first write and rejection can be zero-row. Blockers: (1) the intent rules disagreed (the delta let `create` authorize an existing foreign project; Decisions exempted an unregistered pinned key, which would let an implicit first save on a fresh clone create evidence that later blocks fingerprint binding); (2) the production child client throws on MCP `isError` and OpenCode rewrites it as a retryable `tool_request_failed`, hiding the admission codes; (3) a static launch pin goes stale in the same directory (e.g., `git init` turns a path key into a Git key; an initially unresolved identity leaves the guard off after it resolves). Repaired: one existence × pin × intent matrix with no pinned-unregistered exception (unknown keys always need `create`; registered foreign needs `foreign`); S-3 surfaces the two admission errors as bounded non-retryable results on both hosts, verified through the production child client; hosts re-resolve local identity before each forwarded call and replace the child when the pin changes (including absent ↔ resolved), clearing any inherited pin.
- Plan review round 2 (Oracle, REJECT, valid verdict): matrix and native error findings resolved. Remaining: per-call rotation contradicts Pi, whose lifecycle binds `state.project` at session_start for the whole run; rotating Pi's pin after a `git init` would reject saves to the verified run project, and redirecting its lifecycle could leave the original session unfinalized. Repaired: host-specific pin lifetimes — OpenCode keeps per-call re-resolution and child replacement (its lifecycle resolves at each dispatch); Pi pins the project verified at session_start for the whole run, replaces the child only at a new run's session_start when the pin changes, and reports in-run directory drift with a bounded diagnostic without changing the pin or lifecycle.
- Plan review round 3 (Oracle, OKAY, valid verdict): Pi/OpenCode pin lifetimes resolved; no regressions.
- S-1 done: optional `policy?: ProjectAdmissionPolicy` ({intent?, workspaceProjectKey?}) on save/submitObservation/reviewObservation/promoteObservation; `ProjectAdmissionError` with `code` project_not_found|project_mismatch (fixed messages, no key echo); 56 new tests; memory-core 552 passed.
- S-2 done: `project_intent` closed enum; `THOTH_MEM_WORKSPACE_PROJECT_KEY` read once at startup, invalid value fails before storage opens; admission errors mapped to bounded non-retryable envelope; budgets MCP 11,726 -> 11,920 (+194), Pi direct 6,653 -> 6,716 (+63), OpenCode native 9,077 -> 9,271 (+194); tools/integration 404 passed, 1 skipped.
- S-3 done: shared `createWorkspaceMcpClient` (child per pin, in-flight calls finish on the retired child); Pi pins at session_start with one bounded drift diagnostic; OpenCode re-resolves per call; inherited pin removed when unresolved; only project_not_found/project_mismatch pass through (Pi rejects execution, OpenCode returns the envelope text); budgets unchanged (Pi 6,716, OpenCode 9,271); integration 296 passed, 1 skipped.
- S-4 done: five identical skills +417 chars (sha256 30c2d5e9...ad00, lock updated; packaging ceiling <7,244 -> <7,661, actual 7,631); Pi guideline 536 -> 912; README and persistence docs updated. Checks: build; suite excluding packed smoke 1,257 passed / 2 skipped; integration:verify passes; packed smoke 20/20 with --maxWorkers 1 (root rerun, 255 s; a worker run hit two 180 s wrapper timeouts under load, direct verify-packed-plugins passed all hosts).
- Final verification round 1 (fresh Oracle, FAIL, valid, digest match): R-3 passes. Open outcomes: F1 (R-1/S-1) admission checks only the supplied key, but `ensureProject` then honors supplied aliases and can rename an existing path project and write into it, so a guarded service save with `create` and an unknown Git key plus a foreign path alias lands in an existing foreign project (MCP builds key/name only; service API exposed). F2 (R-2/S-3) on Pi reload, a `getBranch()` failure during recovery-delivery dedup clears the whole run state, so later tools forward no pin (foreign saves without opt-in) and shutdown finalizes nothing. Repairs: F1 — guarded saves refuse project inputs carrying identity-adoption fields (aliases, fingerprints, legacy identity) with a bounded error before any write, so admission and write resolve the same destination; no-policy lifecycle adoption unchanged. F2 — recovery-delivery failures clear only pending delivery; the verified run project and pin survive through shutdown.
- Round 1 repairs: F1 513f2b7 (guarded operations reject aliases, fingerprints and rootHint with a fixed invalid_request before any write; admission and persistence use the same key/name snapshot); F2 43ae83c (after the run project is verified, startup/recovery-delivery failures clear only pending delivery; same fix for start-reason validation). Root checks: build OK; suite excluding the two packed smoke files 1,265 passed / 2 skipped.

## Specs

### Intent

`mem_save` stops silently creating projects from unregistered keys and, on hosts that reliably know their workspace (Pi, OpenCode), stops writing into another project unless the agent explicitly declares that intent; saves into the current project, native lifecycle capture, import and CLI administration keep working unchanged.

### Non-goals

- Workspace pinning for Codex, Claude Code or generic MCP (documented as unverifiable).
- Changes to lifecycle admission, fingerprint adoption, legacy import, `project link`/`project merge`, or `mem_recall` scope.
- Per-project ACLs, authentication or multi-user policy.
- New MCP tools (the six tool names stay).

### Acceptance

- S-1: `MemoryService` offers a project admission policy for the four `mem_save` operations (direct save, observation submission, review, promotion), evaluated inside the same write transaction before any insert: given `intent?: 'create' | 'foreign'` and an optional pinned workspace key, the target key is resolved read-only to its canonical project and the call follows exactly this matrix: (a) target unregistered: `intent: 'create'` admits (creating it as today), otherwise `project_not_found` — with or without a pin, including when the target equals the pinned key; (b) target registered and no pin: admit for any intent; (c) target registered, pin present, and the target's canonical project equals the pinned key's canonical project: admit for any intent; (d) target registered, pin present, and canonical projects differ (an unregistered pinned key never equals a registered target): `intent: 'foreign'` admits, otherwise (absent or `create`) `project_mismatch`. Every rejection has zero side effects. Merged groups and fingerprint/merge bindings compare by canonical project. Internal callers without a policy (lifecycle summaries/checkpoints/root prompts, import writer, benchmarks, CLI) behave exactly as today.
- S-2: The `mem_save` MCP tool exposes an optional closed `project_intent` enum (`create`, `foreign`) and always applies the S-1 policy, using a workspace key pinned only from the server process environment variable `THOTH_MEM_WORKSPACE_PROJECT_KEY` (validated bounded identity; invalid values fail server startup closed rather than disable the guard); rejections return the existing bounded error envelope with codes `project_not_found` / `project_mismatch`, `retryable: false`, and record no evidence, memory, project, session or telemetry rows; saves to registered projects without a pin behave as today; affected tool-layer tests are updated to register projects first or pass `project_intent: "create"`; MCP, Pi and OpenCode declaration budgets are raised only by the measured growth and re-pinned; the six tool names are unchanged.
- S-3: Pi and OpenCode launch their MCP child with `THOTH_MEM_WORKSPACE_PROJECT_KEY` set to the local workspace key resolved by `resolveLocalProjectIdentity` for the host's directory (the same key their lifecycle dispatches); if the local identity cannot be resolved the variable is removed from the child environment (even if inherited from the host process) and a bounded diagnostic is emitted; pin lifetime is host-specific: OpenCode re-resolves the local identity before forwarding any call and, if the resulting pin differs from the running child's launch pin (key change, unresolved → resolved, resolved → unresolved), replaces the child before forwarding (calls already in flight finish on the old child; replacement is single-flight); Pi pins the project its lifecycle verified at session_start (`state.project`) for the whole run, launches or replaces the child only when a new run's session_start yields a different pin (or none), and on detected in-run identity drift emits a bounded diagnostic while keeping the run pin and lifecycle project unchanged, so the run's session is finalized under its original project; the admission errors `project_not_found` and `project_mismatch` reach the agent as bounded, non-retryable tool errors carrying their code on both hosts, while transport and other failures keep today's sanitized handling; their forwarded `mem_save` exposes `project_intent`; a save from Pi/OpenCode to the current workspace key (including after a clone binding or merge into another canonical key) succeeds, while a save to another registered project fails with `project_mismatch` unless `project_intent: "foreign"`.
- S-4: All five thoth-mem SKILL.md copies and the Pi always-on guideline say: save to the verified current project; never copy a project key from recall results into `mem_save` unless the user explicitly asks to save into that project, then pass `project_intent: "foreign"`; pass `project_intent: "create"` only when deliberately starting a project that does not exist yet (e.g., generic MCP without lifecycle hooks); on `project_not_found`/`project_mismatch` do not retry with an opt-in unless that intent is real; copies remain identical and the distribution lock matches. README and docs/agent/persistence-retrieval.md describe the guard and the hosts where foreign-project checks are unavailable (Codex, Claude Code, generic MCP).

## Decisions

- The guard lives at the `mem_save` tool boundary via an explicit service policy evaluated inside the write transaction; service callers without a policy are unchanged (lifecycle, import, benchmarks, CLI administration).
- One opt-in field `project_intent: 'create' | 'foreign'`; `create` implies the target is new (and therefore not the workspace), `foreign` only admits registered targets.
- The workspace pin is a server-process environment variable set by in-process native hosts (Pi, OpenCode) at child launch; per-call arguments cannot set or override it.
- Unregistered keys always need `project_intent: "create"`, even when equal to the pinned workspace key; native hosts register the workspace through lifecycle admission first, so an implicit save never pre-empts fingerprint binding on a fresh clone.
- `create` never authorizes writing into an existing foreign project; `foreign` never creates.
- The pin always equals the key the host's lifecycle dispatches: OpenCode re-resolves before each forwarded call and replaces the child when the pin changes (including unresolved ↔ resolved); Pi binds the pin to its session run (session_start) and changes it only at the next run.
- Codex, Claude Code and generic MCP get only the unregistered-key guard in this change.

## Risks

- R-1: The guard is bypassable or leaves side effects, or it breaks saves that must keep working: some `mem_save` branch skips the check, a rejection still writes project/session/evidence/telemetry rows, the canonical comparison misjudges merged or clone-bound projects, or lifecycle/import/CLI paths start failing (S-1, S-2).
- R-2: The workspace pin is wrong or stale on Pi/OpenCode, causing false `project_mismatch` rejections for the current project or silently disabling the foreign guard (S-3).
- R-3: Schema/declaration growth breaks host contracts, pinned budgets or the packaged skill distribution (S-2, S-4).

## Deltas

- `ADDED tools` **mem_save MUST Guard Project Admission** — `mem_save` MUST reject, with zero side effects and a bounded non-retryable error, a target `project_key` that resolves to no registered project (`project_not_found`) unless `project_intent` is `create`, and, when the server has a pinned workspace key, a registered target whose canonical project differs from the workspace's canonical project (`project_mismatch`) unless `project_intent` is `foreign`; `create` never admits an existing foreign project and `foreign` never creates; merged and bound projects compare by canonical project; saves to the current project need no opt-in.
  - GIVEN a server pinned to workspace project A and registered project B; WHEN `mem_save` targets B without `project_intent`, then B with `project_intent: "foreign"`, then unregistered C without `project_intent`; THEN the first and third calls fail with `project_mismatch` and `project_not_found` without writing any rows and the second call persists into B; B with `project_intent: "create"` also fails with `project_mismatch`, and C with `project_intent: "create"` persists into a new project C.
- `ADDED harness-integration` **Native Hosts MUST Pin the Workspace Project for Saves** — Pi and OpenCode MUST launch their MCP child with the locally resolved workspace project key in `THOTH_MEM_WORKSPACE_PROJECT_KEY`, remove it with a bounded diagnostic when local identity cannot be resolved, keep the pin equal to the key their lifecycle dispatches (OpenCode: re-resolve before each forwarded call and replace the child when it changes; Pi: bind it to the session run and change it only at the next session_start), surface `project_not_found`/`project_mismatch` as bounded non-retryable tool errors, and expose `project_intent` on forwarded `mem_save`; shared skills MUST direct agents to save into the verified current project and to use `project_intent` only for an explicit user request or a deliberately new project.
  - GIVEN a Pi session in a Git workspace with registered project A and another registered project B; WHEN the agent saves to A and then to B without `project_intent`; THEN the save to A succeeds and the save to B fails with `project_mismatch`.

## Plan

Approach: add a read-only admission check to the service save operations (policy object passed explicitly; absent policy = current behavior), evaluated inside each transaction before `ensureProject`; wire the MCP handler to always pass the policy with `project_intent` and the env-pinned workspace key, validating the env at server startup; have Pi and OpenCode set the env on child launch from their resolved local identity; then guidance and docs. TDD per unit, then `simplify`. Broader checks: `pnpm run build`, suite excluding the two packed smoke files, packed smoke separately with `--maxWorkers 1`, `pnpm run integration:verify`.

- [x] S-1: Service-level project admission policy for save operations
  - Outcome: four save operations honor an explicit admission policy per S-1 with zero side effects on rejection
  - Known entrypoints: src/memory-core/service.ts (save ~592-654, submitObservation ~663, reviewObservation ~753, promoteObservation ~786-810), src/memory-core/sqlite/ledger.ts (resolveProjectIdentityKey ~54-62, ensureProject ~269-315), src/memory-core/contracts.ts (save input types), tests/memory-core/project-identity.test.ts, tests/memory-core/project-merge.test.ts
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; SQLite C:\DEV\Proyectos\Webstorm\thoth-mem\.agents\skills\sqlite\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md
  - Inputs: exploration evidence and user decisions in Log
  - Dependencies: none
  - Output: policy type and checks; tests covering every matrix cell (a)-(d) × intent (absent, create, foreign) × pin (absent, present) for direct save and at least the rejection cells for observation, review and promotion: rejections leave no rows (projects, sessions, evidence, memories, observations, FTS); unregistered target equal to the pinned key still needs `create`; registered foreign + `create` → `project_mismatch`; pinned match by exact key, by alias/fingerprint binding and by merge into canonical; no-policy callers unchanged (existing suites)
  - Owner: thoth-worker
  - Writes: src/memory-core/service.ts, src/memory-core/sqlite/ledger.ts, src/memory-core/contracts.ts, tests/memory-core/**
  - Interface boundaries: lifecycle, import writer, benchmarks and CLI call the service without a policy and stay unchanged
  - Focused check and PASS evidence: `pnpm vitest run tests/memory-core --maxWorkers 3 --testTimeout 40000` passes
  - Return milestone: memory-core tests green
  - Stop / reassessment: a branch cannot evaluate the policy before its first write without restructuring shared transaction helpers
  - Commit: d902210
- [x] S-2: MCP `project_intent`, env workspace pin, bounded rejections and re-pinned budgets
  - Outcome: `mem_save` handler always applies the policy; server reads and validates `THOTH_MEM_WORKSPACE_PROJECT_KEY`; tests updated
  - Known entrypoints: src/tools/index.ts (save branches ~143-155, ~389-419, ~485-499; error envelope ~254-255), src/server.ts (~16-50), tests/tools/mcp.test.ts, tests/tools/connection-session.test.ts, tests/tools/published-schema.test.ts, tests/tools/tool-budget.test.ts, tests/integration.test.ts, tests/integration/mcp-stdin-eof.test.ts, tests/integration/pi-tool-budget.test.ts, docs/agent/testing.md
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md
  - Inputs: accepted S-1 service API
  - Dependencies: S-1
  - Output: closed enum field, env pin with startup validation, error codes, tests (MCP-level reject/admit matrix with row counts and no telemetry on rejection; invalid env fails startup; unpinned saves to registered projects unchanged; auto-create-dependent fixtures updated), re-pinned budgets with the measured growth recorded
  - Owner: thoth-worker
  - Writes: src/tools/index.ts, src/server.ts, tests/tools/**, tests/integration.test.ts, tests/integration/mcp-stdin-eof.test.ts, tests/integration/pi-tool-budget.test.ts, the OpenCode budget test file, docs/agent/testing.md
  - Interface boundaries: six tool names; Pi/OpenCode forwarded schemas; generic MCP consumers; `mem_session` lifecycle path untouched
  - Focused check and PASS evidence: `pnpm vitest run tests/tools tests/integration tests/integration.test.ts --exclude tests/integration/public-marketplace-smoke.test.ts --maxWorkers 3 --testTimeout 40000` passes with new pins
  - Return milestone: tool and integration tests green
  - Stop / reassessment: budget growth exceeds about 300 chars on any host, or the SDK pre-validation path cannot carry the new error codes
  - Commit: 6d4c71c
- [x] S-3: Pi and OpenCode pin the workspace project on child launch
  - Outcome: both hosts set the env from local identity and expose `project_intent`
  - Known entrypoints: src/integration/mcp-child-client.ts (options env), src/integration/pi/mcp-client.ts, src/integration/pi/index.ts (~123-195), src/integration/pi/lifecycle.ts (~46-49), src/integration/pi/tool-surface.ts, src/integration/opencode/plugin.ts, src/integration/opencode/tools.ts, src/integration/opencode/lifecycle.ts, src/integration/project-identity.ts (resolveLocalProjectIdentity), tests/integration/pi-native-plugin.test.ts, tests/integration/opencode-native-plugin.test.ts, tests/integration/mcp-child-client.test.ts
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md
  - Inputs: accepted S-2 env name and schema
  - Dependencies: S-2
  - Output: env wiring, per-call re-resolution with single-flight child replacement, admission-error passthrough; tests through the production child client (not resolved-error mocks): child env carries the same key as lifecycle dispatch; save to current workspace succeeds (also after merge/clone binding); save to another registered project rejected with visible non-retryable `project_mismatch` unless `foreign`, and unknown key with `project_not_found`, on both Pi and OpenCode; OpenCode: within one setup a path → Git key transition (`git init`) and an unresolved → resolved transition replace the child before the next forwarded call; Pi: capture under path:A, `git init` drift, save to A succeeds, shutdown finalizes the A session, and the next session_start pins git:B (drift diagnostic emitted, no in-run pin change); an inherited `THOTH_MEM_WORKSPACE_PROJECT_KEY` is removed on unresolved launch; transport failures keep today's sanitized errors
  - Owner: thoth-worker
  - Writes: src/integration/mcp-child-client.ts, src/integration/pi/**, src/integration/opencode/**, tests/integration/pi-native-plugin.test.ts, tests/integration/opencode-native-plugin.test.ts, tests/integration/mcp-child-client.test.ts
  - Interface boundaries: lifecycle dispatch key and recovery echo unchanged; the pin must equal the key the lifecycle dispatches for the same call's directory; Pi error status semantics preserved
  - Focused check and PASS evidence: `pnpm vitest run tests/integration --exclude tests/integration/public-marketplace-smoke.test.ts --maxWorkers 3 --testTimeout 40000` passes
  - Return milestone: integration tests green
  - Stop / reassessment: child replacement cannot be made safe for in-flight calls or lifecycle finalization, or per-call identity resolution has side effects beyond those lifecycle already performs
  - Commit: 18ecafd
- [x] S-4: Shared skills, Pi guideline and docs describe the save guard
  - Outcome: identical guidance across five SKILL.md copies plus Pi guideline; README and docs/agent/persistence-retrieval.md updated; distribution lock updated
  - Known entrypoints: plugin/skills/thoth-mem/SKILL.md, integrations/{claude-code,codex,opencode,pi}/skills/thoth-mem/SKILL.md, src/integration/pi/tool-surface.ts (guideline), plugin/distribution-lock.json, README.md, docs/agent/persistence-retrieval.md
  - SKILLS: none
  - Inputs: accepted S-2/S-3 names and behavior
  - Dependencies: S-3
  - Output: guidance text, docs, pinned size updates
  - Owner: thoth-worker
  - Writes: the five SKILL.md copies, src/integration/pi/tool-surface.ts, plugin/distribution-lock.json, README.md, docs/agent/persistence-retrieval.md, related tests under tests/packaging/** or tests/integration/** only for pinned sizes
  - Interface boundaries: packaging inventory and canonical-product contract tests
  - Focused check and PASS evidence: `pnpm run build`; suite excluding the two packed smoke files passes; packed smoke files pass with `--maxWorkers 1`; `pnpm run integration:verify` passes; copies byte-identical
  - Return milestone: full verification green
  - Stop / reassessment: skill growth pushes a host past a pinned limit that cannot be re-pinned minimally
  - Commit: 6510116

## Authorization

Accepted values: Plan review: `OKAY | SKIPPED`; Plan review selection:
`EXPLICIT_REVIEW | EXPLICIT_SKIP | DEFAULT_REVIEW_AFTER_3`; Implementation:
`AUTHORIZED`. Put notes on separate lines below the fields, never on field lines.

**Plan review**: OKAY
**Plan review selection**: EXPLICIT_REVIEW
**Implementation**: AUTHORIZED

## Verification

Accepted values: Reviewer: `oracle`; Independent from implementer: `Yes`;
Verdict: `PASS`; Reviewed record SHA-256: 64 lowercase hex characters hashing
exact UTF-8 bytes before the case-sensitive `## Authorization` heading. Use
exactly one SHA field line; put notes on separate lines below the fields.

**Reviewer**: oracle
**Independent from implementer**: Yes
**Verdict**: PASS
**Reviewed record SHA-256**: 9cd2ef42ad64ad65525d256f42db3eff8fcf6e9e4dc833b380167b964ed01944

**Oracle envelope**:

```thoth-result
{
  "schemaVersion": 1,
  "role": "oracle",
  "status": "complete",
  "conclusion": "PASS at f5aab33. Both prior counterexamples are closed: guarded saves cannot redirect through adoption metadata, and Pi retains its verified pin through recovery failure and shutdown.",
  "evidence": [
    {
      "id": "F1",
      "kind": "source-and-test",
      "locator": "src/memory-core/sqlite/ledger.ts:86-95; tests/memory-core/save-admission.test.ts:84-99,168-185",
      "claim": "All four operations rejected the foreign alias case without changing project identities, row counts, or SQLite data_version. Admission and persistence use the same key/name snapshot; callers without a policy still use the original path.",
      "basis": "observed",
      "uncertainty": ""
    },
    {
      "id": "F2",
      "kind": "production-child-test",
      "locator": "src/integration/pi/index.ts:224-231; tests/integration/pi-native-plugin.test.ts:113-139",
      "claim": "After getBranch() threw on reload, Pi rejected a foreign save, accepted a workspace save, and finalized the original session. The invalid-start-reason variant also passed.",
      "basis": "observed",
      "uncertainty": ""
    },
    {
      "id": "T1",
      "kind": "type-diagnostic",
      "locator": "tests/tools/project-admission.test.ts:18; tsconfig.json",
      "claim": "An independent TypeScript check reported TS2741: the test message map omits the newly added invalid_request member. The normal build excludes tests.",
      "basis": "observed",
      "uncertainty": ""
    }
  ],
  "verification": [
    {
      "check": "F1, F2, and repair regressions",
      "method": "Inspected git diff 7b1cdd3..f5aab33 and ran the save-admission, project-identity, Pi native plugin, and MCP project-admission suites.",
      "outcome": "pass",
      "evidenceIds": ["F1", "F2"],
      "reason": "154 tests passed across four files. Both original counterexamples ran; unchanged packed smoke was not rerun."
    }
  ],
  "risks": [
    {
      "description": "Test-only type drift: narrow the MCP test helper to the two admission codes it asserts, or complete its message map. This does not affect runtime admission or the configured build.",
      "severity": "low",
      "blocking": false,
      "evidenceIds": ["T1"]
    }
  ],
  "openQuestions": [],
  "nextAction": "Root: archive-stage validation.",
  "review": {
    "kind": "final-verification",
    "verdict": "PASS",
    "reviewedRecord": ".thoth/changes/cross-project-save-guard.md",
    "reviewedRecordSha256": "9cd2ef42ad64ad65525d256f42db3eff8fcf6e9e4dc833b380167b964ed01944"
  }
}
```

After PASS, root pastes the Oracle's unchanged final-verification envelope here.

- S-1: PASS | pnpm vitest run tests/memory-core | admission matrix (a)-(d) for all four save operations, zero-row rejections, canonical match via aliases/bindings/merges, adoption fields refused on guarded saves (d902210, 513f2b7)
- S-2: PASS | pnpm vitest run tests/tools tests/integration | project_intent enum, startup-validated env pin, bounded non-retryable codes, no telemetry on rejection; budgets MCP 11,920 / Pi 6,716 / OpenCode 9,271 (6d4c71c)
- S-3: PASS | pi-native-plugin, opencode-native-plugin, mcp-child-client via production child | Pi session-run pin incl. recovery-failure survival, OpenCode per-call replacement, inherited pin removal, admission-code passthrough (18ecafd, 43ae83c)
- S-4: PASS | build; suite excl. packed smoke 1,265 passed / 2 skipped; packed smoke 20/20 --maxWorkers 1; integration:verify | five identical skills matching lock, Pi guideline, README and docs (6510116)
Caution (nonblocking, Oracle T1): tests/tools/project-admission.test.ts message map omits invalid_request (test-only TS2741; build excludes tests).

- Source: .thoth/specs/tools/spec.md | sha256:6176667640d1964f4153ad6ce30542688e9646932ee782f6de9eb5e1b967760f
- Source: .thoth/specs/harness-integration/spec.md | sha256:90dc4e93324df308297de20aa1985cabd253c6961f39bd6d792021b29e118515

Set Archive to `READY` after recording the final PASS and evidence for every S-n.

**Archive**: READY
