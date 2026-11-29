import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { expect, it } from 'vitest';

import { MemoryService } from '../../src/memory-core/service.js';
import { stableUuid } from '../../src/memory-core/sqlite/ledger.js';

const session = { rootSessionKey: 'historic-pair', harness: 'codex' as const };
const fingerprints = { remote: 'github.com/owner/repo', rootCommits: ['root-a'] };

type Project = { key: string; name: string; aliases?: string[]; fingerprints?: typeof fingerprints };

function fixture(memory: MemoryService, project: Project, at: string, summarize = true) {
  const saved = memory.save({
    project, session,
    evidence: { kind: 'explicit_save', content: `Support for the ${project.name} registry`, capturedAt: at },
    memory: { kind: 'decision', title: `${project.name} registry`, content: `Use the ${project.name} registry for builds.`, topicKey: `${project.name}/registry` },
  });
  const observation = memory.submitObservation({
    project, session, eventKey: 'candidate',
    observation: {
      kind: 'fact', scope: 'session', title: `${project.name} registry`, claim: `The ${project.name} build uses a registry.`,
      proposedMemory: { kind: 'discovery', title: `${project.name} registry`, content: `Use the ${project.name} registry.` },
      coverage: { fromSequence: 1, toSequence: 1 }, supportIds: [saved.evidence.id], generator: { kind: 'root_agent', name: 'codex' },
    },
  }).observation;
  const summary = summarize ? memory.deriveAndPersistSessionSummary(saved.sessionId!) : null;
  return { saved, observation, summary };
}

it('scopes recall, context, timeline, summaries, and observations to a transitive merge group', () => {
  const root = mkdtempSync(join(tmpdir(), 'thoth-project-group-'));
  const path = join(root, 'memory.sqlite');
  const service = new MemoryService({ databasePath: path });
  const target = { key: 'git:target', name: 'target' };
  const source = { key: 'git:source', name: 'source', aliases: ['path:C:/source'], fingerprints };
  const ancestor = { key: 'git:ancestor', name: 'ancestor', fingerprints };
  const unrelated = { key: 'git:unrelated', name: 'unrelated' };
  try {
    const a = fixture(service, target, '2025-01-01T00:00:00Z');
    const b = fixture(service, source, '2025-01-02T00:00:00Z');
    const c = fixture(service, ancestor, '2025-01-03T00:00:00Z');
    const control = fixture(service, unrelated, '2025-01-04T00:00:00Z');
    const database = new Database(path);
    try {
      const into = database.prepare('INSERT INTO project_merges VALUES(?,?,?)');
      into.run(b.saved.projectId, a.saved.projectId, '2025-01-05T00:00:00Z');
      into.run(c.saved.projectId, b.saved.projectId, '2025-01-05T00:00:00Z');
      const observe = database.prepare('INSERT INTO project_fingerprints VALUES(?,?,?,?,?)');
      for (const id of [b.saved.projectId, c.saved.projectId]) {
        observe.run(id, 'remote', fingerprints.remote, '2025-01-05T00:00:00Z', '2025-01-05T00:00:00Z');
        observe.run(id, 'root_commit', fingerprints.rootCommits[0], '2025-01-05T00:00:00Z', '2025-01-05T00:00:00Z');
      }
      database.prepare("INSERT INTO project_key_bindings VALUES(?,?,'merge',?)").run('git:source-binding', b.saved.projectId, '2025-01-05T00:00:00Z');
    } finally { database.close(); }

    const memoryIds = [a, b, c].map((item) => item.saved.memory!.id).sort();
    const observationIds = [a, b, c].map((item) => item.observation.id).sort();
    const summaryIds = [a, b, c].map((item) => item.summary!.id).sort();
    for (const projectKey of [target.key, source.key, ancestor.key, source.aliases[0]!, 'git:source-binding']) {
      expect(service.recall({ projectKey, query: 'registry' }).items.map(({ id }) => id).sort()).toEqual(memoryIds);
      expect(service.recall({ projectKey, query: c.saved.memory!.id }).items[0]?.id).toBe(c.saved.memory!.id);
      expect(service.recall({ projectKey, query: control.saved.memory!.id }).items).toEqual([]);
      expect(service.context({ projectKey, ...session }).selectedMemoryIds.slice().sort()).toEqual(memoryIds);
      expect(service.projectSummaries({ projectKey, ...session }).items.map(({ id }) => id).sort()).toEqual(summaryIds);
      expect(service.listObservations({ projectKey, ...session }).items.map(({ id }) => id).sort()).toEqual(observationIds);
      const page = service.timeline({ projectKey, limit: 1 });
      expect(page.items.map(({ id }) => id)).toEqual([c.saved.memory!.id]);
      expect(service.timeline({ projectKey, cursor: page.nextCursor! }).items.map(({ id }) => id)).toEqual([b.saved.memory!.id, a.saved.memory!.id]);
    }
    expect(service.context({ projectKey: unrelated.key, ...session }).selectedMemoryIds).toEqual([control.saved.memory!.id]);
    expect(service.listObservations({ projectKey: unrelated.key, ...session }).items.map(({ id }) => id)).toEqual([control.observation.id]);
    const clone = { key: 'git:fresh', name: 'fresh', fingerprints };
    const recovered = service.lifecycle({ operation: 'recover', project: clone, harness: 'codex', rootSessionKey: 'new-pair', eventKey: 'recover' }, true);
    expect(recovered).toMatchObject({ projectId: a.saved.projectId, projectKey: clone.key, sessionId: stableUuid(`session:${a.saved.projectId}:codex:new-pair`) });
    expect(recovered.recovery?.selectedRecordIds).not.toContain(control.summary!.id);
    expect(recovered.recovery?.selectedSummaryIds).toHaveLength(1);
  } finally { service.close(); rmSync(root, { recursive: true, force: true }); }
});

it('reads the historical predecessor without deriving new evidence under its merged owner and fails closed on cycles', () => {
  const root = mkdtempSync(join(tmpdir(), 'thoth-project-history-'));
  const path = join(root, 'memory.sqlite');
  const service = new MemoryService({ databasePath: path });
  try {
    const source = { key: 'git:history-source', name: 'source' };
    const target = { key: 'git:history-target', name: 'target' };
    const previous = fixture(service, source, '2025-01-03T00:00:00Z', false);
    const enrolled = service.lifecycle({ ...session, operation: 'recover', project: target, eventKey: 'target' });
    const database = new Database(path);
    try {
      const merge = database.prepare('INSERT INTO project_merges VALUES(?,?,?)');
      merge.run(previous.saved.projectId, enrolled.projectId, '2025-01-05T00:00:00Z');
      const before = database.prepare('SELECT count(*) FROM evidence').pluck().get();
      const recover = service.lifecycle({ ...session, operation: 'recover', project: source, eventKey: 'resumed' });
      expect(recover).toMatchObject({ projectKey: source.key, projectId: enrolled.projectId, sessionId: enrolled.sessionId });
      expect(recover.recovery?.selectedMemoryIds).toEqual([previous.saved.memory!.id]);
      expect(database.prepare('SELECT count(*) FROM evidence').pluck().get()).toBe(before);
      merge.run(enrolled.projectId, previous.saved.projectId, '2025-01-05T00:00:00Z');
      expect(() => service.context({ projectKey: source.key })).toThrow(/merge cycle/i);
    } finally { database.close(); }
  } finally { service.close(); rmSync(root, { recursive: true, force: true }); }
});
