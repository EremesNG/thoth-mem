# Change: clone-identity-recovery

**Classification**: substantial
**Scope**: cross-cutting
**Uncertainty**: medium
**Risk**: high

## Log

Quiero explorar la posibilidad de migrar memorias.
- por ejemplo, que un agente trabajando en un proyecto, por ejemplo tu en este, tengas la capacidad de guarda una memoria en otro proyecto.
- la posibilidad de buscar en las memorias de manera global, quizá en otro proyecto se resolvió un bug o algo similar, no solo estar encerrados en la memoria del proyecto actual
- Si renombro una carpeta y quizá también se renombra el repositorio git, que las memorias se migren al nuevo nombre o nuevo git

Que tanto de esto ya cubrimos y como podemos atacar lo que no?

Follow-up (verbatim): "Justamente estaba pensando en clones, borré el proyecto y luego más adelante hice un clone de nuevo, es otra ruta porque ahora el clone lo hice en otro path y utro UUID por lo que me dices. En ese escenario yo esperaría tener las memorias de antes."

- Exploration 1: folder rename and remote change already keep `git:<uuid>` (marker in `<git-common-dir>/thoth-mem.project-id`); a fresh clone gets a new UUID and loses access; no merge/re-key/alias CLI; `project rename` is display-only.
- Research: Engram namespaces by repo name (re-clone works, forks/same-name collide); claude-mem has `project merge` with dry-run and provenance; root commit alone conflates forks and shallow clones; normalized remote with host + full owner/repo distinguishes ordinary forks offline; forge API IDs need network.
- User decisions: automatic adoption only when the remote matches exactly one project; concurrent clones of the same remote share memory like worktrees; this change covers identity + merge, cross-project search is a later separate change.
- Exploration 2: identity resolves before persistence; OpenCode/Pi resolvers have no DB handle and send key/name only over MCP; `project_aliases` is `PRIMARY KEY(alias_key)`, `CHECK(alias_kind='path')`; evidence/memory ownership/summaries/observations have immutability triggers; session IDs derive from project ID and recovery recomputes them; current-topic, session, save/lifecycle/observation receipts are unique per project; `ensureBackup` exists privately in migrations; FTS is trigger-maintained with unindexed `project_id`.
- Plan review round 1 (Oracle, REJECT, valid verdict): (1) no exact Git-key binding representation and a `projects` column would break positional inserts (ledger, importer, fixtures); (2) binding returns the target key, but native recovery validates the local dispatch key and a session ID derived from the returned project ID, and the native-only admission boundary is undefined; (3) group writes lacked group-wide topic selection, cross-owner receipt replay/conflict rules, and group-aware observation views. Caution: R-2 needed a concrete fixture and deadline. Repaired: separate `project_key_bindings` and `project_merges` tables (no `projects` arity change), dispatch-key echo with canonical-owned sessions, native-only fingerprint admission, group-wide topic and receipt rules, observation view ownership, measured R-2 budget.
- Plan review round 2 (Oracle, REJECT after one format-only repair): (1) native admission must not rely on the client-reported name used for attribution; (2) `(event_key, payload)` does not identify an original receipt and drops session scope; (3) a 1.5–5 s pending migration can abort OpenCode's first enrollment (1,500 ms deadline). Repaired: admission gated on owned launch metadata plus matching harness; receipt replay keeps each receipt type's non-project identity and session check, returns the single original or fails closed; first-session binding guaranteed on a current schema, with a timed-out first enrollment leaving no partial state and binding on the next start, and `thoth-mem migrate` documented as the upgrade step.
- Plan review round 3 (Oracle, REJECT): a host timeout after dispatch does not prove the child did not commit a binding, and a later start binds only if a matching observed project exists and the clone holds no data. After three consecutive REJECT rounds the user chose (verbatim option): "Corregir S-5 con los dos casos de corte y el reintento condicional". Repaired: S-5 distinguishes pre-dispatch timeout (zero writes) from post-dispatch timeout (atomic outcome, no partial state, idempotent retry), and retry binding is conditional on eligibility.
- Implementation: units S-1..S-7 committed (eb2682f, 9454805, 36c1f74, 7b6bf57, 14dd8a7, 561bf46, c4b441f).
- Final verification round 1 (fresh Oracle, FAIL, valid verdict, digest match). Open outcomes: (F1, R-5/S-3/S-5) a same-path re-clone hits the path-alias collision in ensureProject before fingerprint matching; binding must be allowed when the unique eligible candidate owns the colliding alias, still rejecting aliases owned by another project. (F2, R-3/S-6) legacy import collision detection and verification (src/memory-core/import/writer.ts, import/verify.ts) use physical project IDs, so an import into a merged target can publish a second current topic winner or reject legitimate merge supersessions. (F3, R-5/S-6) a merged historical session cannot derive its missing or stale recovery summary, so an interrupted pre-merge session yields an empty next-session briefing; materialize it before linking the merge without rewriting ownership.
- Round 1 repairs: F1 e10fcac, F2 cdc0f8d, F3 f1490ff. Root checks: build OK; suite excluding the two packed smoke files 1,146 passed / 2 skipped.
- Final verification round 2 (same Oracle, FAIL, valid, digest match): F1-F3 counterexamples pass. Open outcomes: (G1, R-4/S-3) on the deferred alias branch a later Git-owned alias discards an earlier exact path-key match and bindAliases checks alias rows only, so a fingerprint bind can redirect an unrelated data-holding project's exact `path:` key; every existing selector (aliases and exact path keys) must resolve to the candidate or the bind rolls back. (G2, R-3/S-6) import verification's merge-lineage exception accepts a peer already invalidated before the merge, certifying an orphan supersession; require the peer to have been current at the merge boundary.
- Round 2 repairs: G1 b0ca8cb, G2 2aeb55b. Root checks: build OK; suite excluding the two packed smoke files 1,151 passed / 2 skipped.
- Final verification round 3 (same Oracle, FAIL, valid, digest match): G1 resolved; G2 rejects a legitimate same-millisecond post-merge retraction (millisecond timestamps cannot order merge vs. retraction). Third consecutive FAIL; user chose (verbatim option): "Ajustar S-6: el importador rechaza proyectos que formen parte de una fusión". S-6 amended: legacy import refuses merge-group targets with zero writes; merge-lineage verification exceptions become unnecessary.
- Amendment implemented: e4f2897 (import refuses merged targets; F2/G2 merge-group import logic removed) plus a docs note. Root checks: build OK; suite excluding the two packed smoke files 1,152 passed / 2 skipped.
- Final verification round 4 (same Oracle, FAIL, valid, digest match): amended refusal holds, but plan/apply refusal opens the live WAL target and leaves new -wal/-shm sidecars (no ledger rows). User chose (verbatim option): "Corregir: comprobar sobre una copia privada antes de abrir la base real".
- Round 4 repair: 39317af (merged-target refusal decided from a verified private target snapshot before opening the live target; transactional recheck retained). Known pre-existing limitation outside this change: reading a WAL-format legacy source can create sidecars beside that source. Root checks: build OK; suite excluding the two packed smoke files 1,153 passed / 2 skipped.

