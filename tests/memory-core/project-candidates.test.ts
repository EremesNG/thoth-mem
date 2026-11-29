import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { expect, it } from 'vitest';

import type { ProjectIdentityInput } from '../../src/memory-core/contracts.js';
import { MemoryService, type ProjectMergeCandidate } from '../../src/memory-core/service.js';

const remote = 'github.com/owner/repo';

function project(name: string, rootCommits = ['root-a'], origin = remote): ProjectIdentityInput {
  return { key: `git:${name}`, name, fingerprints: { remote: origin, rootCommits } };
}

function enroll(service: MemoryService, project: ProjectIdentityInput, admitted = true): string {
  return service.lifecycle({ operation: 'recover', harness: 'codex', project, rootSessionKey: 'candidate-start', eventKey: 'start' }, admitted).projectId;
}

it('lists a data-holding caller and its separate empty remote match', () => {
  const service = new MemoryService({ databasePath: ':memory:' });
  try {
    const clone = project('with-data', ['root-b', 'root-c']);
    const original = project('original', ['root-a', 'root-b']);
    const cloneId = service.save({ project: clone, evidence: { kind: 'explicit_save', content: 'Already owns evidence' } }).projectId;
    const originalId = enroll(service, original);
    expect(enroll(service, clone)).toBe(cloneId);

    expect(service.projectMergeCandidates()).toEqual([{
      remote, reason: 'data_holding', projectCount: 2,
      projects: [
        { key: original.key, name: original.name, id: originalId, hasData: false },
        { key: clone.key, name: clone.name, id: cloneId, hasData: true },
      ],
    }]);
  } finally { service.close(); }
});

it('reports disjoint roots for a pair but never uses roots to break a remote tie', () => {
  const service = new MemoryService({ databasePath: ':memory:' });
  try {
    const original = project('original');
    enroll(service, original);
    service.save({ project: original, evidence: { kind: 'explicit_save', content: 'Original evidence' } });
    enroll(service, project('unrelated-history', ['root-b']));
    expect(service.projectMergeCandidates()).toMatchObject([{ remote, reason: 'disjoint_roots', projectCount: 2 }]);

    enroll(service, project('ambiguous-caller'));
    expect(service.projectMergeCandidates()).toMatchObject([{
      remote, reason: 'ambiguous_remote', projectCount: 3,
      projects: [{ key: 'git:ambiguous-caller' }, { key: 'git:original' }, { key: 'git:unrelated-history' }],
    }]);
  } finally { service.close(); }
});

it('folds merged fingerprints and data into the final target and ignores stale bound-key observations without writing', () => {
  const directory = mkdtempSync(join(tmpdir(), 'thoth-candidates-'));
  try {
    const path = join(directory, 'memory.sqlite');
    const service = new MemoryService({ databasePath: path });
    const source = project('source');
    const middle = project('middle');
    const target = project('target');
    const other = project('other', ['stale-root']);
    let expected: ProjectMergeCandidate[];
    try {
      enroll(service, project('bound-shadow', ['stale-root']));
      const sourceId = enroll(service, source);
      expect(enroll(service, project('bound-shadow'))).toBe(sourceId);
      expect(service.projectMergeCandidates()).toEqual([]);
      service.save({ project: source, evidence: { kind: 'explicit_save', content: 'Historical evidence' } });
      const otherId = enroll(service, other);
      const middleId = enroll(service, middle);
      const targetId = enroll(service, target, false);
      expect(service.projectMergeCandidates()).toMatchObject([{
        remote, reason: 'ambiguous_remote', projectCount: 3, projects: [{ id: middleId }, { id: otherId }, { id: sourceId }],
      }]);

      const database = new Database(path);
      try {
        const at = '2026-01-01T00:00:00.000Z';
        const merge = database.prepare('INSERT INTO project_merges VALUES(?,?,?)');
        const bind = database.prepare("INSERT INTO project_key_bindings VALUES(?,?,'merge',?)");
        merge.run(sourceId, middleId, at);
        bind.run(source.key, middleId, at);
        merge.run(middleId, targetId, at);
        bind.run(middle.key, targetId, at);
      } finally { database.close(); }
      expected = [{
        remote, reason: 'disjoint_roots', projectCount: 2,
        projects: [
          { key: other.key, name: other.name, id: otherId, hasData: false },
          { key: target.key, name: target.name, id: targetId, hasData: true },
        ],
      }];
    } finally { service.close(); }

    const before = readFileSync(path);
    const readonly = new MemoryService({ databasePath: path, readonly: true });
    try {
      expect(readonly.projectMergeCandidates()).toEqual(expected);
      expect(readonly.projectMergeCandidates()).toEqual(expected);
    } finally { readonly.close(); }
    expect(readFileSync(path).equals(before)).toBe(true);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it('bounds both the ordered remote groups and the projects per group', () => {
  const service = new MemoryService({ databasePath: ':memory:' });
  try {
    for (let index = 100; index >= 0; index--) {
      const suffix = String(index).padStart(3, '0');
      const origin = `github.com/owner/repo-${suffix}`;
      enroll(service, project(`first-${suffix}`, ['root-a'], origin));
      enroll(service, project(`second-${suffix}`, ['root-b'], origin));
      if (index === 0) {
        for (let item = 99; item >= 0; item--) {
          enroll(service, project(`extra-${String(item).padStart(2, '0')}`, ['root-c'], origin));
        }
      }
    }

    const candidates = service.projectMergeCandidates();
    expect(candidates).toHaveLength(100);
    expect(candidates[0]).toMatchObject({ remote: 'github.com/owner/repo-000', reason: 'ambiguous_remote', projectCount: 102 });
    expect(candidates[0]?.projects.map(({ key }) => key)).toEqual(
      Array.from({ length: 100 }, (_, index) => `git:extra-${String(index).padStart(2, '0')}`),
    );
    expect(candidates.at(-1)?.remote).toBe('github.com/owner/repo-099');
  } finally { service.close(); }
});
