# Change: project-scope-setup

**Classification**: substantial
**Scope**: coordinated
**Uncertainty**: medium
**Risk**: high

## Log

Verbatim request (Orca dispatch `ctx_1fa6612667dd`, task `task_8b6724f13296`, requester thoth-agents change `project-scope-install`):

> "thoth-mem: add project-scoped `setup` for Claude Code, OpenCode and Pi
>
> Requester: thoth-agents (change `project-scope-install`). This is a requirement, not a design. thoth-mem owns how it is built and must follow its own workflow (its installed SDD process, classification, plan, reviews, tests, versioning and release conventions).
>
> ## Context
>
> thoth-agents is adding `thoth-agents install|update|sync|status --scope=project [--project-root=<absolute path>]` for Claude Code, OpenCode and Pi, so that a project can activate thoth-agents without affecting the user's global setup. Codex stays global-only. Today thoth-agents calls `npx -y "thoth-mem@>=0.7.0" setup <opencode|codex|claude|pi> --json` (with `--plan` for dry-run). thoth-mem currently rejects `--scope`/`--project`, and setup writes user-level host activation plus `${XDG_CONFIG_HOME:-~/.config}/thoth-mem` config and receipts.
>
> ## Requirement
>
> 1. `thoth-mem setup` supports a project scope for `claude`, `opencode` and `pi`, bound to an explicit absolute project root.
> 2. In project scope, setup writes only project-local state under that root: host activation (for example the project's `.claude/settings.json`, `opencode.json(c)` and `.pi/settings.json` via each host's native project mechanisms) plus any provider config and receipts. It must not create or modify any thoth-mem-owned file under the user's global config/home. Host-owned caches (for example Claude's plugin cache or the npm cache) are acceptable.
> 3. Project-scope setup supports a mutation-free plan mode and machine-readable JSON evidence, like today's `--plan`/`--json`. The evidence must state the scope and the resolved project root, so the caller can verify that the scope it requested is the scope that was applied.
> 4. Project scope for `codex` is rejected explicitly, with no mutation.
> 5. User-scope (current) behavior and its JSON contract stay unchanged.
> 6. Recovery/receipts and status/verification for a project-scoped setup work against that same project scope, without falling back to global state.
>
> ## Deliverable (report back via worker_done)
>
> - The released thoth-mem version that provides this, and the exact CLI contract: command, flags, JSON evidence fields (including the scope and root echo) and the Codex rejection behavior.
> - Evidence: the tests that prove project-scope writes stay under the root (with isolated HOME/XDG), and `npm view thoth-mem@<version> version` resolving.
> - If a host cannot support project scope, or the design needs a human decision, ask the coordinator (Orca `ask`) instead of guessing.
>
> ## Constraints
>
> - Edit only the thoth-mem repository (this worktree).
> - Pushing, opening or merging a PR, and publishing to npm require explicit user approval: ask the coordinator before each of those steps, then wait for the reply.
> - Do not modify thoth-agents."

