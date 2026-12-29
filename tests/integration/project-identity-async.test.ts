import * as childProcess from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync), spawn: vi.fn(actual.spawn) };
});

vi.mock('../../src/integration/project-identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integration/project-identity.js')>();
  return { ...actual, resolveLocalProjectIdentityAsync: vi.fn(actual.resolveLocalProjectIdentityAsync) };
});

const realChildProcess = await vi.importActual<typeof childProcess>('node:child_process');
const { resolveLocalProjectIdentity, resolveLocalProjectIdentityAsync } = await import('../../src/integration/project-identity.js');
const { createPiExtension } = await import('../../src/integration/pi/index.js');
const { createPiLifecycleState } = await import('../../src/integration/pi/lifecycle.js');

const spawnSyncSpy = vi.mocked(childProcess.spawnSync);
const spawnSpy = vi.mocked(childProcess.spawn);
const asyncIdentitySpy = vi.mocked(resolveLocalProjectIdentityAsync);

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

function gitOutput(stdoutBytes: number, stderrBytes: number): string[] {
  return ['-e', `
    const [out, err] = process.argv.slice(1).map(Number);
    const prefix = 'not a git repository';
    process.stdout.write('é'.repeat(out / 2));
    process.stderr.write(prefix + 'x'.repeat(err - prefix.length));
    process.exitCode = 128;
  `, String(stdoutBytes), String(stderrBytes)];
}

function mockAsyncGit(args: string[], killOnSpawn = false): void {
  spawnSpy.mockImplementationOnce(((_file: string, _args: string[], options: childProcess.SpawnOptions) => {
    const child = realChildProcess.spawn(process.execPath, args, options);
    if (killOnSpawn) child.once('spawn', () => child.kill());
    return child;
  }) as typeof childProcess.spawn);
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
    expect(spawnSpy).toHaveBeenCalled();
  });

  it('matches the synchronous resolver for non-Git and missing directories', async () => {
    const plain = temporary('thoth-identity-plain-');
    const missing = join(plain, 'missing');
    for (const directory of [plain, missing]) {
      const expected = resolveLocalProjectIdentity(directory);
      expect(expected.key).toMatch(/^path:/u);
      expect(await resolveLocalProjectIdentityAsync(directory)).toEqual(expected);
    }
  });

  it('matches the synchronous resolver for a broken gitfile', async () => {
    const broken = temporary('thoth-identity-broken-');
    writeFileSync(join(broken, '.git'), 'gitdir: does-not-exist\n');
    // Git versions can report this as a non-repository or as an invalid gitfile.
    const expected = await settle(() => resolveLocalProjectIdentity(broken));
    const actual = await settle(() => resolveLocalProjectIdentityAsync(broken));
    expect(actual).toEqual(expected);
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

  it.each([
    { stderrBytes: 524_288, exceedsLimit: false },
    { stderrBytes: 524_289, exceedsLimit: true },
  ])('resolves Git output at the combined byte limit and rejects overflow (stderr $stderrBytes bytes)', async ({ stderrBytes, exceedsLimit }) => {
    const directory = temporary('thoth-identity-buffer-');
    const args = gitOutput(524_288, stderrBytes);
    spawnSyncSpy.mockImplementationOnce(((_file: string, _args: string[], options: childProcess.SpawnSyncOptionsWithStringEncoding) =>
      realChildProcess.spawnSync(process.execPath, args, options)) as typeof childProcess.spawnSync);
    mockAsyncGit(args);
    const expected = await settle(() => resolveLocalProjectIdentity(directory));
    const actual = await settle(() => resolveLocalProjectIdentityAsync(directory));
    if (exceedsLimit) {
      expect(expected.error).toBe(`Git project identity is unavailable: spawnSync ${process.execPath} ENOBUFS`);
      expect(actual).toEqual({ error: 'Git project identity is unavailable: spawn git ENOBUFS' });
    } else {
      expect(expected.value?.key).toMatch(/^path:/u);
      expect(actual).toEqual(expected);
    }
  });

  it('fails like the synchronous resolver when Git exits non-zero or is killed', async () => {
    const directory = temporary('thoth-identity-failure-');
    spawnSyncSpy.mockImplementationOnce((() => ({ pid: 1, output: [], stdout: '', stderr: 'fatal: boom', status: 128, signal: null })) as unknown as typeof childProcess.spawnSync);
    const expected = await settle(() => resolveLocalProjectIdentity(directory));
    mockAsyncGit(['-e', 'process.stderr.write("fatal: boom"); process.exitCode = 128']);
    const actual = await settle(() => resolveLocalProjectIdentityAsync(directory));
    expect(expected.error).toBe('Git project identity is unavailable: fatal: boom');
    expect(actual).toEqual(expected);

    spawnSyncSpy.mockImplementationOnce((() => ({ pid: 1, output: [], stdout: '', stderr: '', status: null, signal: 'SIGTERM' })) as unknown as typeof childProcess.spawnSync);
    const killedSync = await settle(() => resolveLocalProjectIdentity(directory));
    mockAsyncGit(['-e', 'setTimeout(() => {}, 250)'], true);
    const killedAsync = await settle(() => resolveLocalProjectIdentityAsync(directory));
    expect(killedSync.error).toBe('Git project identity is unavailable: ');
    expect(killedAsync).toEqual(killedSync);
  });
});