## Specs

### Intent

A fresh clone of a previously known repository, at any path, recovers that repository's memories automatically when its normalized remote identifies exactly one known project, without mixing forks or unrelated repositories; and the user can explicitly merge two existing projects with a previewable, backed-up, provenance-preserving operation.

### Non-goals

- Cross-project or global search, and cross-project save hardening (separate later change).
- Network/forge API lookups, basename or display-name matching, or automatic merging of projects that both hold data.
- Rewriting immutable evidence, memories, summaries, observations, or session IDs.
- Generic (non-native) MCP connections gaining adoption; they keep copying the verified key.
- Non-Git `path:` projects gaining automatic recovery (covered only by manual merge).

### Acceptance

- S-1: The local identity resolver additionally reports offline fingerprints for Git checkouts: the `origin` remote normalized to `host/owner/repo` (SSH, scp-like and HTTPS spellings, trailing `.git`, credentials, port-less default, and host case are equivalent; path case is preserved) and the root commit set from `git rev-list --max-parents=0 HEAD`; missing remote or commits yield no fingerprint and no error; the UUID marker behavior and `git:<uuid>` key are unchanged.
- S-2: A schema migration adds three new tables without changing existing tables or backfilling: `project_fingerprints` (non-authoritative observations; one fingerprint may be observed by several projects; never an exact-key lookup), `project_key_bindings` (unique exact `git:` key → canonical project, kind `fingerprint` or `merge`, separate from path aliases), and `project_merges` (source project → target project); the migration including its backup and verification completes on a file-backed fixture of 100,000 evidence rows and 20,000 memories within 5 s, and is a no-op on a current database.
- S-3: When a native caller presents an unknown Git key (or a known key whose project holds no evidence or memories) with a remote fingerprint observed by exactly one canonical project whose root commits are not disjoint from the caller's, the key is bound to that project in `project_key_bindings` in the same transaction; subsequent save, lifecycle, recall, context, project, observation and session calls with the new key read and write the existing project; responses and recovery headers echo the caller's dispatch key while sessions are owned and ID-derived from the canonical project; a second concurrent clone of the same remote binds to the same project; the cold indexed adoption lookup on the S-2 fixture takes under 50 ms.
- S-4: No adoption occurs when zero or several canonical projects match the remote, when both sides have root commits and they are disjoint, when the remote differs only by owner/path (fork), or when the caller's project already holds data; a new project is created as today, and ambiguous or data-holding matches are recorded as read-only merge candidates listable via `thoth-mem project candidates [--json]`.
- S-5: Native integrations (lifecycle CLI path used by Codex/Claude Code adapters, OpenCode plugin, Pi extension) deliver fingerprints to the ledger at session start so that the first native session of a fresh clone recovers a prior memory of the bound project and passes native recovery validation (dispatch key, header, session ID); fingerprints are admitted only on connections launched through the owned native launch path (launcher-set host marker, never the client-reported name) whose harness matches the root session pair, and any other call carrying fingerprints, including a generic connection that claims a native client name, is refused without recording a fingerprint or binding; the first-session guarantee applies when the schema is current; with a pending migration, a first enrollment that times out before dispatch writes nothing, one that times out after dispatch leaves either the complete committed outcome or nothing (never partial state), and a retried native start is idempotent and binds only if a matching observed project exists and the clone's project still holds no data; the six MCP tool names are unchanged and any added input is optional.
- S-6: `thoth-mem project merge --from <selector> --into <selector> [--dry-run] [--json]` previews counts and current-topic collisions without writing; apply creates a verified backup first, then logically merges in one transaction: the source becomes merged into the target (rows keep their original `project_id`), the source key and aliases resolve to the target, recall/context/project/observation views of the target include the source's records, new writes and new sessions land in the target, and each colliding current topic keeps the newest current and supersedes the older with provenance; after merge, every save or promotion selects and supersedes the current topic winner across the whole group in its transaction (at most one current per topic per group), and receipt replay searches the group using each receipt type's full non-project identity (save: event key plus the existing payload and session checks; lifecycle: harness, root session, event key, operation; observation: operation, event key): exactly one matching original whose session check passes returns that original's IDs, no match writes normally in the target, and several matches, a payload mismatch or a session mismatch fail closed with zero writes; self, unknown, cyclic, and already-merged selections fail closed without writes; legacy import (`thoth-mem import-legacy`) refuses, with zero writes, any plan whose target project belongs to a merge group (as source or target).
- S-7: Canonical specs and agent docs describe fingerprint adoption, candidates and merge, replacing the previous prohibition on remote-based binding.