- Coordinator authorized in-process Pi subagents (Explorer/Oracle/Worker/Designer) for this SDD workflow; no Orca workers. Human-owned decisions, push/PR/merge and npm publish go to the coordinator.
- Exploration (repo, base 8a8f953 = 0.8.2): `src/cli.ts:413–448` parses setup (`--plan`, `--json`, `--force-version`, `--data-dir`, `--local-package-root`); truthy `--scope` or literal `--project` exit 2 with `setup supports only global/user native installation; project scope is not supported`. `--json` prints the host result unchanged; shared fields `status, changed, actions, receiptPath, recovered, warnings`; Claude/Codex add `host, strategy, source, version, restartRequired, diagnostics, verification` (`src/setup/native-manager.ts`); OpenCode adds `plugin, opencodeVersion, configPath, skillPath, providerConfigPath` and has no `host` (`src/setup/opencode.ts`); Pi adds `host, source, version, piVersion, verification` (`src/setup/pi.ts`). Provider file and receipts live under `$XDG_CONFIG_HOME/thoth-mem` (else `~/.config/thoth-mem`); OpenCode receipts under `<opencode config dir>/.thoth-mem/`. No runtime discovers a project-local provider file. No standalone setup status/recover command; recovery runs inside mutating setup per host journal. Pi user-scope setup rejects related `Project packages:` records as a conflict. Setup tests: `tests/setup/{plugins,native-managers,native-opencode,pi}.test.ts` with temp homes, injected fake managers; packed verification `scripts/verify-packed-plugins.mjs` runs real Pi with disposable HOME/XDG/agent/npm dirs.
- Exploration (hosts, read-only help/docs): Claude Code 2.1.339 — from the project root, `claude plugin marketplace add <url> --scope project` and `claude plugin install <id> --scope project` write `.claude/settings.json` (`extraKnownMarketplaces`, `enabledPlugins`); no project-dir flag (cwd); marketplace checkout/registry/cache stay host-owned under `~/.claude/plugins/` (redirectable via `CLAUDE_CONFIG_DIR`); `claude plugin list --json` from the root returns records with `id, version, scope, enabled, installPath, projectPath`; uninstall and marketplace remove accept `--scope project`; `install --marketplace` must not be used (declares in user settings). OpenCode 2.4.4 — project config `<root>/opencode.json(c)` or `<root>/.opencode/opencode.json(c)`; `plugins` arrays accumulate across global and project configs (a global plus a project entry loads twice); `opencode plugin add` is global-only, so project setup edits the file. Pi 1.8.0 — `pi install <source> --local --approve` / `pi remove <source> --local --approve` from cwd write `.pi/settings.json` and install npm payloads under `.pi/npm/`; `pi list --approve` prints `User packages:` and `Project packages:`; `--no-approve` hides project packages. Codex 0.167.0 has a repo-marketplace mechanism, but the requirement excludes Codex.
- Coordinator decisions (msg_58b780232547), recorded in Decisions.
- Plan review selected by coordinator (msg_93ff51f53841: Review plan with Oracle; dispatch authorizes implementation after validated OKAY).
- Plan review round 1 (Oracle, REJECT, valid verdict): (1) S-1 granted only option-type edits but must add runtime guards in host bodies, so a project call could run user setup; (2) a non-home root can coincide with or sit inside a protected global directory (e.g. the global OpenCode config dir) or have a linked `.thoth-mem`/host dir that escapes the root; (3) the status-probe predicate omitted `status: "planned"`, so a `user-scope-active` result (also `changed:false`, `actions:[]`) looked current. Repaired: S-1 owns the early host guards with a test that project calls never reach user setup; S-1 adds a physical destination check (protected global dirs + realpath containment of every existing component of each thoth-mem-owned or directly written path) consumed by host units before mutation or recovery, with coincident-root and linked-dir tests; the full predicate is stated in Decisions, S-7 and the delta.
- Plan review round 2 (Oracle, REJECT, valid verdict): predicate repaired. Remaining: (1) the S-1 temporary-guard assertion conflicts with final host behavior and no host unit owned retiring it; (2) a protected global directory located inside the root (e.g. `CLAUDE_CONFIG_DIR=<root>/.claude`) passed both checks although project and user settings are the same file. Repaired: S-1 puts each temporary guard assertion in that host's existing test file and S-3/S-4/S-5 own replacing it; the root is rejected whenever it overlaps any protected global directory in either direction (equal, inside, or containing), by realpath, with an isolated `CLAUDE_CONFIG_DIR=<root>/.claude` zero-mutation case.
- Plan review round 3 (Oracle, REJECT, valid verdict): custody and ownership repairs resolved; remaining: the S-1 focused command did not run the three host test files holding the temporary guard tests. Repaired: the S-1 command now also runs tests/setup/native-opencode.test.ts, pi.test.ts and native-managers.test.ts.
- After three consecutive REJECTs the coordinator was asked (Continue recommended / Accept risk / amend / split); it stopped without answering and delegated the choice to root (msg_7aef18501609). Root chose Continue: one more same-gate round on the round-3 repair.
- The user's explicit answer arrived later (msg_c76e2b9253c3): Continue, then implement on OKAY.
- Plan review round 4 (Oracle, OKAY, valid verdict): guard-test selection resolved; no regressions.
- S-1 done (cff54b9): src/setup/scope.ts (SetupScope, resolveSetupScope, protectedGlobalDirectories, projectStatePaths, assertPhysicallyContained, ensureProjectGitignore, userScopeActiveResult, decorateProjectResult); CLI `--scope`/`--project-root`; backups at `<root>/.thoth-mem/receipts/backups`; 118 focused tests.
- S-3 done (7107d68): OpenCode project scope; project results carry `skillPath: null`, `providerConfigPath: null`; project receipt schema 2 adds scope/projectRoot.
- S-4 done (f4f4790): Pi project scope; all Pi children cwd=root; `--local --approve`; `.pi/settings.json` restored through Pi remove/install, not bytes.
- S-5 done (e36f90e): Claude project scope; scoped `plugin enable --scope project` (local `claude plugin enable --help` 2.1.339 lists `-s, --scope`). Root check: build OK, `tests/setup` 10 files / 167 tests passed.
- Real-host Claude check (coordinator-approved msg_cdc57b443ac6; Claude Code 2.1.339; HOME/USERPROFILE/CLAUDE_CONFIG_DIR/XDG_CONFIG_HOME in a temp dir, disposable projects, deleted afterwards): plan listed the actions with exit 0; setup `complete` with scope/projectRoot; project `.claude/settings.json` was exactly `{extraKnownMarketplaces:{"thoth-plugins":{source:{source:"git",url:"https://github.com/EremesNG/thoth-plugins.git"}}},enabledPlugins:{"thoth-mem@thoth-plugins":true}}` (matches the fake assumption); project files only `.claude/settings.json`, `.thoth-mem/.gitignore`, `.thoth-mem/receipts/claude.json`; rerun `changed:false`, probe `planned`/`actions:[]`; `claude plugin list --json` record scope project, projectPath = root, installPath in the temp Claude cache; temp home held only Claude-owned state (no thoth-mem config); after a real user-scope install, a second project's plan and text runs returned `user-scope-active`, exit 1, project dir untouched; real `~/.claude/plugins` registry mtimes unchanged.
- S-2/S-6/S-7 done (07bf94f): tests/setup/project-scope-cli.test.ts drives built dist/index.js with fake claude/pi/opencode executables (Windows launcher compiled with csc; POSIX sh shims), 27 cases. Root checks: Windows `tests/setup` 11 files / 194 passed; Linux (WSL Ubuntu, Node 22.22.1, fresh clone of 07bf94f, frozen install) `tests/setup` 11 files / 194 passed.
- S-8 done (c93203d): packed verifier Pi project lane (real Pi, loopback registry): complete, rerun changed=false, probe current, `.pi/settings.json` entry `npm:thoth-mem@0.8.2`, package under `<proj>/.pi/npm/node_modules/thoth-mem`, state only under `<proj>/.thoth-mem/`, disposable-home digest and real Pi home unchanged (Pi-created `auth.json`/`models-store.json` excluded and asserted thoth-free); README/native-lifecycle/surfaces updated (root corrected the README Pi-trust wording). Root checks: build OK; `pnpm test` 89 files passed / 1 skipped, 1,385 tests passed / 2 skipped; `pnpm run integration:verify` passed; worker ran `pnpm run integration:smoke` passed (all four hosts).

## Specs

### Intent

`thoth-mem setup claude|opencode|pi --scope=project --project-root=<absolute dir>` activates thoth-mem for one project through each host's native project mechanism, keeps all thoth-mem-owned setup state (receipts, journals, backups) under that root, proves in its JSON which scope and root it applied, offers a read-only plan/status probe, recovers only from that project's own journal, fails closed with a machine-distinguishable `user-scope-active` result when the host already has a user-scope thoth-mem activation, rejects Codex project scope, and leaves user-scope setup byte-identical.

### Non-goals

