import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ProjectIdentityInput } from '../../src/memory-core/contracts.js';
import { MemoryService } from '../../src/memory-core/service.js';
import { ensureProject, stableUuid } from '../../src/memory-core/sqlite/ledger.js';

import { seedProjectScaleRows } from './project-scale-fixture.js';

const roots: string[] = [];

function fixturePath(): string {
  const root = mkdtempSync(join(tmpdir(), 'thoth-project-adoption-'));
  roots.push(root);
  return join(root, 'memory.sqlite');
}

function service(): MemoryService {
  return new MemoryService({ databasePath: fixturePath() });
}

function gitProject(id: string, remote = 'github.com/owner/repo', rootCommits = ['root-a']): ProjectIdentityInput {
  return { key: `git:${id}`, name: id, fingerprints: { remote, rootCommits } };
}

function recover(memory: MemoryService, project: ProjectIdentityInput, admitted = true) {
  return memory.lifecycle({ operation: 'recover', harness: 'codex', project, rootSessionKey: 'clone-session', eventKey: 'clone-start' }, admitted);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('canonical project adoption', () => {
  it('adopts only the first matching path project and makes aliases win over shadowed rows', () => {
    const memory = service();
    try {
      const main = memory.save({
        project: { key: 'path:C:/repo', name: 'repo' },
        evidence: { kind: 'explicit_save', content: 'main evidence' },
        memory: { kind: 'decision', title: 'Main decision', content: 'main canonical content' },
      });
      const linked = memory.save({
        project: { key: 'path:C:/repo-worktree', name: 'repo-worktree' },
        evidence: { kind: 'explicit_save', content: 'linked evidence' },
        memory: { kind: 'decision', title: 'Linked decision', content: 'linked shadow content' },
      });

      const adopted = memory.save({
        project: {
          key: 'git:11111111-1111-4111-8111-111111111111',
          name: 'new hint ignored after adoption',
          aliases: ['path:C:/repo', 'path:C:/repo-worktree'],
        },
        evidence: { kind: 'explicit_save', content: 'post-adoption evidence' },
        memory: { kind: 'decision', title: 'Adopted decision', content: 'post adoption content' },
      });

      expect(adopted.projectId).toBe(main.projectId);
      expect(adopted.projectId).not.toBe(linked.projectId);
      expect(memory.recall({ projectKey: 'path:C:/repo-worktree', query: 'canonical' }).items.map((item) => item.title)).toContain('Main decision');
      expect(memory.recall({ projectKey: 'path:C:/repo-worktree', query: 'shadow' }).items).toEqual([]);
      expect(memory.listProjects()).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: main.projectId,
          key: 'git:11111111-1111-4111-8111-111111111111',
          name: 'repo',
          aliases: ['path:C:/repo', 'path:C:/repo-worktree'],
        }),
        expect.objectContaining({ id: linked.projectId, key: 'path:C:/repo-worktree', shadowed: true }),
      ]));
    } finally { memory.close(); }
  });

  it('renames display metadata idempotently without changing canonical identity or recall', () => {
    const memory = service();
    try {
      const saved = memory.save({
        project: { key: 'git:22222222-2222-4222-8222-222222222222', name: 'Before', aliases: ['path:C:/before'] },
        evidence: { kind: 'explicit_save', content: 'rename evidence' },
        memory: { kind: 'architecture', title: 'Stable identity', content: 'recall survives rename' },
      });
      const before = memory.recall({ projectKey: 'path:C:/before', query: 'survives' }).items;
      expect(memory.renameProject({ selector: 'path:C:/before', name: 'After' })).toEqual({
        projectId: saved.projectId,
        key: 'git:22222222-2222-4222-8222-222222222222',
        oldName: 'Before',
        newName: 'After',
        changed: true,
      });
      expect(memory.renameProject({ selector: 'git:22222222-2222-4222-8222-222222222222', name: 'After' }).changed).toBe(false);
      expect(memory.recall({ projectKey: 'path:C:/before', query: 'survives' }).items).toEqual(before);
      expect(memory.listProjects()).toContainEqual(expect.objectContaining({ key: 'git:22222222-2222-4222-8222-222222222222', name: 'After' }));
      expect(() => memory.renameProject({ selector: 'path:C:/before', name: ' bad\nname ' })).toThrow(/display name/i);
    } finally { memory.close(); }
  });

  it('rolls back adoption when an alias belongs to another canonical project', () => {
    const memory = service();
    try {
      const first = memory.save({ project: { key: 'git:33333333-3333-4333-8333-333333333333', name: 'First', aliases: ['path:C:/collision'] }, evidence: { kind: 'explicit_save', content: 'first' } });
      expect(() => memory.save({ project: { key: 'git:44444444-4444-4444-8444-444444444444', name: 'Second', aliases: ['path:C:/collision'] }, evidence: { kind: 'explicit_save', content: 'second' } })).toThrow(/alias.*another project/i);
      expect(memory.listProjects()).toHaveLength(1);
      expect(memory.listProjects()[0]).toMatchObject({ id: first.projectId, key: 'git:33333333-3333-4333-8333-333333333333' });
    } finally { memory.close(); }
  });

  it('preserves exact non-empty path aliases without trimming', () => {
    const memory = service();
    try {
      const exactAlias = 'path:C:/repository ';
      const canonical = memory.save({
        project: {
          key: 'git:55555555-5555-4555-8555-555555555555',
          name: 'Repository',
          aliases: [exactAlias],
        },
        evidence: { kind: 'explicit_save', content: 'exact alias evidence' },
        memory: { kind: 'discovery', title: 'Exact alias', content: 'trailing space remains part of the alias' },
      });

      expect(memory.listProjects()).toContainEqual(expect.objectContaining({ aliases: [exactAlias] }));
      expect(memory.recall({ projectKey: exactAlias, query: 'trailing space' }).items).toHaveLength(1);
      expect(memory.save({
        project: { key: exactAlias, name: 'Ignored alias hint' },
        evidence: { kind: 'explicit_save', content: 'save through exact alias' },
      }).projectId).toBe(canonical.projectId);
      expect(memory.lifecycle({
        operation: 'recover',
        harness: 'codex',
        project: { key: exactAlias, name: 'Ignored lifecycle alias hint' },
        rootSessionKey: 'exact-alias-session',
        eventKey: 'exact-alias-recover',
      }).projectKey).toBe(exactAlias);
      expect(memory.listProjects()).toHaveLength(1);
      expect(() => memory.save({
        project: { key: 'git:66666666-6666-4666-8666-666666666666', name: 'Invalid', aliases: ['   '] },
        evidence: { kind: 'explicit_save', content: 'invalid whitespace alias' },
      })).toThrow(/path alias is invalid/i);
    } finally { memory.close(); }
  });

  it('rejects unsafe project keys and aliases without committing project rows', () => {
    const memory = service();
    try {
      for (const unsafe of ['   ', 'path:C:/tab\tname', 'path:C:/escape\u001bname', 'path:C:/unit\u001fname', 'path:C:/line\nname', 'path:C:/nul\0name']) {
        expect(() => memory.save({
          project: { key: unsafe, name: 'Unsafe' },
          evidence: { kind: 'explicit_save', content: 'must not persist' },
        })).toThrow(/project_key/i);
        expect(() => memory.save({
          project: { key: 'git:88888888-8888-4888-8888-888888888888', name: 'Unsafe alias', aliases: [unsafe] },
          evidence: { kind: 'explicit_save', content: 'must not persist alias' },
        })).toThrow(/path alias is invalid/i);
      }
      expect(memory.listProjects()).toEqual([]);
    } finally { memory.close(); }
  });

  it('bounds alias inspection without limiting exact alias resolution', () => {
    const memory = service();
    try {
      const aliases = Array.from({ length: 260 }, (_, index) => `path:C:/alias-${String(index).padStart(3, '0')}`);
      memory.save({
        project: {
          key: 'git:99999999-9999-4999-8999-999999999999',
          name: 'Many aliases',
          aliases,
        },
        evidence: { kind: 'explicit_save', content: 'bounded alias evidence' },
        memory: { kind: 'discovery', title: 'Bounded aliases', content: 'all exact aliases continue to resolve' },
      });

      const project = memory.listProjects()[0]!;
      expect(project.aliases).toHaveLength(256);
      expect(project.aliases).toEqual(aliases.slice(0, 256));
      expect(project.aliasCount).toBe(260);
      expect(project.aliasesTruncated).toBe(true);
      expect(memory.recall({ projectKey: aliases[259]!, query: 'continue to resolve' }).items).toHaveLength(1);
    } finally { memory.close(); }
  });
});

