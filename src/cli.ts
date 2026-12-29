import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

import Database from 'better-sqlite3';

import { loadRuntimeConfig } from './config/runtime.js';
import { codexLifecycleSkipReason, normalizeAdapterEvent, normalizeNativePayload, type AdapterEvent } from './integration/adapters/index.js';
import { LegacyImportFailure, applyLegacyImport, findCommittedLegacyImport, parseImportPlan, parseMappingManifest, planLegacyImport } from './memory-core/import/legacy-v1.js';
import { MemoryService, projectSelectorExists, validateProjectRenameInput, validateProjectSelector } from './memory-core/service.js';
import { SQLITE_SCHEMA_REVISION, type MigrationReport } from './memory-core/sqlite/migrations.js';
import { setupNativeManager } from './setup/native-manager.js';
import { setupOpenCode } from './setup/opencode.js';
import { setupPi } from './setup/pi.js';
import { SetupScopeError, type SetupScope, type UserScopeActiveResult, decorateProjectResult, resolveSetupScope } from './setup/scope.js';

const HELP = 'thoth-mem\n\nCommands:\n  setup <opencode|codex|claude|pi> [--plan] [--json] [--data-dir <dir>] [--local-package-root <dir>] [--scope <user|project>] [--project-root <dir>]\n    --scope project --project-root <absolute dir>: activate through the host native project mechanism (opencode, claude, pi; not codex).\n    --force-version: Codex version override; Pi uses capability checks without a version allowlist.\n  migrate [--data-dir <dir>] [--json]\n  adoption --project <exact-key-or-alias> [--json] [--data-dir <dir>]\n  project rename --project <exact-key-or-alias> --name <display-name> [--data-dir <dir>]\n  project merge --from <exact-key-or-alias> --into <exact-key-or-alias> [--dry-run] [--json] [--data-dir <dir>]\n  project candidates [--json] [--data-dir <dir>]\n  import-legacy [--source <legacy.sqlite>] [--map <mapping.json>] [--data-dir <dir>] [--json]\n  import-legacy plan --source <legacy.sqlite> --target <memory.sqlite> --plan <plan.json> [--map <mapping.json>]\n  import-legacy apply --plan <plan.json> --report <report.json>\n  lifecycle --harness <opencode|codex|claude> [--data-dir <dir>]\n  mcp [--data-dir <dir>]\n';

function value(args: string[], name: string): string | undefined { const index = args.indexOf(name); if (index >= 0) return args[index + 1]; return args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1); }

function migrateArguments(args: string[], commandIndex: number): { dataDir?: string; json: boolean } | null {
  if (commandIndex !== 0) return null;
  const parsed: { dataDir?: string; json: boolean } = { json: false };
  for (let index = commandIndex + 1; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === '--json') {
      if (parsed.json) return null;
      parsed.json = true;
      continue;
    }
    const equals = token.indexOf('=');
    if ((equals >= 0 ? token.slice(0, equals) : token) !== '--data-dir' || parsed.dataDir !== undefined) return null;
    const optionValue = equals >= 0 ? token.slice(equals + 1) : args[++index];
    if (!optionValue?.trim() || optionValue.startsWith('--') || optionValue.includes('\0')) return null;
    parsed.dataDir = optionValue;
  }
  return parsed;
}

function migrationRevision(databasePath: string): number {
  // A read-only connection can change WAL sidecars; connect only to a disposable copy.
  const snapshotRoot = mkdtempSync(join(tmpdir(), 'thoth-migrate-preflight-'));
  const snapshotPath = join(snapshotRoot, 'memory.sqlite');
  try {
    copyFileSync(databasePath, snapshotPath);
    if (existsSync(`${databasePath}-wal`)) copyFileSync(`${databasePath}-wal`, `${snapshotPath}-wal`);
    const database = new Database(snapshotPath, { readonly: true, fileMustExist: true });
    try {
      const objects = database.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'").all();
      if (objects.length === 0) return 0;
      if (!objects.some((row) => row.name === 'schema_migrations')) throw new Error('Database is not a clean current database; use the one-way legacy importer');
      const version = database.prepare<[], { version: number | null }>('SELECT max(version) AS version FROM schema_migrations').get()!.version;
      if (version === null || !Number.isInteger(version) || version < 2 || version > SQLITE_SCHEMA_REVISION) {
        throw new Error(`Unsupported memory SQLite schema revision: ${version}`);
      }
      return version;
    } finally { database.close(); }
  } finally { rmSync(snapshotRoot, { recursive: true, force: true }); }
}