## Decisions

- Adoption happens ledger-side by binding the clone's new `git:<uuid>` to the existing project in a dedicated `project_key_bindings` table, not by rewriting the clone's marker or widening the path-only `project_aliases` table: adapters stay free of SQLite, the marker race guard is untouched, path collision handling is unchanged, and each clone keeps its own local UUID (existing scenario "each receives a different local UUID" still holds).
- Merge is logical (`project_merges` linkage plus project-group reads), not a physical `project_id` rewrite, because ownership columns are immutable by trigger and session IDs are derived from project IDs. No column is added to `projects`, so positional inserts in the ledger, importer and fixtures stay valid.
- Identity echo: tool responses and recovery headers return the caller's dispatch key; the canonical project owns new sessions and derives their IDs, so native recovery validation (dispatch key == header key; session ID derived from returned project ID) keeps passing. Pre-merge source sessions stay historical and are read via the group; resuming the same root session after merge opens a new canonical-owned session.
- Native-only admission: fingerprints are honored only on connections started by the owned native launchers (OpenCode plugin and Pi extension child launch, lifecycle CLI) that carry the launcher-set host marker, with a harness equal to the root session pair's harness; the client-reported name stays attribution-only and never admits fingerprints.
- Group write rules: topic winner selection and supersession span the group; receipts are written under the canonical project; replay keeps each receipt type's non-project identity and the original session check, returns the unique original, and fails closed on ambiguity or mismatch.
- R-2 budget: the migration is DDL-only (three empty tables, no backfill) and meets the 5 s Pi startup budget on the S-2 fixture. OpenCode's 1,500 ms first-call deadline includes child startup and pending migrations, so the first-session guarantee is scoped to a current schema; after upgrading, `thoth-mem migrate` is the documented prerequisite, and a timed-out first enrollment is safe: before dispatch nothing is written; after dispatch the child's transaction is atomic (a host timeout is not a rollback acknowledgement), and a retried start is idempotent and binds only while the clone remains eligible.
- A separate `project link` command is folded into `project merge`: merging an empty source is the link case.
- Fingerprints are offline only (remote + root commits); the root commit is a contradiction check, never sufficient alone.
- Concurrent clones of one remote share a project (user decision), like linked worktrees.
- Candidates are computed from persisted fingerprints on demand; no background job or notification.

