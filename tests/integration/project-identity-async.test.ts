import * as childProcess from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync), execFile: vi.fn(actual.execFile) };
});

const { resolveLocalProjectIdentity, resolveLocalProjectIdentityAsync } = await import('../../src/integration/project-identity.js');
const { createPiExtension } = await import('../../src/integration/pi/index.js');
const { createPiLifecycleState } = await import('../../src/integration/pi/lifecycle.js');

const spawnSyncSpy = vi.mocked(childProcess.spawnSync);
const execFileSpy = vi.mocked(childProcess.execFile);

const roots: string[] = [];
const originalPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = originalPath;
  vi.clearAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporary(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

function repository(): string {
  const directory = temporary('thoth-identity-async-');
  git(directory, 'init', '--quiet');
  git(directory, 'config', 'user.email', 'tests@thoth-mem.local');
  git(directory, 'config', 'user.name', 'thoth-mem tests');
  git(directory, 'remote', 'add', 'origin', 'https://example.test/Team/Repo.git');
  writeFileSync(join(directory, 'tracked.txt'), 'fixture\n');
  git(directory, 'add', 'tracked.txt');
  git(directory, 'commit', '--quiet', '-m', 'fixture');
  return directory;
}

async function settle<T>(run: () => T | Promise<T>): Promise<{ value?: T; error?: string }> {
  try { return { value: await run() }; } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}

describe('async project identity parity', () => {
  it('matches the synchronous resolver for a Git repository without using spawnSync', async () => {
    const directory = repository();
    const expected = resolveLocalProjectIdentity(directory);
    spawnSyncSpy.mockClear();
    const actual = await resolveLocalProjectIdentityAsync(directory);
    expect(actual).toEqual(expected);
    expect(actual.key).toMatch(/^git:/u);
    expect(actual.fingerprints?.remote).toBe('example.test/Team/Repo');
    expect(spawnSyncSpy).not.toHaveBeenCalled();
    expect(execFileSpy).toHaveBeenCalled();
  });

  it('matches the synchronous resolver for non-Git and missing directories', async () => {
    const plain = temporary('thoth-identity-plain-');
    const broken = temporary('thoth-identity-broken-');
    writeFileSync(join(broken, '.git'), 'gitdir: does-not-exist\n');
    const missing = join(plain, 'missing');
    for (const directory of [plain, broken, missing]) {
      const expected = resolveLocalProjectIdentity(directory);
      expect(expected.key).toMatch(/^path:/u);
      expect(await resolveLocalProjectIdentityAsync(directory)).toEqual(expected);
    }
  });

  it('fails with the same diagnostic when Git is unavailable', async () => {
    const directory = temporary('thoth-identity-nogit-');
    const empty = join(directory, 'empty-bin');
    mkdirSync(empty);
    process.env.PATH = empty;
    const expected = await settle(() => resolveLocalProjectIdentity(directory));
    const actual = await settle(() => resolveLocalProjectIdentityAsync(directory));
    // Node names the spawn API in the message (spawnSync vs spawn); the diagnostic class is identical.
    expect(expected.error).toMatch(/^Git project identity is unavailable: spawnSync git ENOENT$/u);
    expect(actual).toEqual({ error: 'Git project identity is unavailable: spawn git ENOENT' });
  });

  it('fails like the synchronous resolver when Git exits non-zero or is killed', async () => {
    const directory = temporary('thoth-identity-failure-');
    spawnSyncSpy.mockImplementationOnce((() => ({ pid: 1, output: [], stdout: '', stderr: 'fatal: boom', status: 128, signal: null })) as unknown as typeof childProcess.spawnSync);
    const expected = await settle(() => resolveLocalProjectIdentity(directory));
    execFileSpy.mockImplementationOnce(((_file: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      callback(Object.assign(new Error('Command failed'), { code: 128 }), '', 'fatal: boom');
    }) as unknown as typeof childProcess.execFile);
    const actual = await settle(() => resolveLocalProjectIdentityAsync(directory));
    expect(expected.error).toBe('Git project identity is unavailable: fatal: boom');
    expect(actual).toEqual(expected);

    spawnSyncSpy.mockImplementationOnce((() => ({ pid: 1, output: [], stdout: '', stderr: '', status: null, signal: 'SIGTERM' })) as unknown as typeof childProcess.spawnSync);
    const killedSync = await settle(() => resolveLocalProjectIdentity(directory));
    execFileSpy.mockImplementationOnce(((_file: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      callback(Object.assign(new Error('Command failed'), { code: null, killed: true, signal: 'SIGTERM' }), '', '');
    }) as unknown as typeof childProcess.execFile);
    const killedAsync = await settle(() => resolveLocalProjectIdentityAsync(directory));
    expect(killedSync.error).toBe('Git project identity is unavailable: ');
    expect(killedAsync).toEqual(killedSync);
  });
});

describe('Pi session_start identity resolution', () => {
  it('creates lifecycle state asynchronously', async () => {
    const directory = repository();
    const context = { cwd: directory, sessionManager: { getSessionId: () => 'root', getLeafId: () => 'leaf' } };
    const pending = createPiLifecycleState(context, () => 'run');
    expect(pending).toBeInstanceOf(Promise);
    expect((await pending).project).toEqual(resolveLocalProjectIdentity(directory));
  });

  it('keeps the event loop responsive, never calls spawnSync, and orders captures after enrollment', async () => {
    const directory = repository();
    const expectedKey = resolveLocalProjectIdentity(directory).key;
    spawnSyncSpy.mockClear();
    const handlers = new Map<string, (event: Record<string, unknown>, context: Record<string, unknown>) => Promise<unknown> | unknown>();
    const calls: Array<{ operation: unknown; project_key: unknown }> = [];
    createPiExtension({
      client: {
        callTool: async (_name, args) => { calls.push({ operation: args.operation, project_key: args.project_key }); return { structuredContent: { data: {} } }; },
        close: async () => undefined,
      },
    })({ registerTool: () => undefined, on: (name, handler) => handlers.set(name, handler) });
    const context = { cwd: directory, sessionManager: { getSessionId: () => 'root', getLeafId: () => 'leaf', getBranch: () => [] } };

    let ticks = 0;
    let settled = false;
    const start = Promise.resolve(handlers.get('session_start')!({ reason: 'startup' }, context)).finally(() => { settled = true; });
    const input = handlers.get('input')!({ source: 'interactive', text: 'arrived while identity was pending' }, context);
    while (!settled) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      ticks += 1;
    }
    await start;
    expect(await input).toEqual({ action: 'continue' });

    expect(ticks).toBeGreaterThan(1);
    expect(spawnSyncSpy).not.toHaveBeenCalled();
    expect(execFileSpy.mock.calls.some(([file]) => file === 'git')).toBe(true);
    const operations = calls.map(({ operation }) => operation);
    expect(operations[0]).toBe('enroll');
    expect([...operations].sort()).toEqual(['capture_root', 'enroll', 'recover']);
    expect(calls.every(({ project_key: key }) => key === expectedKey)).toBe(true);
  });
});