function adoptionArguments(args: string[], commandIndex: number): { project: string; dataDir?: string; json: boolean } | null {
  const parsed: { project?: string; dataDir?: string; json: boolean } = { json: false };
  const options = new Map([['--project', 'project' as const], ['--data-dir', 'dataDir' as const]]);
  for (let index = commandIndex + 1; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === '--json') {
      if (parsed.json) return null;
      parsed.json = true;
      continue;
    }
    const equals = token.indexOf('=');
    const property = options.get(equals >= 0 ? token.slice(0, equals) : token);
    if (!property || parsed[property] !== undefined) return null;
    const optionValue = equals >= 0 ? token.slice(equals + 1) : args[++index];
    if (!optionValue || (equals < 0 && optionValue.startsWith('--'))) return null;
    parsed[property] = optionValue;
  }
  return parsed.project ? { project: parsed.project, json: parsed.json, ...(parsed.dataDir ? { dataDir: parsed.dataDir } : {}) } : null;
}

function projectRenameArguments(args: string[], commandIndex: number): { selector: string; name: string; dataDir?: string } | null {
  const parsed: Partial<{ selector: string; name: string; dataDir: string }> = {};
  const options = new Map([
    ['--project', 'selector' as const],
    ['--name', 'name' as const],
    ['--data-dir', 'dataDir' as const],
  ]);
  for (let index = commandIndex + 2; index < args.length; index += 1) {
    const token = args[index]!;
    const equals = token.indexOf('=');
    const option = equals >= 0 ? token.slice(0, equals) : token;
    const property = options.get(option);
    if (!property || parsed[property] !== undefined) return null;
    const optionValue = equals >= 0 ? token.slice(equals + 1) : args[++index];
    if (!optionValue || (equals < 0 && optionValue.startsWith('--'))) return null;
    parsed[property] = optionValue;
  }
  if (!parsed.selector || !parsed.name) return null;
  return { selector: parsed.selector, name: parsed.name, ...(parsed.dataDir ? { dataDir: parsed.dataDir } : {}) };
}

function projectIdentityArguments(args: string[], start: number, command: 'merge' | 'candidates'): Map<string, string> | null {
  if (start !== 2) return null;
  const values = new Set(command === 'merge' ? ['--data-dir', '--from', '--into'] : ['--data-dir']);
  const flags = new Set(command === 'merge' ? ['--json', '--dry-run'] : ['--json']);
  const parsed = new Map<string, string>();
  for (let i = start; i < args.length; i += 1) {
    const token = args[i]!;
    const equals = token.indexOf('=');
    const option = equals >= 0 ? token.slice(0, equals) : token;
    if (parsed.has(option)) return null;
    if (equals < 0 && flags.has(option)) { parsed.set(option, ''); continue; }
    if (!values.has(option)) return null;
    const optionValue = equals >= 0 ? token.slice(equals + 1) : args[++i];
    if (!optionValue || (equals < 0 && optionValue.startsWith('--'))) return null;
    if (option === '--data-dir' && (!optionValue.trim() || optionValue.includes('\0'))) return null;
    parsed.set(option, optionValue);
  }
  return parsed;
}

