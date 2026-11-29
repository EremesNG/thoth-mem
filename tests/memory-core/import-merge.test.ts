import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { applyLegacyImport, planLegacyImport } from '../../src/memory-core/import/legacy-v1.js';
import { MemoryService } from '../../src/memory-core/service.js';

const source = { key: 'git:merge-source', name: 'Source', aliases: ['path:/legacy-source'] };
const target = { key: 'git:merge-target', name: 'Target' };
const unrelated = { key: 'git:unrelated', name: 'Unrelated' };
const topic = 'merge-topic';
const older = '2024-01-01T00:00:00.000Z';
const newer = '2024-02-01T00:00:00.000Z';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(seed: (service: MemoryService, targetPath: string) => void, legacyProject = target.key) {
  const root = mkdtempSync(join(tmpdir(), 'thoth-import-merge-'));
  roots.push(root);
  const sourcePath = join(root, 'legacy.sqlite');
  const targetPath = join(root, 'memory.sqlite');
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
  const service = new MemoryService({ databasePath: targetPath });
  try { seed(service, targetPath); } finally { service.close(); }
  return {
    targetPath,
    plan: () => planLegacyImport({ sourcePath, targetPath }),
  };
}

function save(service: MemoryService, project: typeof target, title: string, capturedAt = older) {
  return service.save({ project, evidence: { kind: 'explicit_save', content: title, capturedAt }, memory: { kind: 'decision', title, content: title, topicKey: topic } }).memory!;
}

function merge(service: MemoryService) {
  return service.mergeProjects({ from: source.key, into: target.key });
}