- Codex project scope (rejected), and any change to user-scope setup behavior, flags or JSON.
- Project-local provider configuration or runtime discovery of it; runtime data-dir resolution is unchanged and never written by project setup.
- A new standalone status/uninstall command; Claude `local` scope (`.claude/settings.local.json`).
- Managing thoth-mem entries in parent-directory OpenCode configs found by OpenCode's upward walk.
- Changes to thoth-agents, the plugin marketplace, MCP tools, lifecycle or memory-core.

### Acceptance

- S-1: CLI contract. `setup <host>` accepts `--scope <user|project>` and `--project-root <dir>` (both also as `--key=value`). Omitted scope or `--scope=user` without `--project-root` runs today's code path and prints byte-identical JSON/text (no new fields). With `--scope=project`: `--project-root` is required and must be absolute, an existing directory, not the user's home directory, and not overlapping any protected global directory (global thoth-mem config dir, OpenCode global config dir, Claude config dir, Pi agent dir, Codex home) in either direction — equal to, inside, or containing it — all compared by realpath; the echoed `projectRoot` is its realpath. Exit 2 with no mutation and no host command for: `codex` with project scope (`setup project scope is not supported for codex; codex supports only user scope`), project scope without/with relative/missing/non-directory/home/protected root, `--project-root` without project scope, unknown scope values, `--data-dir` with project scope, and `--local-package-root` with `claude` project scope. Literal `--project` becomes an unknown option. Every project-scope result (planned, complete, conflict, unsupported, requires-user-action) is the host result plus `host`, `scope: "project"` and `projectRoot`; help text documents the flags.
- S-2: Project state custody. Project-scope receipts, journals and backups live only under `<root>/.thoth-mem/` (`receipts/<host>.json`, `receipts/<host>.in-progress.json`, backups beside them), and the first mutating project setup writes `<root>/.thoth-mem/.gitignore` containing `*` if absent. Project setup never reads-for-recovery, writes, or deletes any thoth-mem-owned file under the user's global config or home (`$XDG_CONFIG_HOME/thoth-mem`, `~/.config/thoth-mem`, OpenCode's global `.thoth-mem/`), never writes provider config, and recovers only from the project journal. Plan mode writes nothing anywhere (including `.thoth-mem/`). Proven per host by tests with isolated HOME/USERPROFILE/XDG_CONFIG_HOME (and host overrides) that hash the whole isolated home before/after (excluding only declared host-owned cache dirs) and assert every thoth-mem write path is under the root.
- S-3: OpenCode project scope. Requires stable OpenCode ≥2.2.6 as today. Manages exactly one thoth-mem entry in `plugins` of `<root>/opencode.json`, else existing `<root>/opencode.jsonc`, else creates `<root>/opencode.json`; same entry forms (exact `thoth-mem@<version>` or verified absolute `--local-package-root` dir), JSONC/unrelated-entry preservation, legacy `plugin` cleanup and atomic replacement as user scope; no Skill copy. A thoth-mem entry in `<root>/.opencode/opencode.json(c)` is a provenance conflict (exit 1, zero mutation). If the global OpenCode config (`OPENCODE_CONFIG_DIR` → `$XDG_CONFIG_HOME/opencode` → `~/.config/opencode`) has a thoth-mem entry in `plugins` or legacy `plugin`, the result is `user-scope-active`. Rerun is `changed=false`; interrupted/failed runs roll back from the project journal preserving unrelated concurrent edits.
- S-4: Pi project scope. Runs Pi with cwd = root: `pi install <npm:thoth-mem@<version>|absolute local root> --local --approve`, `pi remove <source|installed path> --local --approve` for repair/rollback, and `pi list --approve` for inspection/verification; verification requires the exact source under `Project packages:` resolving under `<root>/.pi/` (npm) or the absolute local root, the installed manifest/resources and the bounded load probe. A related thoth-mem record under `User packages:` yields `user-scope-active`. Rerun is `changed=false`; interrupted/failed runs restore only receipt-owned project package/settings state from the project journal, preserving unrelated project and user Pi packages. User-scope Pi setup and its project-package conflict rule are unchanged.
- S-5: Claude Code project scope. Runs Claude with cwd = root: `claude plugin marketplace add https://github.com/EremesNG/thoth-plugins.git --scope project`, `claude plugin install thoth-mem@thoth-plugins --scope project`, enabling only with a project-scoped command (if the help probe shows no project-scoped enable, a disabled project record yields `requires-user-action` instead of an unscoped enable), never `install --marketplace`; rollback removes only state this run introduced and only with `--scope project`. Complete requires the project `.claude/settings.json` to declare `extraKnownMarketplaces.thoth-plugins` with the exact Git source and `enabledPlugins["thoth-mem@thoth-plugins"] === true`, and `claude plugin list --json` to show that id with `scope: "project"`, `enabled: true` and `projectPath` equal to the root. An enabled user-scope `thoth-mem@thoth-plugins` record yields `user-scope-active`; same-name marketplace provenance conflicts fail closed as today. No `runtimeEntry` or provider write.
- S-6: Conflict result. `user-scope-active` is returned in plan and mutating runs before any mutation (including before journal recovery), with JSON `status: "user-scope-active"`, `changed: false`, `actions: []`, `receiptPath: null`, `recovered: false`, `host`, `scope: "project"`, `projectRoot`, and one human-readable warning naming the host; exit code 1; text mode prints the warning. thoth-agents treats it as provider satisfied by the existing global activation; every other failure keeps its existing status/exit.
- S-7: Status probe. `setup <host> --scope=project --project-root=<root> --plan --json` is read-only in this sense: it writes no file anywhere (project, home, global config) and runs no host mutation or package command; the only installed code it may execute is the Pi load check of the exact installed thoth-mem extension, under Node's permission model with filesystem writes, child processes, workers and addons denied (network isolation is not provided, the same trust as the user-scope plan, which imports that extension unrestricted). It inspects only that project's host state and receipts (plus the read-only global-activation check for S-6), and returns `status: "planned"`, `changed: false` and `actions: []` exactly when the project installation and receipt are current with no pending recovery; otherwise it lists the pending actions (including pending recovery of a project journal).
- S-8: Evidence and docs. The packed verifier exercises Pi project scope with the real Pi against a disposable project, HOME, XDG and Pi agent dir (public loopback-registry source), asserting complete, rerun `changed=false`, the project `.pi/settings.json` entry, and unchanged digests of the disposable home and the real Pi home; README, `docs/agent/native-lifecycle.md` and `docs/agent/surfaces.md` document the project-scope contract, the `user-scope-active` result, runtime data-dir behavior and Pi project trust; `.thoth/specs/cli` gains the declared delta at archive.