type PiApi = Parameters<ReturnType<typeof createPiExtension>>[0];
type PiContext = Parameters<Parameters<PiApi['on']>[1]>[1];

function piContext(root: string): PiContext {
  return { cwd: temporary('thoth-pi-async-'), sessionManager: { getSessionId: () => root, getLeafId: () => 'leaf', getBranch: () => [] } };
}

function piHandlers(options: Parameters<typeof createPiExtension>[0]) {
  const handlers = new Map<string, Parameters<PiApi['on']>[1]>();
  const tools = new Map<string, Parameters<PiApi['registerTool']>[0]>();
  createPiExtension(options)({ on: (name, handler) => handlers.set(name, handler), registerTool: (tool) => tools.set(tool.name, tool) });
  return { event: (name: string, context: PiContext, payload = {}) => handlers.get(name)!(payload, context), tools };
}

// session_start returns before recovery; extension input waits for the pending start and captures nothing.
const WAIT_FOR_START = { source: 'extension', text: '' };

function pauseIdentityLookup() {
  const ready = Promise.withResolvers<Awaited<ReturnType<typeof resolveLocalProjectIdentityAsync>>>();
  const started = Promise.withResolvers<void>();
  asyncIdentitySpy.mockImplementationOnce(() => { started.resolve(); return ready.promise; });
  return { started: started.promise, release: (key: string) => ready.resolve({ key, name: 'test', aliases: [] }) };
}