describe('admitted Git fingerprints', () => {
  it('binds a fresh key and echoes that key with a canonical session and prior memory', () => {
    const memory = service();
    try {
      const original = gitProject('original');
      const clone = gitProject('fresh-clone');
      const enrolled = recover(memory, original);
      const prior = memory.save({ project: original, evidence: { kind: 'explicit_save', content: 'foundation' }, memory: { kind: 'decision', title: 'Use the shared registry', content: 'Use the shared registry for builds.' } });
      const recovered = recover(memory, clone);
      expect(recovered).toMatchObject({ projectId: enrolled.projectId, projectKey: clone.key, projectName: original.name, sessionId: stableUuid(`session:${enrolled.projectId}:codex:clone-session`) });
      expect(recovered.recovery?.context).toContain(`project_key=${clone.key}; project_name=${original.name}`);
      expect(recovered.recovery?.selectedMemoryIds).toEqual([prior.memory!.id]);
      const captured = memory.lifecycle({ operation: 'capture_root', harness: 'codex', project: clone, rootSessionKey: 'clone-session', eventKey: 'capture', content: 'Record activity under the canonical project.' });
      expect(captured).toMatchObject({ projectId: enrolled.projectId, projectKey: clone.key, sessionId: recovered.sessionId });
      expect(memory.get({ id: captured.evidenceId! }).record).toMatchObject({ projectId: enrolled.projectId, sessionId: recovered.sessionId });
      expect(memory.recall({ projectKey: clone.key, query: 'registry' }).items.map(({ id }) => id)).toEqual([prior.memory!.id]);
      expect(memory.listProjects()).toHaveLength(1);
    } finally { memory.close(); }
  });
});

