import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { MemoryService } from '../../src/memory-core/service.js';

const current = { key: 'repo:here', name: 'Current' };
const foreign = { key: 'repo:elsewhere', name: 'Foreign' };
const input = { projectKey: current.key, query: 'registry', limit: 4, correlationId: 'scope-fixture' };

function save(service: MemoryService, project: typeof current, index: number, content = `Use registry mirror ${index}.`, topicKey?: string) {
  return service.save({
    project,
    eventKey: `memory-${index}`,
    evidence: { kind: 'explicit_save', content, capturedAt: `2025-01-0${index + 1}T00:00:00.000Z` },
    memory: { kind: 'decision', title: `Registry mirror ${index}`, content, topicKey },
  }).memory!;
}

function seedDominantCurrent(service: MemoryService) {
  return Array.from({ length: 6 }, (_, index) => save(service, current, index));
}

describe('scoped recall', () => {
  it('returns two current then two foreign when six current and two foreign match at limit four', () => {
    const service = new MemoryService({ databasePath: ':memory:' });
    try {
      const here = seedDominantCurrent(service);
      const there = [save(service, foreign, 0), save(service, foreign, 1)];
      const result = service.recall({ ...input, scope: 'all' });
      expect(result.items.map(({ id, project, lane }) => ({ id, project, lane }))).toEqual([
        { id: here[5]!.id, project: current, lane: 'lexical' },
        { id: here[4]!.id, project: current, lane: 'lexical' },
        { id: there[1]!.id, project: foreign, lane: 'lexical' },
        { id: there[0]!.id, project: foreign, lane: 'lexical' },
      ]);
    } finally { service.close(); }
  });

  it('splits an odd snippet budget current-first without starving foreign recall', () => {
    const service = new MemoryService({ databasePath: ':memory:' });
    try {
      const long = `registry ${'x'.repeat(100)}`;
      const here = save(service, current, 0, long);
      const there = save(service, foreign, 0, long);
      const result = service.recall({ ...input, budgetChars: 65, scope: 'all' });
      expect(result.items.map(({ id, snippet }) => [id, snippet.length])).toEqual([[here.id, 32], [there.id, 31]]);
      expect(result.budget).toMatchObject({ requestedChars: 65, returnedChars: 63 });
    } finally { service.close(); }
  });

  it('returns budget_exhausted when neither pool can deliver a snippet even after backfill', () => {
    const service = new MemoryService({ databasePath: ':memory:' });
    try {
      save(service, current, 0);
      save(service, foreign, 0);
      const result = service.recall({ ...input, budgetChars: 31, scope: 'all' });
      expect(result.items).toEqual([]);
      expect(result.budget).toMatchObject({ requestedChars: 31, returnedChars: 0 });
      expect(result.warnings).toContain('budget_exhausted');
    } finally { service.close(); }
  });

  it('keeps both reserved current slots when a third short foreign hit matches', () => {
    const service = new MemoryService({ databasePath: ':memory:' });
    try {
      const long = `registry ${'x'.repeat(100)}`;
      save(service, current, 0, long);
      save(service, current, 1, long);
      save(service, foreign, 0, 'short');
      save(service, foreign, 1, 'short');
      const delivered = () => service.recall({ ...input, budgetChars: 128, scope: 'all' }).items.map(({ project, snippet }) => [project?.key, snippet.length]);
      const expected = [[current.key, 63], [current.key, 54], [foreign.key, 5], [foreign.key, 5]];
      expect(delivered()).toEqual(expected);

      save(service, foreign, 2, 'short');
      expect(delivered()).toEqual(expected);
    } finally { service.close(); }
  });

  it.each([{ donor: current, recipient: foreign }, { donor: foreign, recipient: current }])('backfills unused item and character quota from $donor.name', ({ donor, recipient }) => {
    const service = new MemoryService({ databasePath: ':memory:' });
    try {
      const short = save(service, donor, 0, 'registry');
      const long = `registry ${'x'.repeat(31)}`; // 40 chars: only one fits in the initial 64-char share.
      const extra = [save(service, recipient, 0, long), save(service, recipient, 1, long), save(service, recipient, 2, long)];
      const ranked = recipient === current ? [extra[2]!.id, extra[1]!.id, extra[0]!.id, short.id] : [short.id, extra[2]!.id, extra[1]!.id, extra[0]!.id];
      const backfilled = service.recall({ ...input, budgetChars: 128, scope: 'all' });
      expect(backfilled.items.map(({ id }) => id)).toEqual(ranked);
      expect(backfilled.budget.returnedChars).toBe(128);
      const constrained = service.recall({ ...input, budgetChars: 100, scope: 'all' });
      expect(constrained.items.map(({ id }) => id)).toEqual(ranked.filter((id) => id !== extra[0]!.id));
      expect(constrained.budget.returnedChars).toBe(88);
    } finally { service.close(); }
  });

  it('uses canonical labels and deduplicates named transitive merge groups, aliases and repeated keys', () => {
    const root = mkdtempSync(join(tmpdir(), 'thoth-scoped-merge-'));
    const service = new MemoryService({ databasePath: join(root, 'memory.sqlite') });
    try {
      const branch = { key: 'git:subject-branch', name: 'Branch' };
      const leaf = { key: 'git:subject-leaf', name: 'Leaf', aliases: ['path:C:/subject-leaf'] };
      const here = save(service, current, 0);
      const rootMemory = save(service, foreign, 0);
      const branchMemory = save(service, branch, 1);
      const leafMemory = save(service, leaf, 2);
      const unrelated = save(service, { key: 'repo:unrelated', name: 'Unrelated' }, 3);
      service.mergeProjects({ from: leaf.key, into: branch.key });
      service.mergeProjects({ from: branch.key, into: foreign.key });

      const result = service.recall({ ...input, scope: { projects: [leaf.aliases[0]!, branch.key, leaf.key, foreign.key, leaf.key, current.key, 'repo:missing', 'repo:missing'] } });
      expect(result.items.map(({ id, project }) => ({ id, project }))).toEqual([
        { id: here.id, project: current },
        { id: leafMemory.id, project: foreign },
        { id: branchMemory.id, project: foreign },
        { id: rootMemory.id, project: foreign },
      ]);
      expect(result.warnings).toEqual(['project_not_found:repo:missing']);
      expect(service.recall({ ...input, query: unrelated.id, scope: 'all' }).items[0]?.id).toBe(unrelated.id);
      expect(service.recall({ ...input, projectKey: leaf.key, scope: { projects: [foreign.key] } }).items.map(({ id, project }) => [id, project])).toEqual([
        [leafMemory.id, foreign], [branchMemory.id, foreign], [rootMemory.id, foreign],
      ]);
    } finally { service.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it.each([[], Array.from({ length: 11 }, (_, index) => `repo:${index}`)].map((projects) => ({ projects })))('rejects named scopes outside the 1–10 key bound', ({ projects }) => {
    const service = new MemoryService({ databasePath: ':memory:' });
    try {
      expect(() => service.recall({ ...input, scope: { projects } })).toThrow(/scope\.projects.*1 to 10/);
    } finally { service.close(); }
  });

  it('reaches foreign strict, relaxed, and the oldest import cohort despite a full current lexical lane', () => {
    const root = mkdtempSync(join(tmpdir(), 'thoth-scoped-cohort-'));
    const path = join(root, 'memory.sqlite');
    const service = new MemoryService({ databasePath: path });
    try {
      const here = Array.from({ length: 6 }, (_, index) => save(service, current, index, `needle zephyr current ${index}`));
      const strict = save(service, foreign, 0, 'needle zephyr strict');
      const relaxed = save(service, foreign, 1, 'needle relaxed');
      const olderImport = save(service, foreign, 2, 'needle zephyr older import');
      const newerImport = save(service, foreign, 3, 'needle zephyr newer import');
      // Seed import receipts directly: the test exercises their effect on the public recall lane.
      const database = new Database(path);
      try {
        const importRun = database.prepare("INSERT INTO legacy_imports VALUES(?,?,'{}',?,?,?,?,'legacy-v1','committed',?)");
        const cohort = database.prepare('INSERT INTO legacy_import_cohorts VALUES(?,?)');
        const receipt = database.prepare("INSERT INTO legacy_import_rows VALUES(?,'observation',?,0,?,NULL,'imported','imported',?,NULL,NULL,?,?)");
        for (const [index, memory] of [olderImport, newerImport].entries()) {
          const importId = `import-${index}`;
          const hash = String(index).repeat(64);
          importRun.run(importId, hash, hash, hash, hash, hash, memory.createdAt);
          cohort.run(importId, index + 1);
          receipt.run(importId, memory.id, hash, memory.projectId, memory.id, memory.createdAt);
        }
      } finally { database.close(); }

      const result = service.recall({ ...input, query: 'needle zephyr', limit: 7, scope: { projects: [foreign.key] } });
      expect(result.items.map(({ id, lane }) => [id, lane])).toEqual([
        ...[here[5]!, here[4]!, here[3]!, here[2]!].map(({ id }) => [id, 'lexical']),
        [strict.id, 'lexical'], [relaxed.id, 'lexical'], [olderImport.id, 'lexical'],
      ]);
      const wider = service.recall({ ...input, query: 'needle zephyr', limit: 10, scope: 'all' });
      expect(wider.items.map(({ id }) => id)).toEqual([
        ...[here[5]!, here[4]!, here[3]!, here[2]!, here[1]!].map(({ id }) => id), strict.id, relaxed.id, olderImport.id, newerImport.id,
      ]);
    } finally { service.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps exact topic keys ahead of lexical hits within each pool', () => {
    const service = new MemoryService({ databasePath: ':memory:' });
    try {
      const exactHere = save(service, current, 0, 'Choose this mirror.', 'registry/path');
      const exactThere = save(service, foreign, 1, 'Try this alternative.', 'registry/path');
      const lexicalHere = save(service, current, 2, 'The registry path has a mirror.');
      const lexicalThere = save(service, foreign, 3, 'The registry path has a mirror.');
      const result = service.recall({ ...input, query: 'registry/path', scope: 'all' });
      expect(result.items.map(({ id, lane }) => [id, lane])).toEqual([
        [exactHere.id, 'structured'], [lexicalHere.id, 'lexical'],
        [exactThere.id, 'structured'], [lexicalThere.id, 'lexical'],
      ]);
    } finally { service.close(); }
  });

  it('keeps unscoped recall project-local and the complete serialization byte-identical to the baseline', () => {
    const service = new MemoryService({ databasePath: ':memory:' });
    try {
      const here = seedDominantCurrent(service);
      const unrelated = save(service, foreign, 7);
      const result = service.recall(input);
      expect(result.items.map(({ id }) => id)).toEqual([here[5]!.id, here[4]!.id, here[3]!.id, here[2]!.id]);
      expect(service.recall({ ...input, query: unrelated.id }).items).toEqual([]);
      expect(JSON.stringify(result)).toMatchSnapshot();
    } finally { service.close(); }
  });
});