describe('Pi background session start', () => {
  const block = (key: string) => ({ structuredContent: { data: { outcome: 'degraded', key } } });

  function heldStart(held: 'enroll' | 'recover') {
    const calls: unknown[] = [];
    const diagnostics: string[] = [];
    const notify = vi.fn();
    const reached = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Record<string, unknown>>();
    const pi = piHandlers({ onDiagnostic: (code) => diagnostics.push(code), client: {
      callTool: async (_name, args) => {
        calls.push(args.operation);
        if (args.operation !== held) return block(String(args.operation));
        reached.resolve();
        return response.promise;
      },
      close: async () => { response.reject(new Error('Memory bridge is closed')); },
    } });
    const context = { ...piContext('root'), ui: { notify } };
    return { ...pi, calls, diagnostics, notify, context, reached: reached.promise, release: () => response.resolve(block(held)) };
  }

  const pending = async (value: unknown) => {
    const marker = Symbol('pending');
    return await Promise.race([value, new Promise((resolve) => { setTimeout(() => resolve(marker), 25); })]) === marker;
  };

  it('returns before recovery finishes and holds the first prompt until it is ready', async () => {
    const { event: emit, calls, context, reached, release } = heldStart('recover');
    expect(await pending(emit('session_start', context, { reason: 'startup' }))).toBe(false);
    await reached;
    const input = emit('input', context, { source: 'interactive', text: 'typed while memory was loading' });
    const prompt = emit('before_agent_start', context);
    expect(await pending(input)).toBe(true);
    expect(await pending(prompt)).toBe(true);
    expect(calls).toEqual(['enroll', 'recover']);
    release();
    expect(await input).toEqual({ action: 'continue' });
    expect(await prompt).toMatchObject({ message: { customType: 'thoth-mem-recovery', content: expect.stringContaining('root_session_id=root;') } });
    expect(calls).toEqual(['enroll', 'recover', 'capture_root']);
    await emit('session_shutdown', context, { reason: 'reload' });
  });

  it('keeps compaction events behind a pending start', async () => {
    const { event: emit, calls, context, reached, release } = heldStart('recover');
    await emit('session_start', context, { reason: 'resume' });
    await reached;
    const before = emit('session_before_compact', context, { reason: 'manual' });
    const after = emit('session_compact', context, { compactionEntry: { id: 'compact-1' } });
    expect(await pending(before)).toBe(true);
    expect(calls).toEqual(['enroll', 'recover']);
    release();
    await Promise.all([before, after]);
    expect(calls).toEqual(['enroll', 'recover', 'checkpoint_pre_compact', 'guide_post_compact']);
    await emit('session_shutdown', context, { reason: 'reload' });
  });

  it.each(['enroll', 'recover'] as const)('shuts down during a pending %s without waiting for it or warning', async (held) => {
    const { event: emit, calls, diagnostics, notify, context, reached } = heldStart(held);
    await emit('session_start', context, { reason: 'startup' });
    await reached;
    const prompt = emit('before_agent_start', context);
    expect(await pending(emit('session_shutdown', context, { reason: 'reload' }))).toBe(false);
    expect(await prompt).toBeUndefined();
    expect(calls).toEqual(held === 'enroll' ? ['enroll'] : ['enroll', 'recover']);
    expect(diagnostics).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('Pi session_start identity resolution', () => {
  it.each([
    ['input', { source: 'interactive', text: 'old input' }],
    ['before_agent_start', {}],
    ['session_before_compact', {}],
    ['session_compact', { compactionEntry: { id: 'old', summary: 'old summary' } }],
    ['session_shutdown', {}],
  ] as const)('does not route a queued %s to the successor start', async (event, payload) => {
    const calls: Array<[unknown, unknown]> = [];
    const close = vi.fn(async () => undefined);
    const { event: emit } = piHandlers({ client: {
      callTool: async (_name, args) => { calls.push([args.operation, args.root_session_key]); return { structuredContent: { data: {} } }; },
      close,
    } });
    const oldContext = piContext('old');
    const newContext = piContext('successor');
    const lookup = pauseIdentityLookup();
    const oldStart = emit('session_start', oldContext);
    const stale = emit(event, oldContext, payload);
    await emit('session_start', newContext);
    lookup.release('path:old');
    await oldStart;
    await emit('input', newContext, WAIT_FOR_START);

    expect(await stale).toEqual(event === 'input' ? { action: 'continue' } : undefined);
    expect.soft(close).not.toHaveBeenCalled();
    expect(calls).toEqual([['enroll', 'successor'], ['recover', 'successor']]);
    expect(await emit('before_agent_start', newContext)).toMatchObject({ message: { customType: 'thoth-mem-recovery' } });
    await emit('input', newContext, { source: 'interactive', text: 'successor input' });
    expect(calls.at(-1)).toEqual(['capture_root', 'successor']);
    await emit('session_shutdown', newContext);
  });

  it('rejects a tool superseded during the drift check without warning or routing it to the successor', async () => {
    const diagnostics: string[] = [];
    const toolCalls: number[] = [];
    let connections = 0;
    const { event: emit, tools } = piHandlers({
      onDiagnostic: (code) => diagnostics.push(code),
      connect: async () => {
        const connection = ++connections;
        return {
          callTool: async (name) => {
            if (name === 'mem_get') toolCalls.push(connection);
            return { structuredContent: { data: {} } };
          },
          close: async () => undefined,
        };
      },
    });
    const oldContext = piContext('old');
    const newContext = piContext('successor');
    const get = (context: PiContext) => tools.get('thoth_mem__mem_get')!.execute('call', {}, undefined, undefined, context);
    await emit('session_start', oldContext);
    const lookup = pauseIdentityLookup();
    const stale = settle(() => get(oldContext));
    await lookup.started;
    await emit('session_start', newContext);
    lookup.release('path:drift');
    const result = await stale;

    expect.soft(diagnostics).not.toContain('pi_workspace_project_drift');
    expect.soft(toolCalls).toEqual([]);
    expect(result).toEqual({ error: expect.stringMatching(/session changed/iu) });
    await get(newContext);
    expect(toolCalls).toEqual([2]);
    await emit('session_shutdown', newContext);
  });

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
    const calls: Array<{ operation: unknown; project_key: unknown }> = [];
    const { event: emit } = piHandlers({
      client: {
        callTool: async (_name, args) => { calls.push({ operation: args.operation, project_key: args.project_key }); return { structuredContent: { data: {} } }; },
        close: async () => undefined,
      },
    });
    const context = { cwd: directory, sessionManager: { getSessionId: () => 'root', getLeafId: () => 'leaf', getBranch: () => [] } };

    let ticks = 0;
    let settled = false;
    const start = emit('session_start', context, { reason: 'startup' });
    const input = Promise.resolve(emit('input', context, { source: 'interactive', text: 'arrived while identity was pending' })).finally(() => { settled = true; });
    while (!settled) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      ticks += 1;
    }
    await start;
    expect(await input).toEqual({ action: 'continue' });

    expect(ticks).toBeGreaterThan(1);
    expect(spawnSyncSpy).not.toHaveBeenCalled();
    expect(spawnSpy.mock.calls.some(([file]) => file === 'git')).toBe(true);
    expect(calls.map(({ operation }) => operation)).toEqual(['enroll', 'recover', 'capture_root']);
    expect(calls.every(({ project_key: key }) => key === expectedKey)).toBe(true);
  });
});
