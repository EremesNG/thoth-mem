import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { allocateImportArtifacts, cloneBackupToCandidate, closeCandidateForPublication, createVerifiedTargetBackup, publishCandidate } from '../../src/memory-core/import/backup.js';
import { applyLegacyImport, planLegacyImport, writeLegacyImportCandidate } from '../../src/memory-core/import/legacy-v1.js';
import { MemoryService } from '../../src/memory-core/service.js';

const source = { key: 'path:/legacy-source', name: 'Source' };
const target = { key: 'git:merge-target', name: 'Target' };
const sourceGitKey = 'git:merge-source';
const refusal = { code: 'PLAN_INVALID', message: 'Legacy import cannot target a merged project; import before merging.' };
const topic = 'merge-topic';
const older = '2024-01-01T00:00:00.000Z';
const newer = '2024-02-01T00:00:00.000Z';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(legacyProject: string) {
  const root = mkdtempSync(join(tmpdir(), 'thoth-import-merge-'));
  roots.push(root);
  const targetDir = join(root, 'current');
  mkdirSync(targetDir);
  const sourcePath = join(root, 'legacy.sqlite');
  const targetPath = join(targetDir, 'memory.sqlite');
  const legacy = new Database(sourcePath);
  try {
    legacy.exec(`
      CREATE TABLE sessions(id TEXT PRIMARY KEY,project TEXT,started_at TEXT);
      CREATE TABLE user_prompts(id INTEGER PRIMARY KEY);
      CREATE TABLE observations(id INTEGER PRIMARY KEY,session_id TEXT,type TEXT,title TEXT,content TEXT,project TEXT,topic_key TEXT,created_at TEXT);
    `);
    legacy.prepare('INSERT INTO sessions VALUES(?,?,?)').run('legacy-session', legacyProject, older);
    legacy.prepare('INSERT INTO observations VALUES(?,?,?,?,?,?,?,?)').run(1, 'legacy-session', 'decision', 'Imported decision', 'Preserve the imported history.', legacyProject, topic, newer);
  } finally { legacy.close(); }
  const withService = <T>(run: (service: MemoryService) => T) => {
    const service = new MemoryService({ databasePath: targetPath });
    try { return run(service); } finally { service.close(); }
  };
  withService((service) => {
    save(service, source, 'Older source decision', older);
    save(service, target, 'Newer target decision', newer);
  });
  return { targetDir, targetPath, withService, plan: () => planLegacyImport({ sourcePath, targetPath }) };
}

function save(service: MemoryService, project: typeof target, title: string, capturedAt: string) {
  return service.save({ project, evidence: { kind: 'explicit_save', content: title, capturedAt }, memory: { kind: 'decision', title, content: title, topicKey: topic } });
}

function merge(service: MemoryService) {
  return service.mergeProjects({ from: source.key, into: target.key });
}

function mergeWithGitBinding(service: MemoryService) {
  merge(service);
  service.save({ project: { key: sourceGitKey, name: 'Source Git clone', aliases: [source.key] }, evidence: { kind: 'explicit_save', content: 'Dispatch through the merged path.' } });
}

function counts(path: string) {
  const database = new Database(path, { readonly: true, fileMustExist: true });
  try {
    return Object.fromEntries([
      'projects', 'project_merges', 'project_key_bindings', 'sessions', 'evidence', 'memories', 'memory_evidence', 'memory_fts',
      'legacy_imports', 'legacy_project_mappings', 'legacy_import_rows', 'legacy_import_cohorts',
    ].map((table) => [table, database.prepare(`SELECT count(*) FROM ${table}`).pluck().get()]));
  } finally { database.close(); }
}

function directorySnapshot(directory: string): Record<string, unknown> {
  return Object.fromEntries(readdirSync(directory, { withFileTypes: true }).map((entry) => {
    const path = join(directory, entry.name);
    return [entry.name, entry.isDirectory() ? directorySnapshot(path) : createHash('sha256').update(readFileSync(path)).digest('hex')];
  }));
}

function closedTargetSnapshot(targetDir: string) {
  // Opening SQLite to count rows here would create the very sidecars we check for.
  const before = directorySnapshot(targetDir);
  expect(before).not.toHaveProperty('memory.sqlite-wal');
  expect(before).not.toHaveProperty('memory.sqlite-shm');
  return before;
}