describe('fingerprint admission and refusal', () => {
  it('accepts a unique remote without shared root observations and refreshes last seen', () => {
    const path = fixturePath();
    const memory = new MemoryService({ databasePath: path });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2025-01-01T00:00:00.000Z'));
      const original = recover(memory, gitProject('original', undefined, []));
      vi.setSystemTime(new Date('2025-01-02T00:00:00.000Z'));
      expect(recover(memory, gitProject('first-clone')).projectId).toBe(original.projectId);
      vi.setSystemTime(new Date('2025-01-03T00:00:00.000Z'));
      expect(recover(memory, gitProject('second-clone', undefined, [])).projectId).toBe(original.projectId);
      const inspect = new Database(path, { readonly: true });
      try {
        expect(inspect.prepare('SELECT fingerprint_kind,first_seen_at,last_seen_at FROM project_fingerprints WHERE project_id=? ORDER BY fingerprint_kind').all(original.projectId)).toEqual([
          { fingerprint_kind: 'remote', first_seen_at: '2025-01-01T00:00:00.000Z', last_seen_at: '2025-01-03T00:00:00.000Z' },
          { fingerprint_kind: 'root_commit', first_seen_at: '2025-01-02T00:00:00.000Z', last_seen_at: '2025-01-02T00:00:00.000Z' },
        ]);
      } finally { inspect.close(); }
    } finally { vi.useRealTimers(); memory.close(); }
  });

  it('binds an already-empty key without moving its row or path alias', () => {
    const path = fixturePath();
    const memory = new MemoryService({ databasePath: path });
    const clone = { ...gitProject('empty-clone'), aliases: ['path:C:/empty-clone'] };
    try {
      const empty = recover(memory, { ...clone, fingerprints: { remote: 'github.com/old/remote' } });
      const original = gitProject('original');
      const owner = recover(memory, original);
      expect(recover(memory, clone).projectId).toBe(owner.projectId);
      const saved = memory.save({ project: clone, evidence: { kind: 'explicit_save', content: 'registry note' }, memory: { kind: 'decision', title: 'Registry', content: 'Use the registry.' } });
      expect(memory.recall({ projectKey: clone.aliases[0]!, query: 'registry' }).items.map(({ id }) => id)).toEqual([saved.memory!.id]);
      const inspect = new Database(path, { readonly: true });
      try {
        expect(inspect.prepare('SELECT id FROM projects WHERE identity_key=?').pluck().get(clone.key)).toBe(empty.projectId);
        expect(inspect.prepare('SELECT project_id FROM project_aliases WHERE alias_key=?').pluck().get(clone.aliases[0])).toBe(empty.projectId);
        expect(inspect.prepare('SELECT binding_kind FROM project_key_bindings WHERE binding_key=? AND project_id=?').pluck().get(clone.key, owner.projectId)).toBe('fingerprint');
      } finally { inspect.close(); }
      expect(recover(memory, gitProject('third-clone')).projectId).toBe(owner.projectId);
    } finally { memory.close(); }
  });

  it('ignores unadmitted fingerprints even without an alias collision', () => {
    const path = fixturePath();
    const memory = new MemoryService({ databasePath: path });
    try {
      const owner = recover(memory, gitProject('original'));
      expect(recover(memory, gitProject('untrusted'), false).projectId).not.toBe(owner.projectId);
      const inspect = new Database(path, { readonly: true });
      try {
        expect(inspect.prepare('SELECT DISTINCT project_id FROM project_fingerprints').pluck().all()).toEqual([owner.projectId]);
        expect(inspect.prepare('SELECT binding_key FROM project_key_bindings').all()).toEqual([]);
      } finally { inspect.close(); }
    } finally { memory.close(); }
  });

  it('records a same-path re-clone as a fingerprint binding and refreshes all aliases', () => {
    const path = fixturePath();
    const memory = new MemoryService({ databasePath: path });
    const aliases = ['path:C:/owned', 'path:C:/owned-worktree'];
    const original = { ...gitProject('original'), aliases };
    const clone = { ...gitProject('replacement'), aliases };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const firstSeen = '2025-01-01T00:00:00.000Z';
      const lastSeen = '2025-01-02T00:00:00.000Z';
      vi.setSystemTime(new Date(firstSeen));
      const owner = recover(memory, original);
      vi.setSystemTime(new Date(lastSeen));
      expect(recover(memory, clone).projectId).toBe(owner.projectId);
      expect(memory.listProjects()).toEqual([expect.objectContaining({ id: owner.projectId, key: original.key, aliases })]);
      const inspect = new Database(path, { readonly: true });
      try {
        expect(inspect.prepare('SELECT project_id,binding_kind FROM project_key_bindings WHERE binding_key=?').get(clone.key))
          .toEqual({ project_id: owner.projectId, binding_kind: 'fingerprint' });
        expect(inspect.prepare('SELECT alias_key,project_id,first_seen_at,last_seen_at FROM project_aliases ORDER BY alias_key').all())
          .toEqual(aliases.map((alias) => ({ alias_key: alias, project_id: owner.projectId, first_seen_at: firstSeen, last_seen_at: lastSeen })));
      } finally { inspect.close(); }
    } finally { vi.useRealTimers(); memory.close(); }
  });

  it.each([
    { scenario: 'fingerprints are not admitted', admitted: false, clone: gitProject('untrusted') },
    { scenario: 'origin has no usable remote fingerprint', clone: { ...gitProject('missing-remote'), fingerprints: { rootCommits: ['root-a'] } } },
    { scenario: 'the admitted remote does not match', clone: gitProject('different-remote', 'gitlab.com/other/project') },
    { scenario: 'the roots are disjoint', clone: gitProject('disjoint', 'github.com/owner/repo', ['root-b']) },
    { scenario: 'the remote is ambiguous despite the owned path', clone: gitProject('ambiguous'), competing: gitProject('second-owner', 'github.com/owner/repo', ['root-b']) },
    { scenario: 'another project owns one of the aliases', clone: gitProject('conflict'), competing: { ...gitProject('other', 'gitlab.com/other/project'), aliases: ['path:C:/other'] } },
  ])('fails closed on a same-path re-clone when $scenario', ({ admitted, clone, competing }) => {
    const path = fixturePath();
    const memory = new MemoryService({ databasePath: path });
    const original = { ...gitProject('original'), aliases: ['path:C:/owned'] };
    try {
      const owner = recover(memory, original);
      if (competing) expect(recover(memory, competing).projectId).not.toBe(owner.projectId);
      const before = memory.listProjects();
      const aliases = [...original.aliases, 'path:C:/unused', ...(competing?.aliases ?? [])];
      expect(() => recover(memory, { ...clone, aliases }, admitted)).toThrow(/alias.*another project/i);
      expect(memory.listProjects()).toEqual(before);
      const inspect = new Database(path, { readonly: true });
      try {
        expect(inspect.prepare('SELECT binding_key FROM project_key_bindings').all()).toEqual([]);
      } finally { inspect.close(); }
    } finally { memory.close(); }
  });

  it.each([
    { scenario: 'main first', aliases: ['path:/main', 'path:/linked'] },
    { scenario: 'linked first', aliases: ['path:/linked', 'path:/main'] },
    { scenario: 'main already has an alias row', aliases: ['path:/main', 'path:/linked'], alreadyAliased: true },
  ])('rejects a re-clone with an unrelated exact path key ($scenario)', ({ aliases, alreadyAliased }) => {
    const path = fixturePath();
    const memory = new MemoryService({ databasePath: path });
    try {
      const main = memory.save({
        project: { key: 'path:/main', name: 'Main' },
        evidence: { kind: 'explicit_save', content: 'main registry note' },
        memory: { kind: 'decision', title: 'Main registry', content: 'Use the local registry.' },
      });
      const original = { ...gitProject('original'), aliases: ['path:/linked'] };
      expect(recover(memory, original).projectId).not.toBe(main.projectId);
      const linked = memory.save({
        project: alreadyAliased ? { ...original, aliases } : original,
        evidence: { kind: 'explicit_save', content: 'linked registry note' },
        memory: { kind: 'decision', title: 'Linked registry', content: 'Use the shared registry.' },
      });
      const clone = { ...gitProject('replacement'), aliases };
      expect.soft(() => recover(memory, clone)).toThrow(/alias.*another project/i);
      const prior = alreadyAliased ? linked : main;
      expect.soft(memory.recall({ projectKey: 'path:/main', query: 'registry' }).items.map(({ id }) => id)).toEqual([prior.memory!.id]);
      const inspect = new Database(path, { readonly: true });
      try {
        expect(inspect.prepare('SELECT binding_key FROM project_key_bindings WHERE binding_key=?').get(clone.key)).toBeUndefined();
      } finally { inspect.close(); }
    } finally { memory.close(); }
  });

  it.each<{ scenario: string; clone: ProjectIdentityInput; evidenceOnly?: boolean; competing?: ProjectIdentityInput }>([
    { scenario: 'a shared root but no matching remote', clone: gitProject('unrelated', 'gitlab.com/other/project') },
    { scenario: 'different owner of the same repo name', clone: { ...gitProject('fork', 'github.com/fork-owner/repo'), name: 'original' } },
    { scenario: 'disjoint roots', clone: gitProject('disjoint', 'github.com/owner/repo', ['root-b']) },
    { scenario: 'an evidence-holding clone', clone: gitProject('with-evidence'), evidenceOnly: true },
    {
      scenario: 'two remote candidates despite only one matching root', clone: gitProject('ambiguous'),
      competing: gitProject('second-owner', 'github.com/owner/repo', ['root-b']),
    },
  ])('isolates $scenario', ({ clone, evidenceOnly, competing }) => {
    const memory = service();
    try {
      const original = gitProject('original');
      const owner = recover(memory, original);
      memory.save({ project: original, evidence: { kind: 'explicit_save', content: 'owner evidence' }, memory: { kind: 'decision', title: 'Registry', content: 'Use the registry.' } });
      const evidenceOwner = evidenceOnly
        ? memory.save({ project: clone, evidence: { kind: 'explicit_save', content: 'already owns evidence, without memories' } })
        : undefined;
      const blockedOwners = [owner.projectId];
      if (competing) {
        const second = recover(memory, competing);
        expect(second.projectId).not.toBe(owner.projectId);
        blockedOwners.push(second.projectId);
        memory.save({ project: competing, evidence: { kind: 'explicit_save', content: 'second owner evidence' }, memory: { kind: 'decision', title: 'Second registry', content: 'Use the second registry.' } });
      }
      const rejected = recover(memory, clone);
      expect(blockedOwners).not.toContain(rejected.projectId);
      if (evidenceOwner) expect(rejected.projectId).toBe(evidenceOwner.projectId);
      expect(rejected.recovery?.selectedMemoryIds).toEqual([]);
      expect(memory.recall({ projectKey: clone.key, query: 'registry' }).items).toEqual([]);
      expect(memory.context({ projectKey: clone.key }).items).toEqual([]);
    } finally { memory.close(); }
  });

  it('keeps an existing memory-only caller separate from a unique remote match', () => {
    const path = fixturePath();
    const memory = new MemoryService({ databasePath: path });
    try {
      const original = gitProject('original');
      const owner = recover(memory, original);
      const prior = memory.save({ project: original, evidence: { kind: 'explicit_save', content: 'owner evidence' }, memory: { kind: 'decision', title: 'Registry', content: 'Use the registry.' } });
      const clone = gitProject('memory-only');
      const existing = recover(memory, clone, false);
      const database = new Database(path);
      try {
        // Public saves always attach evidence; seed a stored memory with no evidence to exercise the independent guard.
        database.prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(
          'memory-only', existing.projectId, null, 'decision', 'Use the mirror', 'Use the mirror for builds.',
          'unknown', 'current', '2025-01-01T00:00:00.000Z', null, null, '2025-01-01T00:00:00.000Z',
        );
      } finally { database.close(); }

      const rejected = recover(memory, clone);
      expect(rejected.projectId).toBe(existing.projectId);
      expect(rejected.projectId).not.toBe(owner.projectId);
      expect(rejected.recovery?.selectedMemoryIds).toEqual(['memory-only']);
      expect(memory.recall({ projectKey: clone.key, query: 'registry' }).items).toEqual([]);
      expect(memory.recall({ projectKey: clone.key, query: 'mirror' }).items.map(({ id }) => id)).toEqual(['memory-only']);
      expect(memory.recall({ projectKey: original.key, query: 'mirror' }).items).toEqual([]);
      expect(memory.context({ projectKey: clone.key }).selectedMemoryIds).toEqual(['memory-only']);
      expect(memory.context({ projectKey: original.key }).selectedMemoryIds).toEqual([prior.memory!.id]);
      expect(memory.projectMergeCandidates()).toMatchObject([{
        reason: 'data_holding', projects: [{ key: clone.key, hasData: true }, { key: original.key, hasData: true }],
      }]);
    } finally { memory.close(); }
  });
});

