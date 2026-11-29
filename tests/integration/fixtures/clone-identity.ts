import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { resolveLocalProjectIdentity } from '../../../src/integration/project-identity.js';
import { MemoryService } from '../../../src/memory-core/service.js';

export const priorCloneMemory = 'Retain the verified clone recovery decision.';

export function seedCloneIdentity(root: string) {
  const originalDirectory = join(root, 'original');
  const cwd = join(root, 'clone');
  const remote = 'https://example.test/team/clone-recovery.git';
  const databasePath = join(root, 'memory.sqlite');
  const git = (directory: string, ...args: string[]) => execFileSync('git', ['-C', directory, ...args], { stdio: 'pipe', windowsHide: true });
  mkdirSync(originalDirectory);
  git(originalDirectory, 'init');
  git(originalDirectory, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'Shared root');
  git(root, 'clone', originalDirectory, cwd);
  git(originalDirectory, 'remote', 'add', 'origin', remote);
  git(cwd, 'remote', 'set-url', 'origin', remote);
  const original = resolveLocalProjectIdentity(originalDirectory);
  const clone = resolveLocalProjectIdentity(cwd);
  const service = new MemoryService({ databasePath });
  try {
    const enrolled = service.lifecycle({ operation: 'enroll', harness: 'codex', project: original, rootSessionKey: 'original-root', eventKey: 'seed' }, true);
    const saved = service.save({ project: original, evidence: { kind: 'explicit_save', content: priorCloneMemory }, memory: { kind: 'decision', title: 'Clone recovery', content: priorCloneMemory } });
    return { cwd, databasePath, original, clone, canonicalId: enrolled.projectId, memoryId: saved.memory!.id };
  } finally { service.close(); }
}