describe('legacy import merge boundary', () => {
  it.each([
    ['the merge target', target.key],
    ['the physical merge source', source.key],
    ['a merge binding with no physical project of its own', sourceGitKey],
  ])('refuses to plan an import targeting %s without changing files', (_kind, selector) => {
    const { targetDir, plan, withService } = fixture(selector);
    withService(mergeWithGitBinding);
    const before = closedTargetSnapshot(targetDir);

    expect(plan).toThrow(expect.objectContaining(refusal));
    expect(directorySnapshot(targetDir)).toEqual(before);
  });

  it.each([target.key, source.key, sourceGitKey])('refuses apply without writes when %s becomes a merge target or source after planning', async (selector) => {
    const { targetDir, plan, withService } = fixture(selector);
    const importPlan = plan();
    withService(mergeWithGitBinding);
    const before = closedTargetSnapshot(targetDir);

    await expect(applyLegacyImport({ plan: importPlan })).rejects.toMatchObject({
      ...refusal, report: { committed: false, failure: refusal, receipts: { imports: 0, projects: 0, rows: 0 } },
    });
    expect(directorySnapshot(targetDir)).toEqual(before);
  });

  it('sees a committed merge in the WAL without modifying the live sidecars', async () => {
    const { targetDir, targetPath, plan } = fixture(target.key);
    const importPlan = plan();
    const mainBeforeMerge = directorySnapshot(targetDir)['memory.sqlite'];
    const service = new MemoryService({ databasePath: targetPath });
    try {
      merge(service);
      const before = directorySnapshot(targetDir);
      expect(before['memory.sqlite']).toBe(mainBeforeMerge);
      expect(readFileSync(`${targetPath}-wal`).byteLength).toBeGreaterThan(0);
      expect(before).toHaveProperty('memory.sqlite-shm');

      expect(plan).toThrow(expect.objectContaining(refusal));
      expect(directorySnapshot(targetDir)).toEqual(before);
      await expect(applyLegacyImport({ plan: importPlan })).rejects.toMatchObject(refusal);
      expect(directorySnapshot(targetDir)).toEqual(before);
    } finally { service.close(); }
  });

  it('refuses replay without changing files after a previously imported project merges', async () => {
    const { targetDir, plan, withService } = fixture(target.key);
    const importPlan = plan();
    expect(await applyLegacyImport({ plan: importPlan })).toMatchObject({ committed: true });
    withService(merge);
    const before = closedTargetSnapshot(targetDir);

    await expect(applyLegacyImport({ plan: importPlan })).rejects.toMatchObject(refusal);
    expect(directorySnapshot(targetDir)).toEqual(before);
  });

  it('imports into an unmerged project without interpreting unrelated merge lineage', async () => {
    const unmerged = { key: 'git:unmerged', name: 'Unmerged' };
    const { plan, withService } = fixture(unmerged.key);
    withService((service) => {
      service.save({ project: unmerged, evidence: { kind: 'explicit_save', content: 'Initialize the unmerged project.' } });
      const merged = merge(service);
      expect(merged.collisions).toHaveLength(1);
      service.retract({ id: merged.collisions[0]!.winnerId, evidence: { kind: 'explicit_save', content: 'Retract the merge winner.', capturedAt: merged.mergedAt! } });
    });
    const importPlan = plan();

    expect(await applyLegacyImport({ plan: importPlan })).toMatchObject({
      committed: true, dispositions: { observation: { imported: 1 } }, integrity: { temporalLineage: true, baselinePreserved: true },
    });
    expect(await applyLegacyImport({ plan: importPlan })).toMatchObject({ committed: true, duplicate: true });
  });

  it('refuses to write to a candidate that already contains a merge of the planned project', () => {
    const { targetDir, targetPath, plan, withService } = fixture(target.key);
    const importPlan = plan();
    withService(merge);
    const candidatePath = join(targetDir, 'candidate.sqlite');
    copyFileSync(targetPath, candidatePath);
    const before = counts(candidatePath);

    expect(() => writeLegacyImportCandidate({ plan: importPlan, candidatePath, importedAt: newer })).toThrow(expect.objectContaining(refusal));
    expect(counts(candidatePath)).toEqual(before);
  });

  it('refuses publication when a project merges after candidate preparation', async () => {
    const { targetDir, targetPath, plan, withService } = fixture(target.key);
    const importPlan = plan();
    const artifacts = allocateImportArtifacts(importPlan);
    await createVerifiedTargetBackup(importPlan, artifacts);
    cloneBackupToCandidate(artifacts);
    writeLegacyImportCandidate({ plan: importPlan, candidatePath: artifacts.candidatePath, importedAt: newer });
    closeCandidateForPublication(artifacts.candidatePath);
    withService(merge);
    const before = counts(targetPath);
    const files = readdirSync(targetDir);

    expect(() => publishCandidate(importPlan, artifacts)).toThrow(expect.objectContaining(refusal));
    expect(counts(targetPath)).toEqual(before);
    expect(readdirSync(targetDir)).toEqual(files);
  });
});