## Decisions

- Flags: `--scope=user|project` (default user) and `--project-root=<absolute dir>`; root must be absolute, existing, a directory, not the home directory and not overlapping (equal to, inside, or containing) any protected global host/thoth-mem directory; echoed as realpath.
- Physical custody: before any project mutation or recovery, every thoth-mem-owned path and every host file setup writes directly (OpenCode project config) must resolve, through every existing component, to a realpath inside the root realpath; for Claude/Pi, existing `.claude`/`.pi` dirs must also resolve inside the root. Escapes fail closed (exit 1, zero mutation).
- Project scope writes no provider config; `--data-dir` is rejected in project scope; runtime memory data stays in the normal runtime data dir (`THOTH_MEM_DATA_DIR` → existing global provider, read-only → `~/.thoth-mem`) and setup never writes it. `--local-package-root` is allowed for opencode/pi and rejected for claude project scope (Claude local mode needs `runtimeEntry` in the global provider). (Coordinator, msg_58b780232547.)
- When the host already has a user-scope thoth-mem activation, project setup fails closed with zero mutation and the machine-distinguishable `user-scope-active` status naming the host, in plan and mutating runs; exit 1. (Coordinator.)
- Amended S-7 after final-verification round 4 (root decision delegated by the coordinator, msg_8c08f342d2e6): the plan's read-only guarantee is zero filesystem writes and no host mutation/package commands; the Pi load check may execute only the installed thoth-mem extension under Node's write/child-process denial, without network isolation.
- Status probe is project-scope `--plan --json`; current means exactly `status: "planned"`, `changed: false` and `actions: []`, which holds iff the project installation and receipt are current with no pending recovery; `user-scope-active` is distinguished by its status. No new status command. (Coordinator.)
- User-scope JSON stays byte-identical: `scope`/`projectRoot` (and OpenCode `host`) are added only to project-scope results.
- Project state lives under `<root>/.thoth-mem/` with a self-ignoring `.gitignore` (`*`). Host activation files (`.claude/settings.json`, `opencode.json(c)`, `.pi/settings.json`) are left committable.
- Claude uses `project` scope (`.claude/settings.json`), not `local`. Host-owned caches/registries (Claude `~/.claude/plugins/*`, `.pi/npm`, npm cache, Pi trust) are acceptable and are not thoth-mem-owned.
- Versioning: a feature release (minor) is prepared only after final PASS; push, PR, merge and npm publish each need coordinator approval.

## Risks

- R-1: Project-scope setup writes, deletes or recovers thoth-mem-owned state outside the project root (global provider, global receipts/journals, OpenCode global `.thoth-mem/`), or a host command runs without cwd = root or with an unscoped/user-scoped flag and so mutates user-global activation (S-2, S-3, S-4, S-5).
- R-2: User-scope setup regresses: its flag parsing, code path, JSON fields or rejection behavior change (S-1).
- R-3: Recovery/rollback or conflict detection crosses scopes: a project rollback removes a user-scope marketplace/plugin/package, the `user-scope-active` check misses or false-positives, or mutation happens before the conflict is reported (S-4, S-5, S-6).
- R-4: The status probe misreports: plan mutates, or reports current while the project installation/receipt is missing or stale, or reports pending actions when current (S-7).

## Deltas

- `ADDED cli` **Setup MUST Support Isolated Project Scope for Claude Code, OpenCode, and Pi** — `thoth-mem setup <claude|opencode|pi> --scope=project --project-root=<absolute dir>` MUST activate thoth-mem only through the host's native project mechanism under that root, MUST keep every thoth-mem-owned receipt, journal and backup under `<root>/.thoth-mem/` and write no provider configuration or other thoth-mem-owned file in the user's global config or home, MUST add `host`, `scope: "project"` and the realpath `projectRoot` to its JSON result, MUST recover only from that project's journal, MUST return `status: "user-scope-active"` (exit 1, zero mutation) when the host already has a user-scope thoth-mem activation, MUST make `--plan --json` a status probe that writes no file anywhere and runs no host mutation (the Pi load check executes only the installed thoth-mem extension with filesystem writes and child processes denied), returning `status: "planned"`, `changed: false` and empty `actions` exactly when the project installation and receipt are current with no pending recovery, and MUST reject project scope for `codex`, `--data-dir` in project scope, and `--local-package-root` for Claude project scope with exit 2 and no mutation; user-scope setup and its JSON stay unchanged.
  - GIVEN isolated HOME and XDG directories and a project root with no thoth-mem activation in any scope; WHEN `thoth-mem setup pi --scope=project --project-root=<root> --json` runs twice and then `--plan --json` runs; THEN the first run reports `complete` with `scope: "project"` and the root's realpath, the project `.pi/settings.json` lists the exact thoth-mem source, every thoth-mem-owned file written is under `<root>/.thoth-mem/`, the isolated home's thoth-mem config is untouched, the second run reports `changed: false`, and the plan reports `planned` with no actions; `setup codex --scope=project --project-root=<root>` exits 2 without mutation.

## Plan

Approach: introduce a shared setup-scope model (`user` | `project` with resolved root) parsed and validated in the CLI and passed into each host setup function as an explicit option; user scope keeps the exact current code path and result shape. Each host maps project scope to its native project mechanism with cwd = root, a project-local state directory (`<root>/.thoth-mem/receipts/`) replacing the global receipt/journal paths, no provider writes, and a read-only pre-mutation check for user-scope activation that returns the shared `user-scope-active` result. Plan mode reuses each host's inspection to produce empty actions when current. TDD per unit with isolated HOME/XDG and fake managers; whole-home digests prove custody. Then the packed real-Pi project lane and docs. Broader checks: `pnpm run build`, `pnpm test` (excluding nothing; report packed smoke separately with `--maxWorkers 1` if needed), `pnpm run integration:verify`, `pnpm run integration:smoke`.