## Risks

- R-1: A wrong automatic adoption mixes memories of distinct repositories (forks, reused or mirrored remotes), exposing one project's memories in another (S-3, S-4).
- R-2: The migration or adoption lookup runs too long on a real database and blocks host startup timeouts, as happened with revision 11 (S-2, S-3).
- R-5: Bound or merged keys break native recovery validation or session ownership, so a fresh clone or resumed session loses recovery context or fails closed (S-3, S-5).
- R-3: Merge breaks ledger invariants: immutability triggers, recovery session-ID validation, receipt idempotency, current-topic uniqueness, or leaves a partial state without a usable backup (S-6).
- R-4: Project-group resolution regresses exact single-project scoping, leaking records of unrelated projects into recall/context/project views or writes (S-3, S-6).

## Deltas

- `MODIFIED store` **Save Paths MUST Use One Explicit Identity Contract** — All save, lifecycle, recall, context, project, and session paths MUST resolve canonical keys, exact aliases and merged projects deterministically to one canonical project, prefer an alias binding over a superseded path-key row, adopt at most one deterministic existing path project for a newly resolved Git UUID, bind a native Git key by remote fingerprint only under the unique-match rule, and MUST NOT perform fuzzy, basename, display-name, branch, network, or automatic duplicate-content merging.
  - GIVEN two independent clones of the same remote with one known project; WHEN the second clone's native session starts with a matching unique remote fingerprint; THEN its new key resolves to the known project while its local UUID marker stays distinct.
- `MODIFIED store` **Git Repositories MUST Use One Stable Local Project Identity** — The system MUST publish one fully written UUID marker atomically without replacing an existing marker in the verified Git common directory, make concurrent losers reread the complete winner, ignore crash-left unpublished temporary files, use `git:<uuid>` as the opaque canonical key for every worktree, preserve it across directory moves/renames, and give each independent clone its own local UUID, whose binding to an existing project is governed only by the fingerprint unique-match rule; malformed or unavailable marker state MUST fail closed without a path fallback.
  - GIVEN two independent clones of the same remote; WHEN each resolves identity; THEN each receives a different local UUID marker.
- `ADDED store` **Git Fingerprints MUST Bind Fresh Clones Only on a Unique Match** — The system MUST record normalized remote and root-commit fingerprints as non-authoritative observations and MUST bind an unknown or data-free native Git key to an existing project only when exactly one canonical project shares its remote and their root commits are not disjoint; otherwise it MUST create or keep a separate project and expose the match as a read-only merge candidate.
  - GIVEN a fork whose remote differs by owner from a known project; WHEN its native session starts; THEN a separate project is created and no memories of the known project are visible.
- `ADDED store` **Project Merges MUST Be Logical, Previewable, and Backed Up** — An explicit merge MUST preview without writing, create a verified backup before applying, link the source into the target without rewriting immutable rows, resolve the source key and aliases to the target, include source records in target reads, supersede the older side of each current-topic collision with provenance, and fail closed on self, unknown, cyclic, or already-merged selections; legacy import MUST refuse targets that belong to a merge group.
  - GIVEN projects A and B both holding a current memory on topic `t`; WHEN `project merge --from A --into B` applies; THEN recall under B returns the newer `t` as current, the older as superseded, and A's key resolves to B.
