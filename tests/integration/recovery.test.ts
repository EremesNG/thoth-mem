import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { LifecycleResult } from '../../src/memory-core/contracts.js';
import { MemoryService } from '../../src/memory-core/service.js';
import { identityOnlyRecovery, recoveryWithProvenance, verifiedRecovery } from '../../src/integration/recovery.js';
import { resolveLocalProjectIdentity } from '../../src/integration/project-identity.js';
import { seedCloneIdentity } from './fixtures/clone-identity.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function resultFixture(withMemory = true): { result: LifecycleResult; cwd: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'thoth-recovery-')); roots.push(cwd);
  const service = new MemoryService({ databasePath: ':memory:' });
  try {
    const project = resolveLocalProjectIdentity(cwd);
    if (withMemory) service.save({ project, evidence: { kind: 'explicit_save', content: 'support' }, memory: { kind: 'decision', title: 'Decision', content: 'Use the verified path.' } });
    service.lifecycle({ operation: 'enroll', harness: 'pi', project, rootSessionKey: 'session-1', eventKey: 'enroll' });
    return { result: service.lifecycle({ operation: 'recover', harness: 'pi', project, rootSessionKey: 'session-1', eventKey: 'recover' }), cwd };
  } finally { service.close(); }
}

describe('shared native recovery validation', () => {
  it('recovers the prior decision on the first Codex SessionStart after a same-path re-clone', () => {
    const root = mkdtempSync(join(tmpdir(), 'thoth-native-same-path-clone-')); roots.push(root);
    const source = join(root, 'source');
    const cwd = join(root, 'checkout');
    const git = (directory: string, ...args: string[]) => execFileSync('git', ['-C', directory, ...args], { stdio: 'pipe', windowsHide: true });
    mkdirSync(source);
    git(source, 'init', '--quiet');
    git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'Shared root');
    const clone = () => {
      git(root, 'clone', '--quiet', source, cwd);
      git(cwd, 'remote', 'set-url', 'origin', 'https://example.test/team/same-path.git');
    };
    const start = (sessionId: string) => JSON.parse(execFileSync(process.execPath, ['dist/index.js', 'lifecycle', '--harness', 'codex', '--data-dir', root], {
      input: JSON.stringify({ cwd, hook_event_name: 'SessionStart', session_id: sessionId, source: 'startup' }),
      encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 10_000,
    })) as { identity: object; data: LifecycleResult };

    clone();
    const original = start('original-root').data;
    const project = resolveLocalProjectIdentity(cwd);
    const memory = new MemoryService({ databasePath: join(root, 'memory.sqlite') });
    let memoryId: string;
    try {
      const prior = memory.save({ project, evidence: { kind: 'explicit_save', content: 'Keep the local registry.' }, memory: { kind: 'decision', title: 'Local registry', content: 'Keep the local registry.' } });
      expect(prior.projectId).toBe(original.projectId);
      memoryId = prior.memory!.id;
    } finally { memory.close(); }

    rmSync(cwd, { recursive: true, force: true });
    clone();
    const { identity, data } = start('reclone-root');
    const reclone = resolveLocalProjectIdentity(cwd);
    expect(reclone.key).not.toBe(project.key);
    expect(reclone.aliases).toEqual(project.aliases);
    expect(reclone.fingerprints).toEqual(project.fingerprints);
    expect(identity).toEqual({ root_session_id: 'reclone-root', project_key: reclone.key, project_name: original.projectName });
    expect(data).toMatchObject({ projectKey: reclone.key, projectId: original.projectId, recovery: { selectedMemoryIds: [memoryId] } });
    expect(recoveryWithProvenance(data, 'reclone-root', cwd, 'codex')).toEqual({ source: 'verified', block: data.recovery!.context });
  });

  it.each(['codex', 'claude'])('binds the native %s CLI session start and rejects a non-dispatch recovery key', (harness) => {
    const root = mkdtempSync(join(tmpdir(), 'thoth-native-cli-clone-')); roots.push(root);
    const { cwd, clone, original, canonicalId, memoryId } = seedCloneIdentity(root);
    const stdout = execFileSync(process.execPath, ['dist/index.js', 'lifecycle', '--harness', harness, '--data-dir', root], {
      input: JSON.stringify({ cwd, hook_event_name: 'SessionStart', session_id: 'clone-root', source: 'startup' }),
      encoding: 'utf8', windowsHide: true, timeout: 10_000,
    });
    const { identity, data } = JSON.parse(stdout) as { identity: object; data: LifecycleResult };
    expect(identity).toEqual({ root_session_id: 'clone-root', project_key: clone.key, project_name: original.name });
    expect(data).toMatchObject({ projectKey: clone.key, projectId: canonicalId, recovery: { selectedMemoryIds: [memoryId] } });
    expect(recoveryWithProvenance(data, 'clone-root', cwd, harness)).toEqual({ source: 'verified', block: data.recovery!.context });
    const wrong = structuredClone(data);
    wrong.projectKey = original.key;
    wrong.recovery!.context = wrong.recovery!.context.replace(clone.key, original.key);
    expect(recoveryWithProvenance(wrong, 'clone-root', cwd, harness)).toMatchObject({ source: 'fallback' });
    const wrongHeader = structuredClone(data);
    wrongHeader.recovery!.context = wrong.recovery!.context.replace(clone.key, original.key);
    expect(recoveryWithProvenance(wrongHeader, 'clone-root', cwd, harness)).toMatchObject({ source: 'fallback' });
  });

  it('does not admit a non-native lifecycle CLI selector or caller-supplied fingerprints', () => {
    const root = mkdtempSync(join(tmpdir(), 'thoth-cli-untrusted-clone-')); roots.push(root);
    const { cwd, clone, databasePath } = seedCloneIdentity(root);
    const run = (args: string[], event: object) => execFileSync(process.execPath, ['dist/index.js', 'lifecycle', '--data-dir', root, ...args], {
      input: JSON.stringify(event), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 10_000,
    });
    expect(() => run(['--harness', 'mcp'], { cwd, hook_event_name: 'SessionStart', session_id: 'clone-root', source: 'startup' })).toThrow(/Unsupported native lifecycle harness/u);
    expect(() => run([], {
      version: 3, harness: 'pi', intent: 'session.enroll', projectKey: clone.key, projectName: clone.name, rootSessionKey: 'clone-root', eventKey: 'start', fingerprints: clone.fingerprints,
    })).toThrow(/fingerprints.*native/iu);
    const service = new MemoryService({ databasePath });
    try { expect(service.listProjects().map(({ key }) => key)).not.toContain(clone.key); }
    finally { service.close(); }
  });

  it('accepts one exact bounded source-attributed block and renders identity fallback', () => {
    const { result, cwd } = resultFixture();
    expect(verifiedRecovery(result, 'session-1', cwd, 'pi')).toBe(result.recovery!.context);
    const identity = identityOnlyRecovery('session-1', cwd)!;
    expect(identity).toContain('root_session_id=session-1');
    expect(identity).not.toContain('(memory:');
    expect(identity.split('\n')[2]).toBe('Memory recovery was unavailable; only local identity is shown. Use mem_recall before relying on prior context.');
    expect(verifiedRecovery(undefined, 'session-1', cwd, 'pi')).toBe(identity);
    expect(recoveryWithProvenance(result, 'session-1', cwd, 'pi')).toEqual({ block: result.recovery!.context, source: 'verified' });
    expect(recoveryWithProvenance(undefined, 'session-1', cwd, 'pi')).toEqual({ block: identity, source: 'fallback' });
  });

  it('accepts valid empty recovery without misreporting it as unavailable', () => {
    const { result, cwd } = resultFixture(false);
    expect(result.recovery!.context.split('\n')[2]).toBe('No memory was recovered; this does not show the project has none. Use mem_recall before relying on prior context.');
    expect(verifiedRecovery(result, 'session-1', cwd, 'pi')).toBe(result.recovery!.context);
    expect(verifiedRecovery(result, 'session-1', cwd, 'pi')).not.toBe(identityOnlyRecovery('session-1', cwd));
  });

  it('rejects identity, taxonomy, delimiter, source leakage, and size mismatches to identity only', () => {
    const { result, cwd } = resultFixture();
    const fallback = identityOnlyRecovery('session-1', cwd);
    const mutations: LifecycleResult[] = [];
    const identity = structuredClone(result); identity.sessionId = 'wrong'; mutations.push(identity);
    const taxonomy = structuredClone(result); taxonomy.recovery!.items[0]!.kind = 'unknown' as never; mutations.push(taxonomy);
    const delimiter = structuredClone(result); delimiter.recovery!.context += '\n<!-- thoth-mem:recovery:start -->'; mutations.push(delimiter);
    const source = structuredClone(result); source.recovery!.context = source.recovery!.context.replace('Use the verified path.', `Use the verified path. ${String(source.recovery!.sources.at(-1))}`); mutations.push(source);
    const oversized = structuredClone(result); oversized.recovery!.context = `${oversized.recovery!.context}${'x'.repeat(2_000)}`; mutations.push(oversized);
    for (const mutated of mutations) {
      expect(verifiedRecovery(mutated, 'session-1', cwd, 'pi')).toBe(fallback);
      expect(recoveryWithProvenance(mutated, 'session-1', cwd, 'pi')).toEqual({ block: fallback, source: 'fallback' });
    }
    expect(recoveryWithProvenance(result, 'invalid;identity', cwd, 'pi')).toBeUndefined();
  });
});