it('binds both concurrent enrollments through independent SQLite writers', async () => {
  const path = fixturePath();
  const memory = new MemoryService({ databasePath: path });
  const original = recover(memory, gitProject('original'));
  memory.close();
  const servicePath = fileURLToPath(new URL('../../src/memory-core/service.ts', import.meta.url));
  const barrier = new SharedArrayBuffer(4);
  const clones = ['racing-clone-a', 'racing-clone-b'].map((id) => gitProject(id));
  const workers = clones.map((project) => new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    require('tsx/cjs');
    const { MemoryService } = require(workerData.servicePath);
    const service = new MemoryService({ databasePath: workerData.path });
    try {
      const barrier = new Int32Array(workerData.barrier);
      if (Atomics.add(barrier, 0, 1) === 0) {
        if (Atomics.wait(barrier, 0, 1, 5000) === 'timed-out') throw new Error('Clone rendezvous timed out');
      } else Atomics.notify(barrier, 0);
      parentPort.postMessage(service.lifecycle({
        operation: 'recover', project: workerData.project, harness: 'codex', rootSessionKey: 'concurrent', eventKey: 'start',
      }, true).projectId);
    } finally { service.close(); }
  `, { eval: true, execArgv: [], workerData: { path, servicePath, barrier, project } }));
  try {
    expect(await Promise.all(workers.map(async (worker) => (await once(worker, 'message'))[0]))).toEqual([original.projectId, original.projectId]);
    const inspect = new Database(path, { readonly: true });
    try {
      expect(inspect.prepare('SELECT binding_key FROM project_key_bindings ORDER BY binding_key').pluck().all()).toEqual(clones.map(({ key }) => key));
      expect(inspect.prepare('SELECT count(*) FROM projects').pluck().get()).toBe(1);
    } finally { inspect.close(); }
  } finally { await Promise.all(workers.map((worker) => worker.terminate())); }
}, 15_000);

it('binds a fresh key on a cold connection to 100,000 evidence rows and 20,000 memories in under 50 ms', () => {
  const path = fixturePath();
  const memory = new MemoryService({ databasePath: path });
  const original = recover(memory, gitProject('original'));
  memory.close();
  const fixture = new Database(path);
  try {
    fixture.transaction(() => seedProjectScaleRows(fixture, original.projectId, 20_000, '2026-10-20T00:00:00.000Z'))();
    expect(fixture.prepare('SELECT count(*) FROM evidence').pluck().get()).toBe(100_000);
    expect(fixture.prepare('SELECT count(*) FROM memories').pluck().get()).toBe(20_000);
  } finally { fixture.close(); }

  const cold = new Database(path, { fileMustExist: true });
  try {
    cold.pragma('foreign_keys = ON');
    const started = performance.now();
    const id = ensureProject(cold, gitProject('cold-clone'), true);
    const elapsedMs = performance.now() - started;
    console.info(`Cold indexed clone adoption: ${elapsedMs.toFixed(2)} ms`);
    expect(id).toBe(original.projectId);
    expect(elapsedMs).toBeLessThan(50);
  } finally { cold.close(); }
}, 15_000);