- `ADDED harness-integration` **Bound Project Keys MUST Preserve Native Recovery Identity** — When a native dispatch key is bound or merged into another project, recovery and tool responses MUST echo the dispatch key, new sessions MUST be owned by and derive their IDs from the canonical project, and native validation MUST accept that pairing while still rejecting mismatched keys.
  - GIVEN a fresh clone whose key was bound to a known project; WHEN its first native Pi or OpenCode session starts; THEN the recovery block shows the clone's key, passes validation, and includes a prior memory of the known project.
- `ADDED cli` **Project Merge and Candidate Commands MUST Be Explicit** — The CLI MUST expose `project merge --from --into [--dry-run] [--json]` and read-only `project candidates [--json]`, validate selectors like `project rename`, and never merge implicitly.
  - GIVEN a dry-run merge; WHEN it completes; THEN it reports counts and topic collisions and the database is byte-for-byte unchanged.

## Plan

Approach: extend the resolver with pure fingerprint computation; add a migration for three new tables (`project_fingerprints`, `project_key_bindings`, `project_merges`) without touching `projects`; extend `ensureProject` with exact key-binding lookup, the unique-match binding rule and canonical resolution through `project_merges`; switch project-scoped reads (recall, context, project views, observations) from `project_id = ?` to the resolved project group and make topic selection and receipt replay group-wide; echo the dispatch key while canonical projects own sessions; transport fingerprints from native integrations at session start; add merge/candidates service methods and CLI commands reusing an exported `ensureBackup`. Test first per unit (`tdd`), then a behavior-preserving `simplify` pass. Focused seams: `tests/integration/project-identity.test.ts` (temp git repos), `tests/memory-core/project-identity.test.ts`, migration tests, `tests/cli.test.ts`, native plugin tests; broader `pnpm run build` and `pnpm test` per `docs/agent/testing.md`.

- [x] S-1: Resolver emits normalized remote and root-commit fingerprints
  - Outcome: `resolveLocalProjectIdentity` returns `fingerprints` (remote, rootCommits) for Git checkouts without changing key/marker behavior
  - Known entrypoints: src/integration/project-identity.ts, src/memory-core/contracts.ts (ProjectIdentityInput), tests/integration/project-identity.test.ts
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md
  - Inputs: S-1 normalization rules; existing temp-repo test harness
  - Dependencies: none
  - Output: optional `fingerprints` field on ProjectIdentityInput plus normalizer with table-driven tests
  - Owner: thoth-worker
  - Writes: src/integration/project-identity.ts, src/memory-core/contracts.ts, tests/integration/project-identity.test.ts
  - Interface boundaries: existing 20 resolver callers must compile unchanged; no network; no SQLite
  - Focused check and PASS evidence: `pnpm vitest run tests/integration/project-identity.test.ts` passes incl. SSH/HTTPS/scp equivalence, fork owner difference, no-remote, shallow/no-commit cases
  - Return milestone: tests green and diff limited to owned writes
  - Stop / reassessment: git command behavior differs on Windows in a way requiring new process handling
  - Commit: eb2682f
- [x] S-2: Migration adds fingerprint observations and merge linkage
  - Outcome: new schema revision adding `project_fingerprints` (non-unique, indexed by kind+value), `project_key_bindings` (PRIMARY KEY key, project FK, kind CHECK in fingerprint|merge) and `project_merges` (PRIMARY KEY source, target FK, merged_at), no existing table altered, no backfill, no-op when current
  - Known entrypoints: src/memory-core/sqlite/schema.ts, src/memory-core/sqlite/migrations.ts, migration tests under tests/memory-core/
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; SQLite C:\DEV\Proyectos\Webstorm\thoth-mem\.agents\skills\sqlite\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md
  - Inputs: memory failure/revision-11-migration-timeout and architecture/migration-resilience conventions
  - Dependencies: none
  - Output: migration + schema + tests (fresh, upgrade, idempotent, timing on a seeded large DB)
  - Owner: thoth-worker
  - Writes: src/memory-core/sqlite/schema.ts, src/memory-core/sqlite/migrations.ts, related migration tests
  - Interface boundaries: SQLITE_SCHEMA_REVISION consumers; `thoth-mem migrate` report shape
  - Focused check and PASS evidence: migration test suite passes; existing positional `projects` inserts (ledger, src/memory-core/import/writer.ts, tests/adoption.test.ts fixtures) unchanged and green; a file-backed fixture of 100,000 evidence and 20,000 memories upgrades including backup and verification in under 5 s
  - Return milestone: migration tests green
  - Stop / reassessment: any need to rewrite existing rows or relax an immutability trigger
  - Commit: 9454805
