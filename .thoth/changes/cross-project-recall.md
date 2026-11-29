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

## Specs

### Intent

An agent can explicitly recall memories from named other projects or from all projects, with every cross-project result labeled by its canonical source project, the current project ranked first without crowding out foreign results, and the default single-project recall unchanged; shared guidance tells agents when to search beyond the current project and to treat foreign results as reference only.

### Non-goals

- Cross-project save hardening or caller-project attribution (deferred).
- Cross-project `mem_context`, recovery, briefing, timeline or summaries; `mem_get` stays as is (already ID-global).
- Per-project visibility/opt-out controls, ACLs, semantic or network retrieval.
- New MCP tools (the six tool names stay).

### Acceptance

- S-1: `MemoryService.recall` accepts an optional scope: omitted (current group only, byte-identical results to today), `{ projects: string[] }` (1 to 10 keys; current group plus each named key's canonical group, deduplicated; unknown named keys skipped with a `project_not_found:<key>` warning) or `'all'` (every canonical project). Exact ID/topic, FTS and cohort lanes apply the expanded scope. When the scope adds foreign groups, current-group items fill at most ceil(limit/2) positions first, foreign items fill the rest by existing rank order, and unused positions on either side are filled by the other; each item of a scoped call carries `project: { key, name }` of its canonical project; unscoped calls carry no project field. Unrelated projects never appear in unscoped results. `scope: 'all'` recall on a file-backed fixture of 20,000 memories across 50 projects completes in under 250 ms (p95 over repeated runs).
- S-2: The `mem_recall` MCP tool exposes the optional `scope` input (closed schema, validated bounds) and returns the attribution field; MCP, Pi direct and OpenCode native declaration budgets are raised only by the measured growth and re-pinned; the six tool names are unchanged.
- S-3: All five thoth-mem SKILL.md copies (plugin/ and integrations/claude-code, codex, opencode, pi) and the Pi always-on guideline say: default recall is the current project; use `scope.projects` when the user names another project (find its key with `mem_project list`, ask when names are ambiguous); use `scope: 'all'` when a problem looks generic (library, tooling, configuration) and current-project recall found nothing useful; treat cross-project results as reference, not as truth about the current code; copies remain identical.
- S-4: Agent docs (docs/agent/persistence-retrieval.md) and README describe scoped recall; canonical spec deltas are applied at archive.

## Decisions

- `project_key` remains the caller's current project and stays required; `scope` only widens eligibility.
- Attribution uses the canonical project (after merges) key and display name; physical owner IDs are not exposed.
- Ordering is applied before candidate caps and budget truncation so current-first and the foreign half survive truncation.
- Exact topic-key matches in a scoped call span the scope but keep current-group precedence.
- `mem_context` and recovery stay single-project.
- No opt-out: the ledger is local and single-user; `scope: 'all'` covers every stored canonical project.
- Save hardening is a separate future change.

## Risks

- R-1: Scoped recall regresses default single-project behavior or mislabels/misorders results, leaking unrelated projects into unscoped recall or crowding out foreign results (S-1, S-2).
- R-2: `scope: 'all'` FTS queries over the shared UNINDEXED-project FTS table are too slow on large ledgers (S-1).
- R-3: Raised declaration budgets or schema changes break host contracts or pinned budgets for MCP, Pi and OpenCode (S-2).

## Deltas

- `ADDED tools` **mem_recall MUST Support Explicit Cross-Project Scope** — `mem_recall` MUST default to the caller's current project group and MAY accept an explicit `scope` of named project keys (current plus named canonical groups) or `all`; scoped results MUST rank current-group items first within at most half of the limit, label every item with its canonical project key and name, skip unknown named keys with a warning, and leave unscoped results unchanged.
  - GIVEN memories in the current project and in an unrelated project; WHEN `mem_recall` runs without scope and then with `scope: "all"`; THEN the unscoped result contains only current-project items without project labels and the scoped result contains labeled items from both projects with current items first.
- `ADDED harness-integration` **Shared Skills MUST Guide Explicit Cross-Project Recall** — Shared thoth-mem skills and the Pi guideline MUST keep current-project recall as the default, direct agents to named-project scope when the user names a project and to `all` scope when a generic problem is not solved by current-project recall, and MUST state that cross-project results are reference rather than truth about the current code.
  - GIVEN the packaged skills; WHEN their recall guidance is inspected; THEN every copy states the default, the named and all scopes with their triggers, and the reference-only caution identically.

## Plan

Approach: extend recall scope resolution in the service (reuse projectReadScope/projectGroupIds to build the union of canonical groups; `all` drops the project predicate), apply current-first half-cap ordering before caps/truncation, add canonical project attribution for scoped calls; then expose `scope` in the MCP schema with re-pinned declaration budgets; then update shared guidance; then docs. TDD per unit, then `simplify`. Broader checks: `pnpm run build`, suite excluding the two packed smoke files, and the packed smoke tests separately.

- [ ] S-1: Service-level scoped recall with ordering, attribution and performance
  - Outcome: `recall` supports omitted / `{projects}` / `'all'` scope per S-1 with tests and a timing check
  - Known entrypoints: src/memory-core/service.ts (recall ~854-1029), src/memory-core/sqlite/ledger.ts (projectReadScope, projectGroupIds, resolveProjectIdentityKey), src/memory-core/sqlite/fts.ts, src/memory-core/retrieval/**, src/memory-core/contracts.ts (RecallItem, RecallInput), tests/memory-core/retrieval.test.ts, tests/memory-core/project-group.test.ts
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; SQLite C:\DEV\Proyectos\Webstorm\thoth-mem\.agents\skills\sqlite\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md
  - Inputs: exploration evidence and user decisions in Log
  - Dependencies: none
  - Output: scope-aware recall, ordering, attribution, tests (unscoped byte-identical to baseline, named dedup incl. merged groups, unknown named key warning, all scope, half-cap ordering with truncation, exact-topic precedence, unrelated-project isolation in unscoped calls), timing fixture
  - Owner: thoth-worker
  - Writes: src/memory-core/service.ts, src/memory-core/sqlite/ledger.ts, src/memory-core/sqlite/fts.ts, src/memory-core/retrieval/**, src/memory-core/contracts.ts, tests/memory-core/**
  - Interface boundaries: mem_context/recovery unchanged; RecallItem shape unchanged for unscoped calls; benchmark fixtures (benchmarks/) must stay green
  - Focused check and PASS evidence: `pnpm vitest run tests/memory-core --maxWorkers 3 --testTimeout 40000` passes; `scope: 'all'` p95 under 250 ms on the 20,000-memory / 50-project file-backed fixture; `pnpm run benchmark:fixture` unchanged results
  - Return milestone: memory-core tests green with measured timing
  - Stop / reassessment: all-scope timing cannot meet the budget without an index/schema change
  - Commit: PENDING
- [ ] S-2: MCP `scope` input, attribution output and re-pinned declaration budgets
  - Outcome: closed `scope` schema on `mem_recall`, attribution passthrough, budgets re-pinned to measured values
  - Known entrypoints: src/tools/index.ts (mem_recall ~348-357, schema registration), src/tools/bounded-json.ts, tests/tools/tool-budget.test.ts, tests/tools/mcp.test.ts, tests/integration/pi-tool-budget.test.ts, OpenCode native budget test, src/integration/pi/tool-surface.ts, docs/agent/testing.md (budget notes)
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md
  - Inputs: accepted S-1 service API
  - Dependencies: S-1
  - Output: schema + handler + updated budget pins with the measured growth recorded in the tests
  - Owner: thoth-worker
  - Writes: src/tools/index.ts, tests/tools/**, tests/integration/pi-tool-budget.test.ts, the OpenCode budget test file, docs/agent/testing.md
  - Interface boundaries: six tool names; Pi codemode/deferred exposure; generic MCP schema consumers
  - Focused check and PASS evidence: `pnpm vitest run tests/tools tests/integration --exclude tests/integration/public-marketplace-smoke.test.ts --maxWorkers 3 --testTimeout 40000` passes with new pins
  - Return milestone: tool and integration tests green
  - Stop / reassessment: budget growth exceeds about 300 chars on any host
  - Commit: PENDING
- [ ] S-3: Shared skills and Pi guideline describe explicit cross-project recall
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
  - Commit: PENDING
- [ ] S-4: Agent docs and README describe scoped recall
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
  - Commit: PENDING

## Authorization

Accepted values: Plan review: `OKAY | SKIPPED`; Plan review selection:
`EXPLICIT_REVIEW | EXPLICIT_SKIP | DEFAULT_REVIEW_AFTER_3`; Implementation:
`AUTHORIZED`. Put notes on separate lines below the fields, never on field lines.

**Plan review**: PENDING
**Plan review selection**: PENDING
**Implementation**: PENDING

## Verification

Accepted values: Reviewer: `oracle`; Independent from implementer: `Yes`;
Verdict: `PASS`; Reviewed record SHA-256: 64 lowercase hex characters hashing
exact UTF-8 bytes before the case-sensitive `## Authorization` heading. Use
exactly one SHA field line; put notes on separate lines below the fields.

**Reviewer**: PENDING
**Independent from implementer**: PENDING
**Verdict**: PENDING
**Reviewed record SHA-256**: PENDING

**Oracle envelope**:

```thoth-result
PENDING
```

After PASS, root pastes the Oracle's unchanged final-verification envelope here.

- S-1: PENDING | check | evidence
- S-2: PENDING | check | evidence
- S-3: PENDING | check | evidence
- S-4: PENDING | check | evidence
- Source: .thoth/specs/tools/spec.md | sha256:4a696eeeef6f8c255890cd6d9b259ac567bf6899569ce19af34ad79f5655f980
- Source: .thoth/specs/harness-integration/spec.md | sha256:e785e13194b189dd503d430c916c48c84beeb6c2b983b4e095b784252927b70c

Set Archive to `READY` after recording the final PASS and evidence for every S-n.

**Archive**: PENDING
