# Change: cross-project-recall

**Classification**: substantial
**Scope**: coordinated
**Uncertainty**: medium
**Risk**: medium

## Log

Quiero explorar la posibilidad de migrar memorias.
- por ejemplo, que un agente trabajando en un proyecto, por ejemplo tu en este, tengas la capacidad de guarda una memoria en otro proyecto.
- la posibilidad de buscar en las memorias de manera global, quizá en otro proyecto se resolvió un bug o algo similar, no solo estar encerrados en la memoria del proyecto actual
- Si renombro una carpeta y quizá también se renombra el repositorio git, que las memorias se migren al nuevo nombre o nuevo git

Que tanto de esto ya cubrimos y como podemos atacar lo que no?

Follow-up (verbatim): "La busqueda global es justamente de forma explicita, pero en realidad era mas como decirle al agente, oye en tal proyecto ya resolvimos eso y que el agente tenga la capacidad de buscar en otro proyecto, o incluso sin la necesidad de decirle, quizá al inicio de la petición o durante una tarea, decide buscar si eso ya se resolvió en otro proyecto, ahi no sabe en cual, así que esa si sería una busqueda global, pero claro, explicita, el comportamiento por defecto es el proyecto actual."

- Change 1 (clone-identity-recovery) archived and merged locally (e363f02); this is change 2.
- Exploration (master e363f02): mem_recall requires `project_key`, resolves it to one logical group (bindings/aliases/merges via projectReadScope), and applies the same `m.project_id` group predicate to exact/topic lookup, stable FTS, imported-cohort enumeration and alternate BM25 branches (src/memory-core/service.ts ~854-993; src/memory-core/sqlite/ledger.ts ~54-62, 134, 214-218). `memory_fts.project_id` is UNINDEXED. RecallItem has no project attribution (src/memory-core/contracts.ts ~380-397). Budget spends snippet length only; the MCP envelope limiter caps serialized output. `mem_project list` returns raw rows (key, name, aliases, shadowed) suitable for name → key discovery but names are not unique. MCP declaration budget: 11,460 of an 11,461-char cap (tests/tools/tool-budget.test.ts); Pi direct pinned at 6,434; OpenCode native pinned at 8,811. Five identical thoth-mem SKILL.md copies (plugin/ and integrations/*) hold recall guidance; Pi has a 416-char always-on guideline (src/integration/pi/tool-surface.ts). The server cannot distinguish a first save to a new current project from a mistyped foreign key, so save hardening needs caller-project attribution.
- User decisions: named search = current + named projects; attribution = canonical project key and name, only on cross-project calls; broad search = current project first but capped at half the limit; raise the declaration budget minimally and re-pin it; cross-project save hardening deferred to a separate change.
- Plan review round 1 (Oracle, REJECT, valid verdict): (1) the half-cap quota was undefined against the shared lexical cap of five and the snippet character budget - dominant current hits could consume all stable slots or the first snippet the whole budget; the tools delta omitted ceil/backfill; a retrieval delta was needed for per-pool exact/cohort precedence; (2) the generic MCP envelope limiter can clip opaque project keys, so attribution passthrough is unsafe; (3) `benchmark:fixture` runs stale dist and overwrites a tracked report, and the p95 gate lacked a pinned non-exact workload. Repaired: independent current/foreign pools with their own lexical caps, item quota and character-budget split with backfill and an explicit no-fit outcome; scoped envelope sizing before the generic limiter with whole-item drops and no label clipping; build-first benchmark with deterministic-field comparison and report restore; pinned broad FTS workload with warmups and samples.
- Plan review round 2 (Oracle, REJECT, valid verdict): ranking, retrieval delta and timing workload resolved. Remaining: (1) a schema-valid correlation_id can exceed the envelope cap by itself, so whole-item drops cannot guarantee mandatory metadata fits and a clipped ID breaks the mem_get telemetry round-trip; (2) the benchmark runner overwrites the tracked fixture report outside S-1 ownership and the restore step could discard unstaged work. Repaired: scoped calls bound correlation_id and fail with a bounded error before recording telemetry when mandatory metadata cannot fit; the benchmark runner gains an explicit output-path option owned by S-1 and the check writes only to a temp path.
- Plan review round 3 (Oracle, OKAY, valid verdict): both round-2 blockers resolved; no blocking risks.
- S-1 done: all-scope p95 21.68 ms (30 runs after 5 warmups). Benchmark: the tracked fixture report differs from a fresh HEAD build in 18 deterministic fields (pre-existing drift); the S-1 build differs from the fresh HEAD build in zero deterministic fields; tracked report not written.
- S-2 done: declaration budgets MCP 11,460 -> 11,726 (+266), Pi direct 6,434 -> 6,653 (+219), OpenCode native 8,811 -> 9,077 (+266). Scoped envelope sizing reserves 2 extra UTF-16 units for worst-case telemetry (root decision; borderline reused IDs fail conservatively, never clipped).
- S-3 done: skills +385 chars each (6,829 -> 7,214, five copies identical); Pi guideline 416 -> 536 chars; root updated plugin/distribution-lock.json skill checksum (mechanical) and `pnpm run integration:verify` passes.
- S-4 done: suite excluding the two packed smoke files 1,174 passed / 2 skipped; packed smoke files 20/20 with --maxWorkers 1 (two 180 s subprocess timeouts under --maxWorkers 2 attributed to contention); integration:verify passes.
- Final verification round 1 (fresh Oracle, FAIL, valid, digest match): R-2, R-3 and the other R-1 paths pass. Open outcome (F1, R-1/S-1): spare characters go to the current pool, which may then exceed its item quota before the foreign pool uses those characters for its reserved slots (limit 4, budget 128: two short current hits + two long foreign → C,C,F,F; a third short current hit → C,C,C,F with 50 chars unused). Repair: offer spare characters to each pool up to its original item quota before lending unused item slots.
- Round 1 repair: 8d8ca2d (second pass within original quotas before slot lending; E2 regression and mirror cases). Root checks: build OK; suite excluding the two packed smoke files 1,176 passed / 2 skipped.

## Specs

### Intent

An agent can explicitly recall memories from named other projects or from all projects, with every cross-project result labeled by its canonical source project, the current project ranked first without crowding out foreign results, and the default single-project recall unchanged; shared guidance tells agents when to search beyond the current project and to treat foreign results as reference only.

### Non-goals

- Cross-project save hardening or caller-project attribution (deferred).
- Cross-project `mem_context`, recovery, briefing, timeline or summaries; `mem_get` stays as is (already ID-global).
- Per-project visibility/opt-out controls, ACLs, semantic or network retrieval.
- New MCP tools (the six tool names stay).

### Acceptance

- S-1: `MemoryService.recall` accepts an optional scope: omitted (current group only, byte-identical results to today), `{ projects: string[] }` (1 to 10 keys; current group plus each named key's canonical group, deduplicated; unknown named keys skipped with a `project_not_found:<key>` warning) or `'all'` (every canonical project). When the scope adds foreign groups, recall runs the existing lane pipeline (exact ID/topic, then stable FTS strict/relaxed with its lexical cap, then imported cohorts, with unchanged precedence) independently for a current pool (current group) and a foreign pool (union of foreign groups), each with its own lexical cap. Item quota: the current pool may deliver at most ceil(limit/2) items and the foreign pool the remaining floor(limit/2); unused quota on either side backfills the other. Character budget: each pool gets half of the snippet budget (current rounded up); characters left unused after a pool stops backfill the other; the existing per-snippet caps and the under-32-character stop rule apply per pool. Delivered order is current items then foreign items. If neither pool can deliver any item, the result is empty with a `budget_exhausted` warning. Each item of a scoped call carries `project: { key, name }` of its canonical project; unscoped calls run the single existing pool and serialize identically to the baseline on the same seeded rows with a fixed correlation ID. Unrelated projects never appear in unscoped results. Performance: on a file-backed fixture of 20,000 memories across 50 projects where a common non-exact query token occurs in at least 10% of memories spread across all projects, `scope: 'all'` recall has p95 under 250 ms over 30 measured runs after 5 warmups.
- S-2: The `mem_recall` MCP tool exposes the optional `scope` input (closed schema, validated bounds) and returns the attribution field; for scoped calls the handler sizes the envelope before the generic limiter, dropping whole trailing items (with matching `sources` and delivered-character measurements) so project keys and names are never clipped, and returns zero items with an `envelope_no_fit` warning if no item fits with its exact label; scoped calls reject a `correlation_id` longer than 256 code points with a bounded `correlation_id_too_long` error, and fail with a bounded `envelope_no_fit` error when mandatory metadata (correlation, warnings, budget, telemetry) cannot fit even with zero items, in both cases before any telemetry is recorded; unscoped output and unscoped correlation handling are unchanged; correlation from a scoped call remains usable with `mem_get`; MCP, Pi direct and OpenCode native declaration budgets are raised only by the measured growth and re-pinned; the six tool names are unchanged.
- S-3: All five thoth-mem SKILL.md copies (plugin/ and integrations/claude-code, codex, opencode, pi) and the Pi always-on guideline say: default recall is the current project; use `scope.projects` when the user names another project (find its key with `mem_project list`, ask when names are ambiguous); use `scope: 'all'` when a problem looks generic (library, tooling, configuration) and current-project recall found nothing useful; treat cross-project results as reference, not as truth about the current code; copies remain identical.
- S-4: Agent docs (docs/agent/persistence-retrieval.md) and README describe scoped recall; canonical spec deltas are applied at archive.

## Decisions

- `project_key` remains the caller's current project and stays required; `scope` only widens eligibility.
- Attribution uses the canonical project (after merges) key and display name; physical owner IDs are not exposed.
- Ordering uses two independent pools (current, foreign), each with the existing lane pipeline and its own lexical cap, so dominant current hits cannot consume foreign capacity; item quota and snippet character budget are split current-first (ceil) with backfill.
- Scoped MCP envelopes are sized before the generic limiter; labels are never clipped (whole items are dropped instead).
- Exact topic-key matches in a scoped call span the scope but keep current-group precedence.
- `mem_context` and recovery stay single-project.
- No opt-out: the ledger is local and single-user; `scope: 'all'` covers every stored canonical project.
- Save hardening is a separate future change.

## Risks

- R-1: Scoped recall regresses default single-project behavior or mislabels/misorders results, leaking unrelated projects into unscoped recall, crowding out foreign results, or delivering clipped/noncanonical labels or inconsistent sources/measurements in the final MCP envelope (S-1, S-2).
- R-2: `scope: 'all'` FTS queries over the shared UNINDEXED-project FTS table are too slow on large ledgers (S-1).
- R-3: Raised declaration budgets or schema changes break host contracts or pinned budgets for MCP, Pi and OpenCode (S-2).

## Deltas

- `ADDED tools` **mem_recall MUST Support Explicit Cross-Project Scope** — `mem_recall` MUST default to the caller's current project group and MAY accept an explicit `scope` of named project keys (current plus named canonical groups) or `all`; scoped results MUST deliver current-group items first within at most ceil(limit/2) items and half of the snippet budget, backfill unused quota with the other side, label every item with its canonical project key and name, skip unknown named keys with a warning, and leave unscoped results unchanged.
  - GIVEN memories in the current project and in an unrelated project; WHEN `mem_recall` runs without scope and then with `scope: "all"`; THEN the unscoped result contains only current-project items without project labels and the scoped result contains labeled items from both projects with current items first.
- `ADDED retrieval` **Scoped Recall MUST Rank Current and Foreign Pools Independently** — A scoped recall MUST run the existing exact, stable lexical and imported-cohort lanes separately for the current group and for the foreign groups, each with its own lexical cap and unchanged precedence, combine them current-first under the item and character quotas with backfill, and MUST leave unscoped recall on a single pool with unchanged results.
  - GIVEN six current memories and two foreign memories matching the same query; WHEN recall runs with `scope: "all"` and limit 4; THEN two current items are followed by two foreign items, each pool in its own existing rank order.
- `ADDED harness-integration` **Shared Skills MUST Guide Explicit Cross-Project Recall** — Shared thoth-mem skills and the Pi guideline MUST keep current-project recall as the default, direct agents to named-project scope when the user names a project and to `all` scope when a generic problem is not solved by current-project recall, and MUST state that cross-project results are reference rather than truth about the current code.
  - GIVEN the packaged skills; WHEN their recall guidance is inspected; THEN every copy states the default, the named and all scopes with their triggers, and the reference-only caution identically.

## Plan

Approach: extend recall scope resolution in the service (reuse projectReadScope/projectGroupIds to build the union of canonical groups; `all` drops the project predicate), apply current-first half-cap ordering before caps/truncation, add canonical project attribution for scoped calls; then expose `scope` in the MCP schema with re-pinned declaration budgets; then update shared guidance; then docs. TDD per unit, then `simplify`. Broader checks: `pnpm run build`, suite excluding the two packed smoke files, and the packed smoke tests separately.

- [x] S-1: Service-level scoped recall with ordering, attribution and performance
  - Outcome: `recall` supports omitted / `{projects}` / `'all'` scope per S-1 with tests and a timing check
  - Known entrypoints: src/memory-core/service.ts (recall ~854-1029), src/memory-core/sqlite/ledger.ts (projectReadScope, projectGroupIds, resolveProjectIdentityKey), src/memory-core/sqlite/fts.ts, src/memory-core/retrieval/**, src/memory-core/contracts.ts (RecallItem, RecallInput), tests/memory-core/retrieval.test.ts, tests/memory-core/project-group.test.ts
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; SQLite C:\DEV\Proyectos\Webstorm\thoth-mem\.agents\skills\sqlite\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md
  - Inputs: exploration evidence and user decisions in Log
  - Dependencies: none
  - Output: scope-aware recall with independent pools, quotas and backfill, attribution, tests (dominant current hits vs foreign strict/relaxed and imported-cohort hits, tiny character budget, both-sides no-fit `budget_exhausted`, unscoped serialized-identical to baseline with fixed correlation ID, named dedup incl. merged groups, unknown named key warning, all scope, half-cap ordering with truncation, exact-topic precedence, unrelated-project isolation in unscoped calls), timing fixture
  - Owner: thoth-worker
  - Writes: src/memory-core/service.ts, src/memory-core/sqlite/ledger.ts, src/memory-core/sqlite/fts.ts, src/memory-core/retrieval/**, src/memory-core/contracts.ts, tests/memory-core/**, benchmarks/run.mjs (only an optional output-path argument; default path and report shape unchanged)
  - Interface boundaries: mem_context/recovery unchanged; RecallItem shape unchanged for unscoped calls; benchmark fixtures (benchmarks/) must stay green
  - Focused check and PASS evidence: `pnpm vitest run tests/memory-core --maxWorkers 3 --testTimeout 40000` passes; the pinned broad-workload timing test (S-1 workload, 5 warmups, 30 samples) reports p95 under 250 ms; `pnpm run build` then run the fixture benchmark with the new explicit output-path option writing to a temporary file outside the repository, and compare only deterministic result fields against `git show HEAD:benchmarks/results/fixture-report.json` (excluding measured timings); the tracked report is never written
  - Return milestone: memory-core tests green with measured timing
  - Stop / reassessment: all-scope timing cannot meet the budget without an index/schema change
  - Commit: b94ed4f
- [x] S-2: MCP `scope` input, attribution output and re-pinned declaration budgets
  - Outcome: closed `scope` schema on `mem_recall`, attribution passthrough, budgets re-pinned to measured values
  - Known entrypoints: src/tools/index.ts (mem_recall ~348-357, schema registration), src/tools/bounded-json.ts, tests/tools/tool-budget.test.ts, tests/tools/mcp.test.ts, tests/integration/pi-tool-budget.test.ts, OpenCode native budget test, src/integration/pi/tool-surface.ts, docs/agent/testing.md (budget notes)
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md
  - Inputs: accepted S-1 service API
  - Dependencies: S-1
  - Output: schema + handler with scoped envelope pre-sizing (whole-item drops, `envelope_no_fit`), updated budget pins with the measured growth recorded in the tests; tests: oversized 4,096-char keys keep exact key/name on retained items, `sources` and delivered-character measurements match retained items, scoped correlation works with mem_get, scoped correlation_id of 257 code points rejected and of 256 accepted with no telemetry recorded on rejection, mandatory-metadata no-fit returns the bounded error without telemetry, unscoped envelope and long unscoped correlation_id behavior byte-identical
  - Owner: thoth-worker
  - Writes: src/tools/index.ts, tests/tools/**, tests/integration/pi-tool-budget.test.ts, the OpenCode budget test file, docs/agent/testing.md
  - Interface boundaries: six tool names; Pi codemode/deferred exposure; generic MCP schema consumers
  - Focused check and PASS evidence: `pnpm vitest run tests/tools tests/integration --exclude tests/integration/public-marketplace-smoke.test.ts --maxWorkers 3 --testTimeout 40000` passes with new pins
  - Return milestone: tool and integration tests green
  - Stop / reassessment: budget growth exceeds about 300 chars on any host
  - Commit: 735e9fa
- [x] S-3: Shared skills and Pi guideline describe explicit cross-project recall
  - Outcome: identical recall guidance update across five SKILL.md copies plus Pi guideline
  - Known entrypoints: plugin/skills/thoth-mem/SKILL.md, integrations/{claude-code,codex,opencode,pi}/skills/thoth-mem/SKILL.md, src/integration/pi/tool-surface.ts (guideline), packaging tests comparing skill copies
  - SKILLS: none
  - Inputs: accepted S-2 schema (parameter names)
  - Dependencies: S-2
  - Output: guidance text and any pinned guideline-size test updates
  - Owner: thoth-worker
  - Writes: the five SKILL.md copies, src/integration/pi/tool-surface.ts, related tests under tests/packaging/** or tests/integration/** only for pinned sizes
  - Interface boundaries: packaging inventory and canonical-product contract tests
  - Focused check and PASS evidence: `pnpm vitest run tests/packaging --testNamePattern '^(?!.*(?:packs, installs, cold-starts))'` and Pi budget tests pass; copies byte-identical
  - Return milestone: packaging/guidance tests green
  - Stop / reassessment: guideline growth breaks a host budget pin beyond S-2's re-pin
  - Commit: 81cded6
- [x] S-4: Agent docs and README describe scoped recall
  - Outcome: docs updated; full-suite evidence collected
  - Known entrypoints: docs/agent/persistence-retrieval.md, README.md
  - SKILLS: none
  - Inputs: accepted S-1..S-3
  - Dependencies: S-1, S-2, S-3
  - Output: documentation updates and full-suite results
  - Owner: thoth-worker
  - Writes: docs/agent/persistence-retrieval.md, README.md
  - Interface boundaries: canonical-product contract tests
  - Focused check and PASS evidence: `pnpm run build`; suite excluding the two packed smoke files passes; packed smoke tests pass separately
  - Return milestone: full suite green
  - Stop / reassessment: environment-only failures need classification
  - Commit: bd377d6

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
**Reviewed record SHA-256**: dad22e786a033243a0dffce3d12e64686859c9033aefec2bc4971f5fffcad139

**Oracle envelope**:

```thoth-result
{
  "schemaVersion": 1,
  "role": "oracle",
  "status": "complete",
  "conclusion": "PASS. F1 is resolved: adding a third current match no longer displaces a foreign result that fits its reserved quota. No regression was found in unscoped serialization, ordering, or budget accounting.",
  "evidence": [
    {
      "id": "E1",
      "kind": "record-binding",
      "locator": ".thoth/changes/cross-project-recall.md at 864d212",
      "claim": "Independently hashed the 21,207 bytes before ## Authorization. The digest matched, the verify-stage validator passed, and the worktree was clean.",
      "basis": "observed",
      "uncertainty": ""
    },
    {
      "id": "E2",
      "kind": "controlled-counterexample",
      "locator": "MemoryService.recall and createToolHandlers().mem_recall; limit 4, budget 128",
      "claim": "Before and after adding the third current hit, both interfaces returned C:5, C:5, F:63, F:54. The MCP sources matched the service IDs in order. Returned characters totaled 127; truncation and compression measurements matched that total.",
      "basis": "observed",
      "uncertainty": ""
    },
    {
      "id": "E3",
      "kind": "diff-and-tests",
      "locator": "git diff b13e5e7..864d212 -- src tests; tests/{memory-core,tools}/scoped-recall.test.ts",
      "claim": "The only production change is in the two-pool delivery branch: both pools can spend spare characters within their reserved quotas before either borrows item slots. All 21 focused tests passed, including mirrored contention, lending in both directions, and unscoped byte parity.",
      "basis": "observed",
      "uncertainty": "The full suite was not rerun for this repair-only retry."
    }
  ],
  "verification": [
    {"check":"Record binding","method":"SHA-256 of exact prefix bytes and verify-stage validation","outcome":"pass","evidenceIds":["E1"],"reason":"Digest matched the assignment."},
    {"check":"F1 / R-1 reserved-slot backfill","method":"Reran the original E2 comparison through service and MCP","outcome":"pass","evidenceIds":["E2"],"reason":"Both foreign slots remained filled without exceeding the character budget."},
    {"check":"Repair-diff regressions","method":"Inspected the production diff and ran both focused test files","outcome":"pass","evidenceIds":["E2","E3"],"reason":"Ordering, slot lending, delivered measurements, and unscoped parity held."}
  ],
  "risks": [],
  "openQuestions": [],
  "nextAction": "Root → archive-stage validation",
  "review": {
    "kind": "final-verification",
    "verdict": "PASS",
    "reviewedRecord": ".thoth/changes/cross-project-recall.md",
    "reviewedRecordSha256": "dad22e786a033243a0dffce3d12e64686859c9033aefec2bc4971f5fffcad139"
  }
}
```

After PASS, root pastes the Oracle's unchanged final-verification envelope here.

- S-1: PASS | pnpm vitest run tests/memory-core (incl. scoped-recall, scoped-recall-latency) | independent pools, quotas with reserved-slot second pass, labels, unscoped snapshot parity; all-scope p95 21.68 ms < 250 ms (b94ed4f, 8d8ca2d)
- S-2: PASS | pnpm vitest run tests/tools tests/integration | closed scope schema, exact-label envelope sizing, correlation bound, no telemetry on rejection; budgets MCP 11,726 / Pi 6,653 / OpenCode 9,077 (735e9fa)
- S-3: PASS | packaging + Pi budget tests; pnpm run integration:verify | five identical SKILL.md copies matching distribution lock; Pi guideline 536 chars (81cded6)
- S-4: PASS | pnpm run build; suite excl. packed smoke 1,176 passed / 2 skipped; packed smoke 20/20 with --maxWorkers 1 | README and persistence-retrieval docs (bd377d6)
- Source: .thoth/specs/tools/spec.md | sha256:4a696eeeef6f8c255890cd6d9b259ac567bf6899569ce19af34ad79f5655f980
- Source: .thoth/specs/harness-integration/spec.md | sha256:e785e13194b189dd503d430c916c48c84beeb6c2b983b4e095b784252927b70c
- Source: .thoth/specs/retrieval/spec.md | sha256:37d95a2a3460bb505a97806501069891a3c30c8919527aa10347cda4bf5fc595

Set Archive to `READY` after recording the final PASS and evidence for every S-n.

**Archive**: READY