- [x] S-3: Ledger binds fresh clones on a unique fingerprint match and resolves merged projects
  - Outcome: `ensureProject` resolves exact key bindings, persists fingerprints, applies the unique-match rule, follows `project_merges` to the canonical project; recall/context/project/observation reads use the resolved group; responses echo the dispatch key; sessions are owned by the canonical project
  - Known entrypoints: src/memory-core/sqlite/ledger.ts, src/memory-core/service.ts (ensureProject callers, recall/context/project queries, lifecycle rendering ~1094-1132), src/memory-core/observations.ts (listing ~311-334), tests/memory-core/project-identity.test.ts, retrieval tests
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; SQLite C:\DEV\Proyectos\Webstorm\thoth-mem\.agents\skills\sqlite\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md
  - Inputs: accepted S-1 contract and S-2 schema
  - Dependencies: S-1, S-2
  - Output: binding rule, group resolution, dispatch-key echo, tests for adopt (unknown key and already-empty key), concurrent-clone, unrelated control-project isolation in recall/context/observations, path collision handling unchanged, cold adoption lookup under 50 ms on the S-2 fixture
  - Owner: thoth-worker
  - Writes: src/memory-core/sqlite/ledger.ts, src/memory-core/service.ts, src/memory-core/observations.ts, src/memory-core/retrieval/** as needed, tests/memory-core/**
  - Interface boundaries: six MCP tool contracts; recovery session-ID derivation (canonical project ID); path-alias fail-closed behavior
  - Focused check and PASS evidence: `pnpm vitest run tests/memory-core` passes including explicit isolation assertions for unrelated projects
  - Return milestone: memory-core tests green
  - Stop / reassessment: group reads require changing a public tool output shape
  - Commit: 36c1f74
- [x] S-4: Ledger refuses non-unique matches and records merge candidates
  - Outcome: zero/multiple remote matches, disjoint root commits, fork owner differences, and data-holding callers create or keep a separate project and record a read-only candidate
  - Known entrypoints: src/memory-core/sqlite/ledger.ts, src/memory-core/service.ts, tests/memory-core/project-identity.test.ts
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md
  - Inputs: accepted S-3 binding rule
  - Dependencies: S-3
  - Output: refusal rules, candidate query method, negative tests (fork, ambiguous, disjoint, data-holding)
  - Owner: thoth-worker
  - Writes: src/memory-core/sqlite/ledger.ts, src/memory-core/service.ts, tests/memory-core/**
  - Interface boundaries: S-3 binding rule; candidates are read-only and never authority
  - Focused check and PASS evidence: `pnpm vitest run tests/memory-core` passes with each negative case asserting no cross-project visibility
  - Return milestone: memory-core tests green
  - Stop / reassessment: a negative case cannot be distinguished offline
  - Commit: 7b6bf57
- [x] S-5: Native integrations deliver fingerprints at session start
  - Outcome: lifecycle CLI adapters, OpenCode and Pi pass fingerprints through to `ensureProject` on session start (Pi/OpenCode via an optional `mem_session` input); fingerprints admitted only on native connections with a root session pair; native recovery validation accepts the echoed dispatch key with a canonical-owned session ID
  - Known entrypoints: src/cli.ts lifecycle path, src/integration/adapters/index.ts, src/integration/opencode/lifecycle.ts, src/integration/pi/lifecycle.ts, src/integration/pi/index.ts, src/integration/recovery.ts (validation ~50-67), src/server.ts (native/generic connection distinction ~20-24,42-47), src/integration/mcp-child-client.ts (launcher host marker ~61-64), src/integration/pi/mcp-client.ts, src/tools/index.ts (mem_session ~307-309,376), native plugin tests
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md
  - Inputs: accepted S-1 and S-3
  - Dependencies: S-1, S-3
  - Output: transport and admission changes; Pi and OpenCode first-start tests in a fresh clone on a current schema that deliver an actual prior memory of the bound project and pass recovery validation; mismatched-key refusal test; generic connection with fingerprints, including one reporting a native client name, refused with no fingerprint or binding recorded; OpenCode cold child with a pending file-backed migration: timeout before dispatch leaves zero writes; timeout after dispatch leaves the complete outcome or nothing, never partial state; a retry after migration with an observed matching project and a still-eligible clone binds exactly once and an ineligible clone is not bound
  - Owner: thoth-worker
  - Writes: listed integration files, src/server.ts, src/tools/index.ts, tests/integration/**, tests/tools/** (tool budget tests updated if schema grows)
  - Interface boundaries: tool-declaration token budget tests; integrations/ bundles
  - Focused check and PASS evidence: `pnpm vitest run tests/integration tests/tools` passes; tool budget tests within limits
  - Return milestone: integration tests green
  - Stop / reassessment: a host cannot deliver fingerprints without breaking its token budget
  - Commit: 14dd8a7
- [x] S-6: Project merge and candidates service plus CLI
  - Outcome: `project merge` (dry-run/apply with backup, logical link, topic collision supersession, fail-closed selections) and `project candidates`
  - Known entrypoints: src/cli.ts (project commands), src/memory-core/service.ts, src/memory-core/sqlite/migrations.ts (ensureBackup export), tests/cli.test.ts
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; SQLite C:\DEV\Proyectos\Webstorm\thoth-mem\.agents\skills\sqlite\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md
  - Inputs: accepted S-2 and S-3
  - Dependencies: S-2, S-3, S-4
  - Output: commands (including `project candidates` over the S-4 query), merge binding of source keys in `project_key_bindings` (kind merge), group-wide topic winner selection for saves and promotions, group receipt replay preserving each receipt type's non-project identity and session check, tests: dry-run unchanged DB, apply with backup, pre-merge collisions, source-winning topic followed by a target write (one current), a single matching original replay returning its original IDs, ambiguous replay (same key and payload in both owners) and wrong-session replay each failing closed with zero writes, mismatched payload conflict, resumed root session after merge passes recovery, observation visibility with an unrelated control project, self/unknown/cyclic/already-merged failures
  - Owner: thoth-worker
  - Writes: src/cli.ts, src/memory-core/service.ts, src/memory-core/sqlite/migrations.ts, tests/cli.test.ts, tests/memory-core/**
  - Interface boundaries: existing `project rename` selector validation; immutability triggers; S-3 group resolution; save/promotion paths in service.ts (~444-475, 580-585, 643-653)
  - Focused check and PASS evidence: `pnpm vitest run tests/cli.test.ts tests/memory-core tests/integration/recovery.test.ts` passes
  - Return milestone: merge tests green
  - Stop / reassessment: collision resolution requires mutating an immutable column
  - Commit: 561bf46
- [x] S-7: Specs and agent docs reflect adoption, candidates and merge
  - Outcome: docs/agent/persistence-retrieval.md and README/CLI help updated, including `thoth-mem migrate` as the post-upgrade prerequisite for first-session clone binding; canonical spec deltas applied at archive
  - Known entrypoints: docs/agent/persistence-retrieval.md, README.md, src/cli.ts help text
  - SKILLS: none
  - Inputs: accepted S-3, S-5, S-6
  - Dependencies: S-3, S-5, S-6
  - Output: documentation updates
  - Owner: thoth-worker
  - Writes: docs/agent/persistence-retrieval.md, README.md
  - Interface boundaries: packaging contract tests reading .thoth/specs
  - Focused check and PASS evidence: `pnpm run build` and `pnpm test` pass
  - Return milestone: full suite green
  - Stop / reassessment: packaging contract tests require spec changes before archive
  - Commit: c4b441f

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
**Reviewed record SHA-256**: bc268380d7cb0befa31d21b25a8f5d23764c3083c5b92dcb82b3ff3ebf802094

**Oracle envelope**:

```thoth-result
{
  "schemaVersion": 1,
  "role": "oracle",
  "status": "complete",
  "conclusion": "PASS. The round-4 counterexample is resolved: fresh planning and stale-plan apply refused merged targets without creating sidecars or changing any target-directory file. No blocking regression was found in the repair diff.",
  "evidence": [
    {
      "id": "E1",
      "kind": "record-binding",
      "locator": "clone-identity-recovery at 7da5376d06e7e7389483315231373a9baa2feb38",
      "claim": "The worktree was clean. SHA-256 of the 33,856 bytes before ## Authorization matched the assigned digest.",
      "basis": "observed",
      "uncertainty": ""
    },
    {
      "id": "E2",
      "kind": "independent-counterexample-rerun",
      "locator": "Closed WAL target; merge source, merge target, bound Git key, and bound clone's path alias",
      "claim": "Each selector was tested with both fresh planning and stale-plan apply. All eight calls returned PLAN_INVALID. Target filenames and every file's SHA-256 matched the pre-call snapshot; no WAL or SHM appeared.",
      "basis": "observed",
      "uncertainty": "The legacy source was outside the target directory; source-side WAL behavior was not assessed."
    },
    {
      "id": "E3",
      "kind": "focused-tests",
      "locator": "tests/memory-core/import-merge.test.ts; tests/memory-core/importer.test.ts; tests/cli/import-legacy.test.ts",
      "claim": "All 74 tests passed, including a committed merge visible only in the WAL, replay refusal, publication recheck, and successful unmerged imports.",
      "basis": "observed",
      "uncertainty": "The full suite was not independently rerun."
    }
  ],
  "verification": [
    {"check":"Record binding","method":"Hash exact record prefix","outcome":"pass","evidenceIds":["E1"],"reason":"Digest matched."},
    {"check":"Amended S-6 zero-write refusal","method":"Compare target-directory names and hashes without opening SQLite before measurement","outcome":"pass","evidenceIds":["E2"],"reason":"All eight refusals left the closed target byte-identical."},
    {"check":"Snapshot repair regressions","method":"Inspect repair diff and run three focused importer suites","outcome":"pass","evidenceIds":["E3"],"reason":"The snapshot saw WAL-resident merge state without changing live sidecars; admitted imports retained their publication checks."}
  ],
  "risks": [],
  "openQuestions": [],
  "nextAction": "Root → validate gate result and complete archive checks.",
  "review": {
    "kind": "final-verification",
    "verdict": "PASS",
    "reviewedRecord": ".thoth/changes/clone-identity-recovery.md",
    "reviewedRecordSha256": "bc268380d7cb0befa31d21b25a8f5d23764c3083c5b92dcb82b3ff3ebf802094"
  }
}
```

After PASS, root pastes the Oracle's unchanged final-verification envelope here.

- S-1: PASS | pnpm vitest run tests/integration/project-identity.test.ts | 32/32 incl. SSH/HTTPS/scp equivalence, fork owner, no-remote, shallow/multi-root (eb2682f)
- S-2: PASS | pnpm vitest run tests/memory-core/schema-migration.test.ts | 74/74; 100k evidence/20k memories upgrade incl. backup 400.8 ms < 5 s (9454805)
- S-3: PASS | tests/memory-core/project-identity + project-group + recovery | adoption, concurrent clone, group isolation, dispatch-key echo; cold lookup 7-16 ms < 50 ms (36c1f74, e10fcac, b0ca8cb)
- S-4: PASS | tests/memory-core/project-identity + project-candidates | fork/ambiguous/disjoint/data-holding refused, read-only candidates (7b6bf57)
- S-5: PASS | pnpm vitest run tests/integration tests/tools | Pi/OpenCode/lifecycle CLI first-start recovery, generic/name-spoof refusal, timeout cases (14dd8a7); packed smoke passed separately
- S-6: PASS | tests/memory-core/project-merge + import-merge + cli | dry-run unchanged, backup, collisions, group writes/replay, summary materialization, merged-target import refusal zero-write (561bf46, f1490ff, e4f2897, 39317af)
- S-7: PASS | pnpm run build; suite excl. packed smoke 1,153 passed / 2 skipped | README and docs/agent updated (c4b441f, d2bf311)
- Source: .thoth/specs/store/spec.md | sha256:771c5490592717a56d0b4b38756586e1d6cbd6064410dd3edaaf12f00b4b1f37
- Source: .thoth/specs/cli/spec.md | sha256:54377715a83c440190c0dd102e4c01972fd6945956e6923ae904060b8e027893
- Source: .thoth/specs/harness-integration/spec.md | sha256:babfeb30a713cc23938170c9aa38c3a80e5bf123ae284286d8cc725f36123785

Set Archive to `READY` after recording the final PASS and evidence for every S-n.

**Archive**: READY