describe('legacy import into merged projects', () => {
  it('keeps the existing group winner current and imports the colliding revision as history', async () => {
    const { targetPath, plan } = fixture((service) => {
      save(service, source, 'Existing source winner');
      save(service, unrelated, 'Unrelated winner');
      service.save({ project: target, evidence: { kind: 'explicit_save', content: 'Initialize the target.' } });
      merge(service);
    });
    const importPlan = plan();
    expect(await applyLegacyImport({ plan: importPlan })).toMatchObject({ committed: true, integrity: { temporalLineage: true, baselinePreserved: true } });
    expect(await applyLegacyImport({ plan: importPlan })).toMatchObject({ committed: true, duplicate: true, integrity: { temporalLineage: true } });
    const reader = new MemoryService({ databasePath: targetPath, readonly: true });
    try {
      expect(reader.recall({ projectKey: target.key, query: topic }).items.map((item) => item.title)).toEqual(['Existing source winner']);
      expect(reader.recall({ projectKey: target.key, query: topic, history: true }).items).toEqual(expect.arrayContaining([
        expect.objectContaining({ title: 'Imported decision', status: 'historical' }),
      ]));
      expect(reader.recall({ projectKey: unrelated.key, query: topic, history: true }).items.map((item) => item.title)).toEqual(['Unrelated winner']);
    } finally { reader.close(); }
  });

  it('rejects a second current winner during committed replay verification', async () => {
    const { targetPath, plan } = fixture((service) => {
      save(service, source, 'Existing source winner');
      service.save({ project: target, evidence: { kind: 'explicit_save', content: 'Initialize the target.' } });
      merge(service);
    });
    const importPlan = plan();
    const report = await applyLegacyImport({ plan: importPlan });
    const database = new Database(targetPath);
    try {
      database.prepare(`
        UPDATE memories SET status='current',invalid_at=NULL
        WHERE id=(SELECT memory_id FROM legacy_import_rows WHERE import_id=? AND source_entity='observation')
      `).run(report.importId);
    } finally { database.close(); }
    await expect(applyLegacyImport({ plan: importPlan })).rejects.toMatchObject({ code: 'PLAN_STALE', message: expect.stringContaining('temporalLineage') });
  });

  it('verifies an existing merge-resolved collision without rewriting its history', async () => {
    const { plan } = fixture((service) => {
      const loser = save(service, source, 'Older source decision');
      const winner = save(service, target, 'Newer target decision', newer);
      expect(merge(service).collisions).toEqual([{ topicKey: topic, winnerId: winner.id, supersededIds: [loser.id] }]);
    });
    expect(await applyLegacyImport({ plan: plan() })).toMatchObject({ committed: true, integrity: { temporalLineage: true, baselinePreserved: true } });
  });

  it('rejects an orphan supersession when the same-topic peer was retracted before a zero-collision merge', async () => {
    const { plan } = fixture((service, targetPath) => {
      const loser = save(service, source, 'Source decision');
      const peer = save(service, target, 'Newer target decision', newer);
      service.retract({ id: peer.id, evidence: { kind: 'explicit_save', content: 'Retract before merge.', capturedAt: '2024-03-01T00:00:00.000Z' } });
      const merged = merge(service);
      expect(merged.collisions).toEqual([]);
      expect(service.get({ id: loser.id }).record).toMatchObject({ status: 'current', invalidAt: null });

      const database = new Database(targetPath);
      try {
        database.prepare("UPDATE memories SET status='superseded',invalid_at=? WHERE id=?").run(merged.mergedAt!, loser.id);
      } finally { database.close(); }
    });
    await expect(applyLegacyImport({ plan: plan() })).rejects.toMatchObject({ code: 'INTEGRITY_FAILED', message: expect.stringContaining('temporalLineage') });
  });

  it('verifies a merge collision when its winner was retracted after the merge', async () => {
    const { plan } = fixture((service) => {
      const loser = save(service, source, 'Older source decision');
      const winner = save(service, target, 'Newer target decision', newer);
      const merged = merge(service);
      expect(merged.collisions).toEqual([{ topicKey: topic, winnerId: winner.id, supersededIds: [loser.id] }]);
      const capturedAt = new Date(Date.parse(merged.mergedAt!) + 1).toISOString();
      service.retract({ id: winner.id, evidence: { kind: 'explicit_save', content: 'Retract after merge.', capturedAt } });
    });
    const importPlan = plan();
    expect(await applyLegacyImport({ plan: importPlan })).toMatchObject({ committed: true, integrity: { temporalLineage: true, baselinePreserved: true } });
    expect(await applyLegacyImport({ plan: importPlan })).toMatchObject({ committed: true, duplicate: true, integrity: { temporalLineage: true } });
  });

  it('verifies explicit supersession across members after a merge', async () => {
    const { plan } = fixture((service) => {
      const winner = save(service, source, 'Existing source winner');
      service.save({ project: target, evidence: { kind: 'explicit_save', content: 'Initialize the target.' } });
      const merged = merge(service);
      const replacement = save(service, target, 'Replacement under target', merged.mergedAt!);
      expect(replacement.supersedesId).toBe(winner.id);
    });
    expect(await applyLegacyImport({ plan: plan() })).toMatchObject({ committed: true, integrity: { temporalLineage: true, baselinePreserved: true } });
  });

  it.each(['unrelated successor', 'unrelated merge-time winner'])('does not accept a forged supersession with an %s', async (mode) => {
    const { plan } = fixture((service, targetPath) => {
      const loser = save(service, source, 'Forged loser');
      service.save({ project: target, evidence: { kind: 'explicit_save', content: 'Initialize the target.' } });
      const mergedAt = merge(service).mergedAt!;
      const peer = save(service, unrelated, 'Unrelated winner', mergedAt);
      const database = new Database(targetPath);
      try {
        database.prepare("UPDATE memories SET status='superseded',invalid_at=? WHERE id=?").run(mergedAt, loser.id);
        if (mode === 'unrelated successor') database.prepare('UPDATE memories SET supersedes_id=? WHERE id=?').run(loser.id, peer.id);
      } finally { database.close(); }
    });
    await expect(applyLegacyImport({ plan: plan() })).rejects.toMatchObject({ code: 'INTEGRITY_FAILED', message: expect.stringContaining('temporalLineage') });
  });

  it('writes to the canonical target when the exact legacy selector is a merged source alias', async () => {
    let targetId: string;
    const { targetPath, plan } = fixture((service) => {
      service.save({ project: source, evidence: { kind: 'explicit_save', content: 'Initialize the source.' } });
      targetId = service.save({ project: target, evidence: { kind: 'explicit_save', content: 'Initialize the target.' } }).projectId;
      save(service, unrelated, 'Unrelated winner');
      merge(service);
    }, source.aliases[0]!);
    expect(await applyLegacyImport({ plan: plan() })).toMatchObject({ committed: true, integrity: { temporalLineage: true } });
    const reader = new MemoryService({ databasePath: targetPath, readonly: true });
    try {
      const [item] = reader.recall({ projectKey: target.key, query: topic }).items;
      expect(item).toMatchObject({ title: 'Imported decision', status: 'current' });
      expect(reader.get({ id: item!.id }).record).toMatchObject({ projectId: targetId! });
    } finally { reader.close(); }
  });
});