Units S-3, S-4 and S-5 depend on the accepted S-1 interface and run in parallel on disjoint host files (each also covers S-2/S-6/S-7 for its host in its own tests); the cross-host CLI suite (S-2, S-6, S-7 rows, one assignment) and then S-8 follow them.

- [x] S-1: CLI scope parsing, validation, codex/flag rejection, result decoration, shared project-state paths and conflict result builder
  - Outcome: CLI and shared module implementing S-1, the S-2 path/`.gitignore` helpers, the physical destination check (protected-root rejection and realpath containment helper for host units), and the S-6 result builder; host functions accept a `scope` option and, as their first statement, throw a temporary explicit error for project scope until their unit lands; the temporary guard assertion for each host lives in that host's existing test file and is replaced by the host unit
  - Known entrypoints: src/cli.ts (setup parsing ~413–448, help), src/index.ts, src/setup/transaction.ts, src/setup/{opencode,pi,native-manager}.ts (option types only), tests/setup/plugins.test.ts
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md; vitest C:\DEV\Proyectos\orca\workspaces\thoth-mem\project-scope-setup\.agents\skills\vitest\SKILL.md
  - Inputs: Log exploration, Decisions, S-1/S-2/S-6 text
  - Dependencies: none
  - Output: new src/setup/scope.ts (or equivalent) exporting the scope type, root resolver, project state paths, `.gitignore` writer and `user-scope-active` result builder; CLI wiring; tests
  - Owner: thoth-worker
  - Writes: src/cli.ts, src/setup/scope.ts, option types plus one early project-scope guard at the top of each exported host setup function in src/setup/{opencode,pi,native-manager}.ts, one temporary guard test each in tests/setup/{native-opencode,pi,native-managers}.test.ts (handed off to S-3/S-4/S-5), tests/setup/plugins.test.ts, new tests/setup/scope.test.ts
  - Interface boundaries: user-scope result objects and exit codes unchanged; host functions receive `scope` (default user)
  - Focused check and PASS evidence: `pnpm run build` then `pnpm exec vitest run --config vitest.integration.config.ts tests/setup/plugins.test.ts tests/setup/scope.test.ts tests/setup/native-opencode.test.ts tests/setup/pi.test.ts tests/setup/native-managers.test.ts` pass, including byte-identical user-scope JSON fixtures, every exit-2 rejection with zero host calls, a valid project call to each host reaching the guard without any host command or write, protected-root rejection in both directions (root equal to/inside the isolated global OpenCode config dir, thoth-mem config dir, Claude config dir, Pi agent dir, and a root containing one, including `CLAUDE_CONFIG_DIR=<root>/.claude`, each with zero mutation), and containment-helper cases for a `.thoth-mem` directory junction/symlink pointing outside the root
  - Return milestone: tests green and interface summary returned
  - Stop / reassessment: any need to change user-scope behavior or result fields
  - Commit: cff54b9
