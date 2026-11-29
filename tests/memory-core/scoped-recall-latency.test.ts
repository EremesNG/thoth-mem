import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { expect, it } from 'vitest';

import { MemoryService } from '../../src/memory-core/service.js';
import { seedProjectScaleRows } from './project-scale-fixture.js';

it('recalls across 20,000 file-backed memories in 50 projects at p95 below 250 ms', () => {
  const root = mkdtempSync(join(tmpdir(), 'thoth-scoped-recall-scale-'));
  const path = join(root, 'memory.sqlite');
  const service = new MemoryService({ databasePath: path });
  const commonToken = 'sharedbroadtoken';
  const at = '2025-01-01T00:00:00.000Z';
  try {
    const fixture = new Database(path);
    try {
      fixture.pragma('foreign_keys = ON');
      const insertProject = fixture.prepare('INSERT INTO projects VALUES(?,?,?,NULL,?,?)');
      fixture.transaction(() => {
        for (let index = 0; index < 50; index++) {
          const id = `project-${index}`;
          insertProject.run(id, `repo:scale-${index}`, `Scale ${index}`, at, at);
          seedProjectScaleRows(fixture, id, 400, at, { idPrefix: `${id}-`, commonToken });
        }
      })();
      expect(fixture.prepare('SELECT count(*) FROM memories').pluck().get()).toBe(20_000);
      const matchingCounts = fixture.prepare('SELECT count(*) FROM memory_fts WHERE memory_fts MATCH ? GROUP BY project_id').pluck().all(commonToken);
      expect(matchingCounts).toEqual(Array.from({ length: 50 }, () => 40));
    } finally { fixture.close(); }

    const input = { projectKey: 'repo:scale-0', query: commonToken, scope: 'all' as const, limit: 10 };
    for (let run = 0; run < 5; run++) {
      const { items } = service.recall(input);
      expect(items).toHaveLength(10);
      expect(items.every(({ lane }) => lane === 'lexical')).toBe(true);
      expect(items.slice(0, 5).every(({ project }) => project?.key === input.projectKey)).toBe(true);
      expect(items.slice(5).every(({ project }) => project && project.key !== input.projectKey)).toBe(true);
    }
    const samples = Array.from({ length: 30 }, () => {
      const start = performance.now();
      service.recall(input);
      return performance.now() - start;
    }).sort((left, right) => left - right);
    const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
    console.info(`Scoped recall p95: ${p95.toFixed(2)} ms (30 samples, 5 warmups)`);
    expect(p95).toBeLessThan(250);
  } finally { service.close(); rmSync(root, { recursive: true, force: true }); }
}, 15_000);