function readProjectSnapshot<T>(databasePath: string, read: (service: MemoryService) => T): T {
  // Opening a live WAL database, even read-only, can create or modify sidecars.
  const root = mkdtempSync(join(tmpdir(), 'thoth-project-preview-'));
  const snapshot = join(root, 'memory.sqlite');
  const suffixes = ['', '-wal', '-journal'];
  const signature = (path: string) => {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    return stat && `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  };
  try {
    const before = suffixes.map((suffix) => signature(databasePath + suffix));
    if (!before[0]) throw new Error('Memory database does not exist');
    for (const [index, suffix] of suffixes.entries()) {
      if (before[index]) copyFileSync(databasePath + suffix, snapshot + suffix);
    }
    if (suffixes.some((suffix, index) => signature(databasePath + suffix) !== before[index])) {
      throw new Error('Memory database changed while capturing the preview; retry the command');
    }
    const service = new MemoryService({ databasePath: snapshot, readonly: true, requireCurrent: true });
    try { return read(service); }
    finally { service.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function runProjectIdentityCommand(args: string[], start: number, command: 'merge' | 'candidates'): number {
  const parsed = projectIdentityArguments(args, start, command);
  if (!parsed) { process.stderr.write(`Invalid project ${command} options\n`); return 2; }
  let selection;
  if (command === 'merge') {
    try {
      selection = { from: validateProjectSelector(parsed.get('--from') ?? ''), into: validateProjectSelector(parsed.get('--into') ?? '') };
    } catch (error) {
      process.stderr.write(`project merge requires exact --from and --into selectors: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }
  try {
    const dataDir = loadRuntimeConfig({ explicitDataDir: parsed.get('--data-dir') }).dataDir;
    const databasePath = join(dataDir, 'memory.sqlite');
    const json = parsed.has('--json');
    const writeJson = (data: unknown) => process.stdout.write(`${JSON.stringify({ schema: `thoth-mem.project.${command}.v1`, data })}\n`);
    if (!selection) {
      const candidates = readProjectSnapshot(databasePath, (service) => service.projectMergeCandidates());
      if (json) writeJson(candidates);
      else if (!candidates.length) process.stdout.write('No project merge candidates.\n');
      else for (const { remote, reason, projectCount, projects } of candidates) {
        process.stdout.write(`${remote}: ${reason} (${projectCount} projects)\n`);
        for (const { key, name } of projects) process.stdout.write(`- ${key}: ${name}\n`);
      }
      return 0;
    }

    // Invalid selections never need a writable connection. Apply repeats the
    // plan under its write reservation rather than relying on stale preflight data.
    const merge = selection;
    let report = readProjectSnapshot(databasePath, (service) => service.mergeProjects({ ...merge, dryRun: true }));
    if (!parsed.has('--dry-run')) {
      const writer = new MemoryService({ databasePath, requireCurrent: true });
      try { report = writer.mergeProjects(merge); }
      finally { writer.close(); }
    }
    if (json) writeJson(report);
    else {
      process.stdout.write(`${report.dryRun ? 'Merge preview' : 'Merged'}: ${report.from.key} -> ${report.into.key}\n`);
      for (const side of [report.from, report.into]) {
        process.stdout.write(`- ${side.key}: ${Object.entries(side.counts).map(([kind, count]) => `${kind}=${count}`).join(', ')}\n`);
      }
      process.stdout.write(`Derived summaries: ${report.derivedSummaries}\n`);
      process.stdout.write(`Current-topic collisions: ${report.collisions.length}\n`);
      for (const { topicKey, winnerId, supersededIds } of report.collisions) {
        process.stdout.write(`- ${topicKey}: keep ${winnerId}; supersede ${supersededIds.join(', ')}\n`);
      }
      if (!report.dryRun) process.stdout.write(`Verified backup: ${report.backup.path}\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`Project ${command} failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 500)}\n`);
    return 1;
  }
}

function importPlanArguments(args: string[], commandIndex: number): { source: string; target: string; plan: string; map?: string } | null {
  if (args[commandIndex + 1] !== 'plan') return null;
  const parsed: Partial<{ source: string; target: string; plan: string; map: string }> = {};
  const options = new Map([
    ['--source', 'source' as const],
    ['--target', 'target' as const],
    ['--plan', 'plan' as const],
    ['--map', 'map' as const],
  ]);
  for (let index = commandIndex + 2; index < args.length; index += 1) {
    const token = args[index]!;
    const equals = token.indexOf('=');
    const option = equals >= 0 ? token.slice(0, equals) : token;
    const property = options.get(option);
    if (!property || parsed[property] !== undefined) return null;
    const optionValue = equals >= 0 ? token.slice(equals + 1) : args[++index];
    if (!optionValue || (equals < 0 && optionValue.startsWith('--'))) return null;
    parsed[property] = optionValue;
  }
  if (!parsed.source || !parsed.target || !parsed.plan) return null;
  return { source: parsed.source, target: parsed.target, plan: parsed.plan, ...(parsed.map ? { map: parsed.map } : {}) };
}

function importApplyArguments(args: string[], commandIndex: number): { plan: string; report: string } | null {
  if (args[commandIndex + 1] !== 'apply') return null;
  const parsed: Partial<{ plan: string; report: string }> = {};
  const options = new Map([['--plan', 'plan' as const], ['--report', 'report' as const]]);
  for (let index = commandIndex + 2; index < args.length; index += 1) {
    const token = args[index]!;
    const equals = token.indexOf('=');
    const option = equals >= 0 ? token.slice(0, equals) : token;
    const property = options.get(option);
    if (!property || parsed[property] !== undefined) return null;
    const optionValue = equals >= 0 ? token.slice(equals + 1) : args[++index];
    if (!optionValue || (equals < 0 && optionValue.startsWith('--'))) return null;
    parsed[property] = optionValue;
  }
  return parsed.plan && parsed.report ? { plan: parsed.plan, report: parsed.report } : null;
}

interface ImportRunArguments { source?: string; map?: string; dataDir?: string; json: boolean }

const IMPORT_PLAN_BINDING_SCHEMA = 'thoth-mem.import.plan-binding.v1';

interface ImportPlanBinding { schema: typeof IMPORT_PLAN_BINDING_SCHEMA; requestKey: string; planHash: string }

function importRunArguments(args: string[], commandIndex: number): ImportRunArguments | null {
  const parsed: Partial<Omit<ImportRunArguments, 'json'>> & { json: boolean } = { json: false };
  const options = new Map([
    ['--source', 'source' as const],
    ['--map', 'map' as const],
    ['--data-dir', 'dataDir' as const],
  ]);
  for (let index = commandIndex + 1; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === '--json') {
      if (parsed.json) return null;
      parsed.json = true;
      continue;
    }
    const equals = token.indexOf('=');
    const option = equals >= 0 ? token.slice(0, equals) : token;
    const property = options.get(option);
    if (!property || parsed[property] !== undefined) return null;
    const optionValue = equals >= 0 ? token.slice(equals + 1) : args[++index];
    if (!optionValue || (equals < 0 && optionValue.startsWith('--'))) return null;
    parsed[property] = optionValue;
  }
  return parsed;
}

function importDispositionTotals(dispositions: Record<string, { imported: number; linked: number; skipped: number; quarantined: number }>): { imported: number; linked: number; skipped: number; quarantined: number } {
  const totals = { imported: 0, linked: 0, skipped: 0, quarantined: 0 };
  for (const disposition of Object.values(dispositions)) {
    totals.imported += disposition.imported;
    totals.linked += disposition.linked;
    totals.skipped += disposition.skipped;
    totals.quarantined += disposition.quarantined;
  }
  return totals;
}

function assertImportCustodyContained(path: string, canonicalDataDir: string): void {
  const relation = relative(canonicalDataDir, realpathSync(path));
  if (!relation || relation === '..' || relation.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(relation)) {
    throw new Error('Legacy import custody must remain beneath the configured data directory');
  }
}

function ensureImportCustodyDirectory(path: string, canonicalDataDir: string): void {
  if (!existsSync(path)) mkdirSync(path);
  const status = lstatSync(path);
  if (!status.isDirectory() || status.isSymbolicLink()) throw new Error('Legacy import custody must use regular directories without symbolic or reparse aliases');
  assertImportCustodyContained(path, canonicalDataDir);
}

function assertImportCustodyFile(path: string, canonicalDataDir: string): void {
  const status = lstatSync(path);
  if (!status.isFile() || status.isSymbolicLink()) throw new Error('Legacy import custody must use regular files without symbolic or reparse aliases');
  assertImportCustodyContained(path, canonicalDataDir);
}

function readImportPlanBinding(path: string, expected: ImportPlanBinding, canonicalDataDir: string): void {
  if (!existsSync(path)) throw new Error('Legacy import plan request binding is missing');
  assertImportCustodyFile(path, canonicalDataDir);
  const binding = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)
    || JSON.stringify(Object.keys(binding).sort()) !== JSON.stringify(['planHash', 'requestKey', 'schema'])
    || JSON.stringify(binding) !== JSON.stringify(expected)) {
    throw new Error('Legacy import plan request binding is invalid');
  }
}

function createOrVerifyImportPlanBinding(path: string, binding: ImportPlanBinding, canonicalDataDir: string): void {
  if (!existsSync(path)) writeFileSync(path, `${JSON.stringify(binding, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  readImportPlanBinding(path, binding, canonicalDataDir);
}

type SetupHostResult = ReturnType<typeof setupOpenCode> | ReturnType<typeof setupPi> | ReturnType<typeof setupNativeManager>;

function setupExitCode(result: SetupHostResult | UserScopeActiveResult): number {
  if (result.status === 'user-scope-active') return 1;
  return 'strategy' in result && (result.status === 'unsupported' || result.status === 'requires-user-action') ? 1 : 0;
}

export async function runCli(args: string[]): Promise<number> {
  const command = args.find((arg) => !arg.startsWith('-'));
  if (!command || command === 'help' || args.includes('--help') || args.includes('-h')) { process.stdout.write(HELP); return 0; }
  if (command === 'migrate') {
    const parsed = migrateArguments(args, args.indexOf(command));
    if (!parsed) { process.stderr.write('migrate accepts only --data-dir and --json with no duplicate or malformed options\n'); return 2; }
    try {
      const startedAt = performance.now();
      const databasePath = join(loadRuntimeConfig({ explicitDataDir: parsed.dataDir }).dataDir, 'memory.sqlite');
      if (!existsSync(databasePath)) throw new Error('Migration database does not exist; run against an existing memory.sqlite');
      const revision = migrationRevision(databasePath);
      const alreadyCurrent = revision === SQLITE_SCHEMA_REVISION;
      let report: MigrationReport;
      if (alreadyCurrent) {
        report = { fromRevision: revision, toRevision: revision, backups: [], removedSessions: 0, removedReceipts: 0 };
      } else {
        const service = new MemoryService({ databasePath, requireExisting: true });
        try { report = service.migrationReport!; }
        finally { service.close(); }
      }
      const data = { ...report, alreadyCurrent, durationMs: Math.round((performance.now() - startedAt) * 100) / 100 };
      if (parsed.json) process.stdout.write(`${JSON.stringify({ schema: 'thoth-mem.migrate.v1', data })}\n`);
      else {
        process.stdout.write(`Migration: ${report.fromRevision} → ${report.toRevision}${alreadyCurrent ? ' (already current; no-op)' : ''}\n`);
        for (const backup of report.backups) process.stdout.write(`Backup ${backup.status}: ${backup.path}\n`);
        if (report.backups.length === 0) process.stdout.write('Backups: none\n');
        process.stdout.write(`Sessions removed: ${report.removedSessions}\nLifecycle receipts removed: ${report.removedReceipts}\nDuration: ${data.durationMs} ms\n`);
      }
      return 0;
    } catch (error) { process.stderr.write(`Migration failed: ${(error instanceof Error ? error.message : String(error)).replace(/[\r\n\t]+/gu, ' ').slice(0, 500)}\n`); return 1; }
  }
  if (command === 'adoption') {
    const parsed = adoptionArguments(args, args.indexOf(command));
    if (!parsed) { process.stderr.write('adoption requires exact --project and accepts only --json and --data-dir with no duplicate options\n'); return 2; }
    try {
      const databasePath = join(loadRuntimeConfig({ explicitDataDir: parsed.dataDir }).dataDir, 'memory.sqlite');
      if (!existsSync(databasePath)) throw new Error('Adoption database does not exist; run against an existing memory.sqlite');
      const service = new MemoryService({ databasePath, readonly: true });
      try {
        const data = service.adoption(parsed.project);
        if (parsed.json) process.stdout.write(`${JSON.stringify({ schema: 'thoth-mem.adoption.v1', data }, null, 2)}\n`);
        else {
          process.stdout.write(`Adoption: ${data.project.key}\nHandoffs: open=${data.handoffs.open}; replaced=${data.handoffs.replaced}; closed=${data.handoffs.closed}\n`);
          for (const handoff of data.handoffs.openAges) process.stdout.write(`- ${handoff.memoryId}: age=${handoff.ageSeconds}s; topic_key=${handoff.topicKey ?? '(none)'}\n`);
          process.stdout.write(`Sessions: count=${data.sessions.count}; zero saves=${data.sessions.zeroSaves}; saves=${data.sessions.totalSaves}\n`);
          for (const session of data.sessions.perSession) process.stdout.write(`- ${session.harness}/${session.rootSessionKey}: saves=${session.saves}\n`);
          process.stdout.write('Recall usage is not measured.\n');
        }
      } finally { service.close(); }
      return 0;
    } catch (error) { process.stderr.write(`Adoption failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 500)}\n`); return 1; }
  }
  if (command === 'lifecycle') {
    try {
      const event = JSON.parse(readFileSync(0, 'utf8')) as AdapterEvent;
      const nativeHarness = value(args, '--harness');
      if (nativeHarness !== undefined && nativeHarness !== 'opencode' && nativeHarness !== 'codex' && nativeHarness !== 'claude') throw new Error('Unsupported native lifecycle harness');
      const skipped = nativeHarness === 'codex' ? codexLifecycleSkipReason(event) : undefined;
      if (skipped) {
        // Ephemeral and subagent Codex threads are not root sessions; answer without opening the store.
        process.stdout.write(`${JSON.stringify({ schema: 'thoth-mem.lifecycle.skipped', reason: skipped })}\n`);
        return 0;
      }
      const dataDir = loadRuntimeConfig({ explicitDataDir: value(args, '--data-dir') }).dataDir;
      mkdirSync(dataDir, { recursive: true });
      const service = new MemoryService({ databasePath: join(dataDir, 'memory.sqlite') });
      try {
        const normalized = nativeHarness ? normalizeNativePayload(nativeHarness, event) : normalizeAdapterEvent(event);
        // Only native adapters resolve fingerprints locally; protocol-v3 events are not admitted.
        const data = service.lifecycle(normalized, nativeHarness !== undefined);
        process.stdout.write(`${JSON.stringify({ schema: 'thoth-mem.lifecycle', identity: { root_session_id: normalized.rootSessionKey, project_key: data.projectKey, project_name: data.projectName }, data })}\n`);
      } finally { service.close(); }
      return 0;
    } catch (error) { process.stderr.write(`Lifecycle failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 500)}\n`); return 1; }
  }
  if (command === 'project') {
    const commandIndex = args.indexOf(command);
    const subcommand = args[commandIndex + 1];
    if (subcommand === 'merge' || subcommand === 'candidates') return runProjectIdentityCommand(args, commandIndex + 2, subcommand);
    if (subcommand !== 'rename') { process.stderr.write(`Unknown project command: ${subcommand ?? ''}\n`); return 2; }
    const parsed = projectRenameArguments(args, commandIndex);
    if (!parsed) { process.stderr.write('project rename requires exact --project and --name values with no unknown options\n'); return 2; }
    let rename;
    try { rename = validateProjectRenameInput({ selector: parsed.selector, name: parsed.name }); }
    catch (error) { process.stderr.write(`Invalid project rename: ${error instanceof Error ? error.message : String(error)}\n`); return 2; }
    try {
      const dataDir = loadRuntimeConfig({ explicitDataDir: parsed.dataDir }).dataDir;
      const databasePath = join(dataDir, 'memory.sqlite');
      if (!existsSync(databasePath) || !projectSelectorExists(databasePath, rename.selector)) {
        process.stderr.write('Project rename failed: Project selector did not match a project\n');
        return 1;
      }
      const service = new MemoryService({ databasePath });
      try { process.stdout.write(`${JSON.stringify({ schema: 'thoth-mem.project.rename.v1', data: service.renameProject(rename) })}\n`); }
      finally { service.close(); }
      return 0;
    } catch (error) { process.stderr.write(`Project rename failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 500)}\n`); return 1; }
  }
  if (command === 'setup') {
    const commandIndex = args.indexOf(command); const harness = args[commandIndex + 1];
    if (harness !== 'opencode' && harness !== 'codex' && harness !== 'claude' && harness !== 'pi') { process.stderr.write('setup requires opencode, codex, claude, or pi\n'); return 2; }
    const seen = new Set<string>();
    for (let index = commandIndex + 2; index < args.length; index += 1) {
      const token = args[index]!;
      const equals = token.indexOf('=');
      const option = equals >= 0 ? token.slice(0, equals) : token;
      if (!['--plan', '--json', '--force-version', '--data-dir', '--local-package-root', '--scope', '--project-root'].includes(option) || seen.has(option) || (harness === 'pi' && option === '--force-version')) {
        process.stderr.write('setup received a duplicate or unknown option\n'); return 2;
      }
      seen.add(option);
      if (option === '--data-dir' || option === '--local-package-root' || option === '--scope' || option === '--project-root') {
        const optionValue = equals >= 0 ? token.slice(equals + 1) : args[++index];
        if (!optionValue || optionValue.startsWith('--')) { process.stderr.write(`setup ${option} requires a value\n`); return 2; }
      } else if (equals >= 0) { process.stderr.write(`setup ${option} does not accept a value\n`); return 2; }
    }
    const localPackageRoot = value(args, '--local-package-root'); const dataDir = value(args, '--data-dir'); const planOnly = args.includes('--plan');
    let scope: SetupScope;
    try { scope = resolveSetupScope({ host: harness, scope: value(args, '--scope'), projectRoot: value(args, '--project-root'), dataDir, localPackageRoot }); }
    catch (error) {
      if (!(error instanceof SetupScopeError)) throw error;
      process.stderr.write(`${error.message}\n`); return 2;
    }
    const scopeOption = scope.kind === 'project' ? { scope } : {};
    try {
      const hostResult = harness === 'opencode'
        ? setupOpenCode({ mode: localPackageRoot ? 'local' : 'public', ...scopeOption, ...(localPackageRoot ? { packageRoot: localPackageRoot } : {}), ...(dataDir ? { dataDir } : {}), planOnly })
        : harness === 'pi'
          ? setupPi({ ...scopeOption, ...(localPackageRoot ? { packageRoot: localPackageRoot } : {}), ...(dataDir ? { dataDir } : {}), planOnly })
          : setupNativeManager({ host: harness, ...scopeOption, ...(localPackageRoot ? { packageRoot: localPackageRoot } : {}), ...(dataDir ? { dataDir } : {}), planOnly, forceVersion: args.includes('--force-version') });
      const result = scope.kind === 'project' ? decorateProjectResult(hostResult, harness, scope.root) : hostResult;
      if (args.includes('--json')) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else {
        process.stdout.write(`${harness}: ${result.status}; changed=${result.changed}\n`);
        for (const action of result.actions) process.stdout.write(`- ${action}\n`);
        if (result.receiptPath) process.stdout.write(`Receipt: ${result.receiptPath}\n`);
        if ('warnings' in result) for (const warning of result.warnings) process.stdout.write(`Warning: ${warning}\n`);
        if ('diagnostics' in result) for (const diagnostic of result.diagnostics) process.stdout.write(`Diagnostic: ${diagnostic}\n`);
        process.stdout.write('Optional AGENTS.md/CLAUDE.md instructions: README.md#optional-agent-instructions\n');
      }
      return setupExitCode(result);
    } catch (error) { process.stderr.write(`Setup failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 500)}\n`); return 1; }
  }
  if (command !== 'import-legacy') { process.stderr.write(`Unknown command: ${command}\n`); return 2; }
  const commandIndex = args.indexOf(command);
  if (args[commandIndex + 1] === 'apply') {
    const parsedApply = importApplyArguments(args, commandIndex);
    if (!parsedApply) { process.stderr.write('import-legacy apply requires exact --plan and --report values with no duplicate or unknown options\n'); return 2; }
    const reportPath = resolve(parsedApply.report);
    if (existsSync(reportPath)) { process.stderr.write('Import apply failed: Import report path must be absent\n'); return 1; }
    try {
      let plan: unknown = null;
      try { plan = JSON.parse(readFileSync(resolve(parsedApply.plan), 'utf8')) as unknown; }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      const report = await applyLegacyImport({ plan });
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      return 0;
    } catch (error) {
      if (error instanceof LegacyImportFailure && !existsSync(reportPath)) writeFileSync(reportPath, `${JSON.stringify(error.report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      process.stderr.write(`Import apply failed: ${(error instanceof Error ? error.message : String(error)).replace(/[\r\n\t]+/gu, ' ').slice(0, 500)}\n`);
      return 1;
    }
  }
  if (args[commandIndex + 1] !== 'plan') {
    const parsedRun = importRunArguments(args, commandIndex);
    if (!parsedRun) { process.stderr.write('import-legacy accepts only --source, --map, --data-dir, and --json with no duplicate or unknown options\n'); return 2; }
    let retainedFailureReportPath: string | null = null;
    try {
      const sourcePath = resolve(parsedRun.source ?? join(homedir(), '.thoth', 'thoth.db'));
      const dataDir = loadRuntimeConfig({ explicitDataDir: parsedRun.dataDir }).dataDir;
      const targetPath = join(dataDir, 'memory.sqlite');
      const mapping = parsedRun.map ? parseMappingManifest(JSON.parse(readFileSync(resolve(parsedRun.map), 'utf8'))) : null;
      const freshPlan = planLegacyImport({ sourcePath, targetPath, mapping });
      const canonicalMapping = freshPlan.mappingRequest;
      const requestKey = createHash('sha256').update(JSON.stringify({ sourcePath, targetPath, sourceFingerprint: freshPlan.source.logicalFingerprint, mapping: canonicalMapping, policyHash: freshPlan.policy.policyHash })).digest('hex');
      const requestDirectory = join(dataDir, 'imports', requestKey);
      const planDirectory = join(requestDirectory, 'plans');
      const reportDirectory = join(requestDirectory, 'reports');
      mkdirSync(dataDir, { recursive: true });
      const canonicalDataDir = realpathSync(dataDir);
      ensureImportCustodyDirectory(join(dataDir, 'imports'), canonicalDataDir);
      ensureImportCustodyDirectory(requestDirectory, canonicalDataDir);
      ensureImportCustodyDirectory(planDirectory, canonicalDataDir);
      ensureImportCustodyDirectory(reportDirectory, canonicalDataDir);
      const committed = findCommittedLegacyImport(targetPath, freshPlan.source.logicalFingerprint);
      const planHash = committed?.planHash ?? freshPlan.planHash;
      const planPath = join(planDirectory, `${planHash}.json`);
      const planBindingPath = join(planDirectory, `${planHash}.binding.json`);
      const planBinding: ImportPlanBinding = { schema: IMPORT_PLAN_BINDING_SCHEMA, requestKey, planHash };
      const reportPath = join(reportDirectory, `${randomUUID()}.json`);
      retainedFailureReportPath = reportPath;
      let plan = freshPlan;
      if (committed) {
        if (!existsSync(planPath)) throw new Error('Committed legacy import plan custody is missing');
        readImportPlanBinding(planBindingPath, planBinding, canonicalDataDir);
        assertImportCustodyFile(planPath, canonicalDataDir);
        plan = parseImportPlan(JSON.parse(readFileSync(planPath, 'utf8')));
        if (plan.planHash !== committed.planHash
          || plan.source.path !== sourcePath
          || plan.target.path !== targetPath
          || plan.source.logicalFingerprint !== freshPlan.source.logicalFingerprint
          || plan.policy.policyHash !== freshPlan.policy.policyHash
          || JSON.stringify(plan.mappingRequest) !== JSON.stringify(canonicalMapping)) {
          throw new Error('Committed legacy import plan custody does not match this request');
        }
      } else {
        if (existsSync(planPath)) {
          readImportPlanBinding(planBindingPath, planBinding, canonicalDataDir);
          assertImportCustodyFile(planPath, canonicalDataDir);
          plan = parseImportPlan(JSON.parse(readFileSync(planPath, 'utf8')));
          if (JSON.stringify(plan) !== JSON.stringify(freshPlan)) throw new Error('Legacy import plan custody collision');
        } else {
          createOrVerifyImportPlanBinding(planBindingPath, planBinding, canonicalDataDir);
          writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
          assertImportCustodyFile(planPath, canonicalDataDir);
        }
      }
      let report;
      try { report = await applyLegacyImport({ plan }); }
      catch (error) {
        if (error instanceof LegacyImportFailure) {
          writeFileSync(reportPath, `${JSON.stringify(error.report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
          assertImportCustodyFile(reportPath, canonicalDataDir);
        }
        throw error;
      }
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      assertImportCustodyFile(reportPath, canonicalDataDir);
      const output = {
        schema: 'thoth-mem.import.run.v1',
        data: {
          importId: report.importId,
          committed: report.committed,
          duplicate: report.duplicate,
          counts: importDispositionTotals(report.dispositions),
          reasonCounts: report.reasonCounts,
          artifacts: {
            planPath,
            reportPath,
            backupPath: report.artifacts.backupPath,
            recoveryBundlePath: report.artifacts.recoveryBundlePath,
          },
        },
      };
      if (parsedRun.json) process.stdout.write(`${JSON.stringify(output)}\n`);
      else {
        const counts = output.data.counts;
        const totalRows = counts.imported + counts.linked + counts.quarantined + counts.skipped;
        process.stdout.write(`${[
          'Outcome: SUCCESS - legacy import completed and committed.',
          `Rows: total=${totalRows}; imported=${counts.imported}; linked=${counts.linked}; quarantined=${counts.quarantined}; skipped=${counts.skipped}`,
          `Non-imported rows: quarantined=${counts.quarantined}; skipped=${counts.skipped}. They were accounted for in the report and did not prevent the commit.`,
          `Replay: ${output.data.duplicate ? 'yes - the existing committed import was reused without adding duplicate rows' : 'no'}`,
          `Plan: ${planPath}`,
          `Report: ${reportPath}`,
          `Backup (safety artifact): ${report.artifacts.backupPath ?? 'null'}`,
          `Recovery (safety artifact): ${report.artifacts.recoveryBundlePath ?? 'null'}`,
        ].join('\n')}\n`);
      }
      return 0;
    } catch (error) {
      const reportPath = retainedFailureReportPath && existsSync(retainedFailureReportPath) ? retainedFailureReportPath : null;
      const message = (error instanceof Error ? error.message : String(error)).replace(/[\r\n\t]+/gu, ' ').slice(0, 400);
      const nextAction = (error instanceof LegacyImportFailure && error.code === 'TARGET_LOCKED') || /locked|busy/iu.test(message)
        ? 'Close all hosts using the target and rerun the same command.'
        : null;
      process.stderr.write(`${[
        'Outcome: FAILED - legacy import was not committed.',
        `Reason: ${message}`,
        ...(reportPath ? [`Report: ${reportPath}`] : []),
        ...(nextAction ? [`Next action: ${nextAction}`] : []),
      ].join('\n')}\n`);
      return 1;
    }
  }
  const parsedImport = importPlanArguments(args, commandIndex);
  if (!parsedImport) { process.stderr.write('import-legacy plan requires exact --source, --target, and --plan values with no duplicate or unknown options\n'); return 2; }
  const planPath = resolve(parsedImport.plan);
  try {
    if (existsSync(planPath)) throw new Error('Import plan path must be absent');
    const mapping = parsedImport.map ? parseMappingManifest(JSON.parse(readFileSync(resolve(parsedImport.map), 'utf8'))) : null;
    const plan = planLegacyImport({ sourcePath: resolve(parsedImport.source), targetPath: resolve(parsedImport.target), mapping });
    writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    return 0;
  } catch (error) {
    process.stderr.write(`Import planning failed: ${(error instanceof Error ? error.message : String(error)).replace(/[\r\n\t]+/gu, ' ').slice(0, 500)}\n`);
    return 1;
  }
}