- [x] S-3: OpenCode project scope with conflict and status probe
  - Outcome: S-3 behavior plus S-2 custody, S-6 conflict and S-7 probe for OpenCode
  - Known entrypoints: src/setup/opencode.ts, src/setup/opencode-config.ts, tests/setup/native-opencode.test.ts
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md; vitest C:\DEV\Proyectos\orca\workspaces\thoth-mem\project-scope-setup\.agents\skills\vitest\SKILL.md
  - Inputs: accepted S-1 interface
  - Dependencies: S-1
  - Output: OpenCode project-scope implementation and tests (new tests/setup/opencode-project.test.ts or additions)
  - Owner: thoth-worker
  - Writes: src/setup/opencode.ts, src/setup/opencode-config.ts, tests/setup/native-opencode.test.ts (including replacing S-1's temporary guard test), tests/setup/opencode-project.test.ts
  - Interface boundaries: user-scope OpenCode results and receipts unchanged
  - Focused check and PASS evidence: `pnpm exec vitest run --config vitest.integration.config.ts tests/setup/native-opencode.test.ts tests/setup/opencode-project.test.ts` pass, covering fresh/jsonc/existing config, rerun no-op, plan zero writes and empty actions when current, `.opencode/` conflict, global `user-scope-active` with zero mutation, interrupted-run rollback from the project journal, local package root, a linked `opencode.json` or `.thoth-mem` escaping the root failing closed with zero mutation, and whole isolated-home digest unchanged
  - Return milestone: tests green
  - Stop / reassessment: ambiguity in which project config file OpenCode loads
  - Commit: 7107d68
- [x] S-4: Pi project scope with conflict and status probe
  - Outcome: S-4 behavior plus S-2 custody, S-6 conflict and S-7 probe for Pi
  - Known entrypoints: src/setup/pi.ts, tests/setup/pi.test.ts
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md; vitest C:\DEV\Proyectos\orca\workspaces\thoth-mem\project-scope-setup\.agents\skills\vitest\SKILL.md
  - Inputs: accepted S-1 interface; Pi `--local`/`--approve`/`list` contract from Log
  - Dependencies: S-1
  - Output: Pi project-scope implementation and tests (FakePi extended for `--local`, cwd and `Project packages:`)
  - Owner: thoth-worker
  - Writes: src/setup/pi.ts, tests/setup/pi.test.ts (including replacing S-1's temporary guard test), tests/setup/pi-project.test.ts
  - Interface boundaries: user-scope Pi argv, receipts and conflict rule unchanged
  - Focused check and PASS evidence: `pnpm exec vitest run --config vitest.integration.config.ts tests/setup/pi.test.ts tests/setup/pi-project.test.ts` pass, asserting exact argv with `--local --approve` and cwd = root, rerun no-op, plan zero writes/empty actions when current, `user-scope-active` before any mutation, rollback preserving unrelated project/user packages, a linked `.pi` or `.thoth-mem` escaping the root failing closed with zero mutation, and whole isolated-home digest unchanged
  - Return milestone: tests green
  - Stop / reassessment: Pi `--local` behavior differs from the Log contract
  - Commit: f4f4790
- [x] S-5: Claude Code project scope with conflict and status probe
  - Outcome: S-5 behavior plus S-2 custody, S-6 conflict and S-7 probe for Claude
  - Known entrypoints: src/setup/native-manager.ts, tests/setup/native-managers.test.ts
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; simplify C:\Users\EremesNG\.pi\agent\skills\simplify\SKILL.md; vitest C:\DEV\Proyectos\orca\workspaces\thoth-mem\project-scope-setup\.agents\skills\vitest\SKILL.md
  - Inputs: accepted S-1 interface; Claude project contract from Log
  - Dependencies: S-1
  - Output: Claude project-scope implementation and tests (FakeManager extended for scope/cwd/project settings)
  - Owner: thoth-worker
  - Writes: src/setup/native-manager.ts, tests/setup/native-managers.test.ts (including replacing S-1's temporary guard test), tests/setup/claude-project.test.ts
  - Interface boundaries: user-scope Claude and all Codex argv/results unchanged
  - Focused check and PASS evidence: `pnpm exec vitest run --config vitest.integration.config.ts tests/setup/native-managers.test.ts tests/setup/claude-project.test.ts` pass, asserting every manager argv carries `--scope project` (or is read-only) with cwd = root, never `--marketplace`, rollback only of introduced project state, verification of settings + list record, enabled user-scope record → `user-scope-active` with zero manager mutations, rerun no-op, plan empty actions when current, a linked `.claude` or `.thoth-mem` escaping the root failing closed with zero manager mutations, and whole isolated-home digest unchanged except the fake manager's declared host-owned dirs
  - Return milestone: tests green
  - Stop / reassessment: no project-scoped enable path and no safe alternative
  - Commit: e36f90e
- [x] S-2: Cross-host CLI custody suite with isolated HOME/XDG
  - Outcome: one CLI-level suite proving S-2 for claude, opencode and pi project scope (complete, rerun, interrupted-run recovery) through the built CLI entry with isolated HOME/USERPROFILE/XDG_CONFIG_HOME and host overrides, fake host executables/injected managers, whole-home digest unchanged (excluding only declared host-owned cache dirs), no file under global thoth-mem config, all thoth-mem-owned writes under `<root>/.thoth-mem/`, `.gitignore` present, and plan writing nothing
  - Known entrypoints: src/cli.ts, src/setup/*.ts, tests/setup/
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; vitest C:\DEV\Proyectos\orca\workspaces\thoth-mem\project-scope-setup\.agents\skills\vitest\SKILL.md
  - Inputs: accepted S-1, S-3, S-4, S-5 outputs
  - Dependencies: S-1, S-3, S-4, S-5
  - Output: tests/setup/project-scope-cli.test.ts (custody cases); minimal fixes only if a host violates S-2 (reported to root first)
  - Owner: thoth-worker
  - Writes: tests/setup/project-scope-cli.test.ts
  - Interface boundaries: host implementations owned by S-3/S-4/S-5; defects are returned, not silently patched
  - Focused check and PASS evidence: `pnpm run build` then `pnpm exec vitest run --config vitest.integration.config.ts tests/setup/project-scope-cli.test.ts` pass for all three hosts
  - Return milestone: suite green
  - Stop / reassessment: any host writes outside the root
  - Commit: 07bf94f
- [x] S-6: Cross-host `user-scope-active` contract suite
  - Outcome: CLI-level cases proving S-6 for all three hosts in plan and mutating runs: exact JSON fields, exit 1, text warning, zero mutation (including a pending project journal left untouched), and other failures keeping their status
  - Known entrypoints: src/cli.ts, src/setup/scope.ts, tests/setup/project-scope-cli.test.ts
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; vitest C:\DEV\Proyectos\orca\workspaces\thoth-mem\project-scope-setup\.agents\skills\vitest\SKILL.md
  - Inputs: accepted S-1, S-3, S-4, S-5 outputs
  - Dependencies: S-1, S-3, S-4, S-5
  - Output: conflict cases in tests/setup/project-scope-cli.test.ts
  - Owner: thoth-worker (same assignment as S-2)
  - Writes: tests/setup/project-scope-cli.test.ts
  - Interface boundaries: as S-2
  - Focused check and PASS evidence: same command as S-2; conflict cases pass for all hosts
  - Return milestone: suite green
  - Stop / reassessment: a host mutates before reporting the conflict
  - Commit: 07bf94f
- [x] S-7: Cross-host status-probe suite
  - Outcome: CLI-level cases proving S-7 for all three hosts: `--plan --json` on a fresh root lists pending actions, after setup returns `planned`/`changed:false`/`actions:[]`, after tampering (removed host entry, missing receipt, pending journal) lists actions again, and never writes
  - Known entrypoints: src/cli.ts, src/setup/*.ts, tests/setup/project-scope-cli.test.ts
  - SKILLS: tdd C:\Users\EremesNG\.pi\agent\skills\tdd\SKILL.md; vitest C:\DEV\Proyectos\orca\workspaces\thoth-mem\project-scope-setup\.agents\skills\vitest\SKILL.md
  - Inputs: accepted S-1, S-3, S-4, S-5 outputs
  - Dependencies: S-1, S-3, S-4, S-5
  - Output: status-probe cases in tests/setup/project-scope-cli.test.ts
  - Owner: thoth-worker (same assignment as S-2)
  - Writes: tests/setup/project-scope-cli.test.ts
  - Interface boundaries: as S-2
  - Focused check and PASS evidence: same command as S-2; probe cases pass for all hosts
  - Return milestone: suite green
  - Stop / reassessment: plan reports current while state is stale, or vice versa
  - Commit: 07bf94f
- [x] S-8: Packed real-Pi project lane and documentation
  - Outcome: S-8 packed lane and docs
  - Known entrypoints: scripts/verify-packed-plugins.mjs, README.md, docs/agent/native-lifecycle.md, docs/agent/surfaces.md
  - SKILLS: none
  - Inputs: accepted S-1 through S-7 outputs
  - Dependencies: S-1, S-2, S-3, S-4, S-5, S-6, S-7
  - Output: packed verifier Pi project-scope lane; docs
  - Owner: thoth-worker
  - Writes: scripts/verify-packed-plugins.mjs, README.md, docs/agent/native-lifecycle.md, docs/agent/surfaces.md
  - Interface boundaries: existing packed lanes unchanged
  - Focused check and PASS evidence: `pnpm run integration:smoke` passes including the new Pi project lane with the real-home digest check; `pnpm run integration:verify` passes
  - Return milestone: smoke green and docs diff summarized
  - Stop / reassessment: real Pi project install needs interactive trust or network beyond the loopback registry
  - Commit: c93203d

## Authorization

Accepted values: Plan review: `OKAY | SKIPPED`; Plan review selection:
`EXPLICIT_REVIEW | EXPLICIT_SKIP | DEFAULT_REVIEW_AFTER_3`; Implementation:
`AUTHORIZED`. Put notes on separate lines below the fields, never on field lines.

**Plan review**: OKAY
**Plan review selection**: EXPLICIT_REVIEW
**Implementation**: AUTHORIZED

Review selected by coordinator msg_93ff51f53841; implementation authorized by the dispatch and confirmed in msg_93ff51f53841 and msg_c76e2b9253c3.

## Verification

Accepted values: Reviewer: `oracle`; Independent from implementer: `Yes`;
Verdict: `PASS`; Reviewed record SHA-256: 64 lowercase hex characters hashing
exact UTF-8 bytes before the case-sensitive `## Authorization` heading. Use
exactly one SHA field line; put notes on separate lines below the fields.

**Reviewer**: oracle
**Independent from implementer**: Yes
**Verdict**: PASS
**Reviewed record SHA-256**: 628601660ad3691aa44257639b789c133fff02cb9d2fffe4089a6d7c720bc5b8

Final verification round 5 (same Oracle session, valid verdict, recordDigest match). Nonblocking caution: S-7 wording 'no host mutation or package command' would read more precisely as 'no mutating host or package command' (read-only `pi list --approve` is required by S-4); left unchanged to preserve the reviewed digest.

**Oracle envelope**:

```thoth-result
{
  "schemaVersion": 1,
  "role": "oracle",
  "status": "complete",
  "conclusion": "PASS. F8 is closed under the amended S-7: the Pi probe's network access is explicitly permitted, while filesystem writes and mutating host operations remain prohibited. No runtime or test code changed.",
  "evidence": [
    {"id":"record","kind":"record","locator":".thoth/changes/project-scope-setup.md:82,91,107,281","claim":"S-7 explicitly excludes network isolation. The decision and public docs explain the narrower guarantee. Verify-stage validation passed and the independently computed prefix digest matched.","basis":"observed","uncertainty":"None."},
    {"id":"unchanged","kind":"diff","locator":"c38136f..b9e502b","claim":"Only the change record, README, and lifecycle docs changed. The previous independent build and 93 focused test passes apply to identical implementation and test inputs.","basis":"observed","uncertainty":"Runtime tests were not rerun for this documentation-only amendment."},
    {"id":"probe","kind":"source","locator":"src/setup/pi.ts:119–137,278,531,569–608","claim":"The project plan runs the extension probe with Node's read-only filesystem permissions and returns before the mutating path. Host package inspection uses the read-only list operation required by S-4.","basis":"observed","uncertainty":"Network access is intentional, not sandboxed."}
  ],
  "verification": [
    {"check":"F8 against amended S-7 and repair-diff regressions","method":"Record validation, digest check, diff inspection, and reuse of focused evidence on unchanged code","outcome":"pass","evidenceIds":["record","unchanged","probe"],"reason":"The observed network capability no longer violates S-7; no runtime regression was introduced."}
  ],
  "risks": [
    {"description":".thoth/changes/project-scope-setup.md:82 says 'no host mutation or package command'. The explicit S-4 requirement permits read-only `pi list --approve`; 'no mutating host or package command' would avoid a literal conflict.","severity":"low","blocking":false,"evidenceIds":["record","probe"]}
  ],
  "openQuestions": [],
  "nextAction": "Root → archive-stage validation.",
  "review": {
    "kind": "final-verification",
    "verdict": "PASS",
    "reviewedRecord": ".thoth/changes/project-scope-setup.md",
    "reviewedRecordSha256": "628601660ad3691aa44257639b789c133fff02cb9d2fffe4089a6d7c720bc5b8"
  }
}
```

After PASS, root pastes the Oracle's unchanged final-verification envelope here.

- S-1: PASS | `pnpm exec vitest run --config vitest.integration.config.ts tests/setup` (plugins, scope, host guard tests) | 213/213 passed on Windows and Linux; CLI flags, exit-2 rejections with zero host calls, byte-identical user-scope JSON (commit cff54b9)
- S-2: PASS | tests/setup/project-scope-cli.test.ts + per-host project suites with isolated HOME/USERPROFILE/XDG and host overrides | whole-home digests unchanged, thoth-mem state only under `<root>/.thoth-mem/`; real Claude disposable check and packed real-Pi lane confirm (07bf94f, c93203d)
- S-3: PASS | tests/setup/opencode-project.test.ts, native-opencode.test.ts | project opencode.json(c) management, `.opencode/` conflict, receipt bound to selected config (7107d68, 8714e94)
- S-4: PASS | tests/setup/pi-project.test.ts, pi.test.ts; `pnpm run integration:smoke` Pi project lane | cwd=root `--local --approve`, rollback within root, missing-payload recovery; real Pi complete/rerun no-op/plan current, real Pi home unchanged (f4f4790, 4026223, ed9e009, f0530a8)
- S-5: PASS | tests/setup/claude-project.test.ts, native-managers.test.ts; disposable real Claude 2.1.339 check | `--scope project` argv with cwd=root, observed settings shape, scope project list record, user-scope-active on real user install (e36f90e)
- S-6: PASS | tests/setup/project-scope-cli.test.ts conflict cases; real Claude check | exact JSON fields, exit 1, text warning, zero mutation incl. pending journal, other failures keep status
- S-7: PASS | tests/setup/project-scope-cli.test.ts probe cases; pi-project plan tests; packed smoke | planned/changed false/actions [] iff current; tampering lists actions; no writes; Pi load check under Node permission model (amended S-7)
- S-8: PASS | `pnpm run integration:smoke`, `pnpm run integration:verify`, full `pnpm test` (1,385 passed / 2 skipped before repairs) | Pi project lane passes; README and docs/agent updated (c93203d, b9e502b)
- Source: .thoth/specs/cli/spec.md | sha256:8e6428a0a4e01380602e2b7fd98229b5eaef7cd4e338cb22557a461facc2c726

- Final verification round 1 (fresh Oracle, FAIL, valid verdict, digest match 5e5640c5…67e1; build + tests/setup 194 passed). Open outcomes: F1 (R-1/R-3) Pi project rollback skips containment for local sources and recursively deletes/replaces the prior installed path, which can be an external local checkout (src/setup/pi.ts ~291–319, 361–379); F2 (R-4) Pi project plan verifies a matching install by importing its extension in a Node subprocess with write access, so plan is not provably read-only (pi.ts ~111–137, 495–525); F3 (R-4) OpenCode plan/setup accept a receipt bound to a config path that no longer exists (renaming opencode.json to opencode.jsonc still reported current) (opencode.ts ~217–266). Repairs routed to the Pi and OpenCode owners.
- Round 1 repairs: F3 8714e94 (OpenCode project receipt current only when schema-valid and matching the selected config path, plugin entry, scope and root; rename json→jsonc lists a receipt action and setup refreshes it); F1+F2 4026223 (Pi project rollback re-registers local-path sources without touching checkout bytes; npm backup/restore rechecks physical containment; project plan uses non-executing verification, no load-probe child). Root checks: build OK; `tests/setup` 11 files / 207 passed.
- After repairs: `pnpm run integration:smoke` passed for all four hosts, including the Pi project lane (complete, rerun changed=false, plan probe current, real Pi home unchanged).
- Final verification round 2 (same Oracle, FAIL, valid, digest match; 142 focused tests passed): F1 and F3 closed. Open: F4 (R-4/S-7) Pi project plan's non-executing check reports an extension that fails the mutating load check as current (src/setup/pi.ts ~523–565); F5 (S-4/R-3) the new rollback guard rejects a journal-owned npm registration whose payload is absent (Pi lists it without an installed path), leaving the journal pending (pi.ts ~375–378, 425–432). Repairs routed to the Pi owner: record read-only fingerprints of load-relevant files after successful verification and require actions when they differ; validate the expected project npm destination even when absent, then allow scoped removal, keeping escape rejection.
- Round 2 repairs: F4+F5 ed9e009 (project receipt stores SHA-256 fingerprints of the manifest, extension entry and checked Skill files after successful verification; plan reports pending verification when they differ or are missing, without executing the extension; rollback validates the expected project npm destination even when absent and then removes the scoped registration; escapes still fail closed). Root checks: build OK; `tests/setup` 11 files / 211 passed; `pnpm run integration:smoke` passed for all four hosts including the Pi project lane.
- Final verification round 3 (same Oracle, FAIL, valid, digest match; 91 focused tests passed): F5 closed. Open: F6 (R-4/S-7) Pi project plan reports current when a runtime dependency of the installed extension is missing (fingerprints match; mutating load probe fails with ERR_MODULE_NOT_FOUND) (pi.ts ~150–160, 569–604); F7 (S-4/R-3) after an interruption at receipt-committed, a benign SKILL.md edit makes the committed receipt fail fingerprint identity, so retry reports 'Pi committed receipt is invalid' and strands the journal (pi.ts ~473–484, 543–549). Third consecutive FAIL on this gate: escalated to the coordinator.
- Escalation (Continue recommended / Accept risk / amend S-7 / split): the coordinator stopped without answering and delegated the choice to root (msg_6cf2d1576e5b). Root chose Continue: Pi project plan runs the existing load probe under Node's permission model (read-only fs, no child processes/workers/addons), the fingerprints are removed, then one more same-gate round.
- The user's explicit answer arrived later (msg_d10d9a67e525): Continue with this exact repair, then a 4th round.
- Round 3 repairs: F6+F7 f0530a8 (project plan runs the same load probe under Node's permission model — `--permission` detected on Node v24.22.2, `--experimental-permission` fallback, read-only fs, no writes/child processes/workers/addons; missing dependencies, denied writes or an unsupported flag yield a pending verify action with a bounded warning, never current; fingerprints removed, committed-receipt recovery re-verifies and clears the journal; real built dist/pi.js imports cleanly under the permission model). Root checks: build OK; `tests/setup` 11 files / 213 passed on Windows and on Linux (WSL, Node 22.22.1); `pnpm run integration:smoke` passed for all four hosts including the Pi project lane (plan probe current).
- Final verification round 4 (same Oracle, FAIL, valid, digest match; 93 focused tests passed): F6 and F7 closed. Open: F8 (R-4/S-7) the Pi project plan probe blocks filesystem writes and child processes but Node's permission model on v24 still allows network/IPC, so executing the installed extension cannot be guaranteed side-effect free; Oracle asks whether to keep the unconditional read-only requirement (revise the probe boundary) or explicitly narrow S-7. Escalated to the coordinator.
- Escalation options: Amend S-7 (Recommended) / Keep S-7 strict (non-executing Pi plan) / Accept risk. The coordinator stopped without answering and delegated the choice (msg_8c08f342d2e6); root chose Amend S-7 (Specs S-7, Decisions and the ADDED cli delta updated; README documents the boundary). The record prefix changed, so the next final round uses the new digest.

**Archive**: READY
