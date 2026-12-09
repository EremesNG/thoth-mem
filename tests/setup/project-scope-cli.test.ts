import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, relative, resolve, sep } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Cross-host CLI suite for project-scope setup (S-2 custody, S-6 conflict, S-7 status probe).
// It drives the BUILT CLI (dist/index.js) as a child process against fake host executables placed first on PATH.
// Fake host-owned state (declared per profile): Claude registry under <home>/.claude/plugins, Pi cache under <home>/.npm,
// and the project files each real host writes (.claude/settings.json, .pi/settings.json + .pi/npm/**, opencode.json).
// OpenCode interrupted-run recovery cannot be injected through the CLI (no host command runs between its writes),
// so that case seeds the exact journal an interrupted run leaves; the injected-interruption path is covered by
// tests/setup/opencode-project.test.ts.

type Host = 'claude' | 'opencode' | 'pi';

const repo = process.cwd();
const cli = join(repo, 'dist', 'index.js');
const fixtures = join(repo, 'tests', 'setup', 'fixtures', 'project-scope');
const version = (JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { version: string }).version;
const PLUGIN_ID = 'thoth-mem@thoth-plugins';
const MARKETPLACE_SOURCE = 'https://github.com/EremesNG/thoth-plugins.git';
const OLD_PLUGIN = 'thoth-mem@0.0.1';

let shared = '';
let binDir = '';
let payloadDir = '';

beforeAll(() => {
  expect(existsSync(cli), 'run `pnpm run build` before this suite').toBe(true);
  shared = realpathSync.native(mkdtempSync(join(tmpdir(), 'thoth-project-cli-shared-')));
  binDir = join(shared, 'bin');
  payloadDir = join(shared, 'pi-payload');
  mkdirSync(binDir);
  const skillRoot = join(payloadDir, 'integrations', 'pi', 'skills', 'thoth-mem');
  mkdirSync(join(payloadDir, 'dist'), { recursive: true });
  mkdirSync(join(skillRoot, 'references'), { recursive: true });
  writeFileSync(join(payloadDir, 'dist', 'pi.js'), 'export default () => {};\n');
  writeFileSync(join(skillRoot, 'SKILL.md'), '# thoth-mem\n');
  writeFileSync(join(skillRoot, 'references', 'observation-review.md'), '# Observation review\n');
  writeFileSync(join(skillRoot, 'references', 'pi.md'), '# Pi\n');
  writeFileSync(join(payloadDir, 'package.json'), JSON.stringify({ name: 'thoth-mem', version, type: 'module', pi: { extensions: ['./dist/pi.js'], skills: ['./integrations/pi/skills/thoth-mem'] } }));
  const hosts: Host[] = ['claude', 'opencode', 'pi'];
  if (process.platform === 'win32') {
    // thoth-mem spawns `claude` without a shell, so a real .exe is required: compile a tiny launcher once.
    const frameworks = [process.env.windir ?? 'C:\\Windows', 'Microsoft.NET'];
    const csc = ['Framework64', 'Framework'].map((dir) => join(frameworks[0]!, frameworks[1]!, dir, 'v4.0.30319', 'csc.exe')).find(existsSync);
    if (!csc) throw new Error('csc.exe is required to build the fake host launcher on Windows');
    const launcher = join(shared, 'launcher.exe');
    const compiled = spawnSync(csc, ['/nologo', `/out:${launcher}`, join(fixtures, 'launcher.cs')], { encoding: 'utf8', windowsHide: true });
    if (compiled.status !== 0) throw new Error(`launcher compile failed: ${compiled.stdout}${compiled.stderr}`);
    for (const host of hosts) copyFileSync(launcher, join(binDir, `${host}.exe`));
  } else {
    for (const host of hosts) {
      const path = join(binDir, host);
      writeFileSync(path, `#!/bin/sh\nexec "$FAKE_NODE" "$FAKE_SCRIPT" ${host} "$@"\n`);
      chmodSync(path, 0o755);
    }
  }
});

afterAll(() => {
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
  if (shared) rmSync(shared, { recursive: true, force: true });
});

const bases: string[] = [];


interface Case { host: Host; base: string; home: string; root: string; work: string; state: string; env: NodeJS.ProcessEnv }
interface Run { status: number | null; stdout: string; stderr: string; json: Record<string, unknown> }

function createCase(profile: Profile): Case {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), `thoth-project-cli-${profile.host}-`)));
  bases.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const work = join(base, 'work');
  const state = join(base, 'fake-host-state');
  for (const dir of [home, root, work, state, ...profile.hostOwnedHome(home)]) mkdirSync(dir, { recursive: true });
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(?:thoth_|opencode|claude|pi_|codex|xdg_|fake_|node_options$|home$|userprofile$|path$)/iu.test(key)) env[key] = value;
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
    CODEX_HOME: join(home, '.codex'),
    PATH: `${binDir}${delimiter}${process.env.PATH ?? process.env.Path ?? ''}`,
    FAKE_NODE: process.execPath,
    FAKE_SCRIPT: join(fixtures, 'fake-host.cjs'),
    FAKE_HOST_STATE: state,
    FAKE_PLUGIN_VERSION: version,
    FAKE_PI_PAYLOAD: payloadDir,
  });
  return { host: profile.host, base, home, root, work, state, env };
}

function setupArgs(c: Case, options: { plan?: boolean; json?: boolean; extra?: string[] } = {}): string[] {
  // A non-canonical but absolute root proves the echoed projectRoot is the realpath.
  return ['setup', c.host, '--scope=project', `--project-root=${c.root}${sep}..${sep}${basename(c.root)}`, ...(options.plan ? ['--plan'] : []), ...(options.json === false ? [] : ['--json']), ...(options.extra ?? [])];
}

function finish(status: number | null, stdout: string, stderr: string): Run {
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(stdout) as Record<string, unknown>; } catch { /* text mode or no output */ }
  return { status, stdout, stderr, json };
}

// Async so the three hosts' cases can run concurrently; `crash` arms the fake host to kill this CLI process mid-run
// (the fake reads the pid from cli.pid).
function runCli(c: Case, args: string[], crash?: string): Promise<Run> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: c.work, env: { ...c.env, ...(crash ? { FAKE_CRASH: crash } : {}) }, windowsHide: true });
    if (crash) writeFileSync(join(c.state, 'cli.pid'), String(child.pid));
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('close', (status) => { clearTimeout(timer); if (crash) rmSync(join(c.state, 'cli.pid'), { force: true }); resolveRun(finish(status, stdout, stderr)); });
  });
}

const setup = (c: Case, options: { plan?: boolean; json?: boolean; extra?: string[] } = {}): Promise<Run> => runCli(c, setupArgs(c, options));

function snapshot(dir: string, excluded: string[] = []): Record<string, string> {
  const skip = new Set(excluded.map((path) => resolve(path).toLowerCase()));
  const result: Record<string, string> = {};
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      const full = join(current, entry.name);
      if (skip.has(full.toLowerCase())) continue;
      const key = relative(dir, full).split(sep).join('/');
      if (entry.isDirectory()) { result[`${key}/`] = 'directory'; visit(full); }
      else result[key] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  };
  if (existsSync(dir)) visit(dir);
  return result;
}

function invocations(c: Case): Array<{ host: string; args: string[]; cwd: string }> {
  const file = join(c.state, 'invocations.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { host: string; args: string[]; cwd: string }) : [];
}

// Host commands that change host state; --version/--help/list/inspection never count.
function isMutation(entry: { host: string; args: string[] }): boolean {
  const { args } = entry;
  if (args.includes('--help') || args.includes('--version') || args.includes('list')) return false;
  if (entry.host === 'claude') return args.some((arg) => ['add', 'install', 'uninstall', 'remove', 'enable'].includes(arg));
  if (entry.host === 'pi') return args[0] === 'install' || args[0] === 'remove';
  return false;
}

const mutations = (c: Case, from = 0) => invocations(c).slice(from).filter(isMutation);

interface Profile {
  host: Host;
  /** Fake host-owned directories under the isolated home (excluded from the home digest). */
  hostOwnedHome: (home: string) => string[];
  /** Project files owned by the host rather than thoth-mem (prefixes relative to the root). */
  hostOwnedRoot: string[];
  seedUserActive: (c: Case) => void;
  removeHostEntry: (c: Case) => void;
  /** Leaves a pending project journal from a fresh root. */
  interruptFresh: (c: Case) => Promise<void>;
  expectActivated: (c: Case) => void;
  /** One other failure whose existing exit code/status must be unchanged. */
  conflict: (c: Case) => { seed: () => void; expectOutcome: (run: Run) => void };
}

const writeJsonFile = (path: string, value: unknown): void => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };
const readJsonFile = (path: string): Record<string, any> => JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const registryPath = (c: Case): string => join(c.home, '.claude', 'plugins', 'fake-registry.json');
const readRegistry = (c: Case): { marketplaces: Array<Record<string, unknown>>; plugins: Array<Record<string, unknown>> } => (existsSync(registryPath(c)) ? readJsonFile(registryPath(c)) as never : { marketplaces: [], plugins: [] });

const claude: Profile = {
  host: 'claude',
  hostOwnedHome: (home) => [join(home, '.claude', 'plugins')],
  hostOwnedRoot: ['.claude/'],
  seedUserActive(c) {
    const registry = readRegistry(c);
    registry.marketplaces.push({ name: 'thoth-plugins', source: 'git', url: MARKETPLACE_SOURCE, scope: 'user' });
    registry.plugins.push({ id: PLUGIN_ID, version: version, scope: 'user', enabled: true, installPath: join(c.home, '.claude', 'plugins', 'cache') });
    writeJsonFile(registryPath(c), registry);
  },
  removeHostEntry(c) {
    const registry = readRegistry(c);
    registry.marketplaces = registry.marketplaces.filter((item) => item.projectPath === undefined);
    registry.plugins = registry.plugins.filter((item) => item.projectPath === undefined);
    writeJsonFile(registryPath(c), registry);
    rmSync(join(c.root, '.claude', 'settings.json'), { force: true });
  },
  async interruptFresh(c) {
    const run = await runCli(c, setupArgs(c), 'claude-install');
    expect(run.status).not.toBe(0);
    expect(run.json).toEqual({});
  },
  expectActivated(c) {
    const settings = readJsonFile(join(c.root, '.claude', 'settings.json'));
    expect(settings.enabledPlugins[PLUGIN_ID]).toBe(true);
    expect(settings.extraKnownMarketplaces['thoth-plugins'].source).toEqual({ source: 'git', url: MARKETPLACE_SOURCE });
    expect(readRegistry(c).plugins).toEqual([expect.objectContaining({ id: PLUGIN_ID, scope: 'project', enabled: true, projectPath: c.root })]);
  },
  conflict: (c) => ({
    seed: () => writeJsonFile(registryPath(c), { marketplaces: [{ name: 'thoth-plugins', source: 'git', url: 'https://example.com/other/thoth-plugins.git', scope: 'user' }], plugins: [] }),
    expectOutcome(run) {
      expect(run.status).toBe(1);
      expect(run.json).toMatchObject({ host: 'claude', status: 'requires-user-action', changed: false, receiptPath: null, scope: 'project', projectRoot: c.root });
      expect(JSON.stringify(run.json.diagnostics)).toContain('different provenance');
    },
  }),
};

const openCodeConfig = (c: Case): string => join(c.root, 'opencode.json');
const opencode: Profile = {
  host: 'opencode',
  hostOwnedHome: () => [],
  hostOwnedRoot: ['opencode.json'],
  seedUserActive(c) { writeJsonFile(join(c.home, '.config', 'opencode', 'opencode.json'), { plugins: [OLD_PLUGIN] }); },
  removeHostEntry(c) { writeFileSync(openCodeConfig(c), '{}\n'); },
  async interruptFresh(c) {
    // Exact state of a run interrupted after the config write and before the receipt commit.
    const text = `${JSON.stringify({ plugins: [`thoth-mem@${version}`] }, null, 2)}\n`;
    writeFileSync(openCodeConfig(c), text);
    mkdirSync(join(c.root, '.thoth-mem', 'receipts'), { recursive: true });
    writeFileSync(join(c.root, '.thoth-mem', '.gitignore'), '*\n');
    writeJsonFile(join(c.root, '.thoth-mem', 'receipts', 'opencode.in-progress.json'), {
      schemaVersion: 1, host: 'opencode', scope: 'project', operationId: randomUUID(), projectRoot: c.root, configPath: openCodeConfig(c),
      configExisted: false, configChanged: true, priorManagedPlugins: [], configBeforeText: '{}\n', configAfterText: text,
    });
  },
  expectActivated(c) { expect(readJsonFile(openCodeConfig(c)).plugins).toEqual([`thoth-mem@${version}`]); },
  conflict: (c) => ({
    seed: () => writeJsonFile(join(c.root, '.opencode', 'opencode.json'), { plugins: [OLD_PLUGIN] }),
    expectOutcome(run) {
      expect(run.status).toBe(1);
      expect(run.stdout).toBe('');
      expect(run.stderr).toContain('Setup failed: OpenCode project provenance conflict');
    },
  }),
};

const piProjectSettings = (c: Case): string => join(c.root, '.pi', 'settings.json');
const pi: Profile = {
  host: 'pi',
  hostOwnedHome: (home) => [join(home, '.npm')],
  hostOwnedRoot: ['.pi/'],
  seedUserActive(c) { writeJsonFile(join(c.home, '.pi', 'agent', 'settings.json'), { packages: [`npm:${OLD_PLUGIN}`] }); },
  removeHostEntry(c) { writeJsonFile(piProjectSettings(c), { packages: [] }); },
  async interruptFresh(c) {
    const run = await runCli(c, setupArgs(c), 'pi-after-install');
    expect(run.status).not.toBe(0);
    expect(run.json).toEqual({});
  },
  expectActivated(c) {
    expect(readJsonFile(piProjectSettings(c)).packages).toEqual([`npm:thoth-mem@${version}`]);
    expect(existsSync(join(c.root, '.pi', 'npm', 'node_modules', 'thoth-mem', 'package.json'))).toBe(true);
  },
  // An unowned project record with different provenance throws before any mutation.
  conflict: (c) => ({
    seed: () => writeJsonFile(piProjectSettings(c), { packages: ['npm:thoth-mem@0.0.0'] }),
    expectOutcome(run) {
      expect(run.status).toBe(1);
      expect(run.stdout).toBe('');
      expect(run.stderr).toContain('Setup failed: Unowned Pi thoth-mem package provenance conflicts with managed setup');
    },
  }),
};

const profiles: Profile[] = [claude, opencode, pi];
const expectedOwned = (host: Host): string[] => ['.thoth-mem/.gitignore', `.thoth-mem/receipts/${host}.json`];
const journalPath = (c: Case): string => join(c.root, '.thoth-mem', 'receipts', `${c.host}.in-progress.json`);
const receiptPath = (c: Case): string => join(c.root, '.thoth-mem', 'receipts', `${c.host}.json`);

function expectDecoration(json: Record<string, unknown>, c: Case): void {
  expect(json).toMatchObject({ host: c.host, scope: 'project', projectRoot: realpathSync.native(c.root) });
}

// S-2: nothing outside the root changed, no global thoth-mem state exists, and thoth-mem owns only .thoth-mem/ in the root.
function expectCustody(c: Case, profile: Profile, homeBefore: Record<string, string>, owned = expectedOwned(c.host)): void {
  expect(snapshot(c.home, profile.hostOwnedHome(c.home))).toEqual(homeBefore);
  for (const path of [join(c.home, '.config', 'thoth-mem'), join(c.env.XDG_CONFIG_HOME!, 'thoth-mem'), join(c.env.OPENCODE_CONFIG_DIR!, '.thoth-mem'), join(c.home, '.thoth-mem')]) expect(existsSync(path), path).toBe(false);
  const files = Object.keys(snapshot(c.root)).filter((key) => !key.endsWith('/'));
  expect(files.filter((key) => key.startsWith('.thoth-mem/')).sort()).toEqual(owned);
  expect(files.filter((key) => !key.startsWith('.thoth-mem/')).every((key) => profile.hostOwnedRoot.some((prefix) => key === prefix || key.startsWith(prefix)))).toBe(true);
  expect(readFileSync(join(c.root, '.thoth-mem', '.gitignore'), 'utf8')).toBe('*\n');
  expect(existsSync(journalPath(c))).toBe(false);
}

const TIMEOUT = 120_000;

describe.each(profiles)('project-scope setup through the built CLI: $host', (profile) => {
  const host = profile.host;

  it.concurrent('S-2/S-7: plan on a fresh root writes nothing anywhere and lists pending actions', async () => {
    const c = createCase(profile);
    const homeBefore = snapshot(c.home, profile.hostOwnedHome(c.home));
    const run = await setup(c, { plan: true });
    expect(run.status).toBe(0);
    expect(run.json).toMatchObject({ status: 'planned', changed: false, receiptPath: null, recovered: false });
    expect((run.json.actions as string[]).length).toBeGreaterThan(0);
    expectDecoration(run.json, c);
    expect(snapshot(c.home, profile.hostOwnedHome(c.home))).toEqual(homeBefore);
    expect(snapshot(c.root)).toEqual({});
    expect(snapshot(join(c.base, 'work'))).toEqual({});
    expect(mutations(c)).toEqual([]);
  }, TIMEOUT);

  it.concurrent('S-2: complete then rerun keeps every thoth-mem-owned write under <root>/.thoth-mem and the home digest unchanged', async () => {
    const c = createCase(profile);
    const homeBefore = snapshot(c.home, profile.hostOwnedHome(c.home));
    const first = await setup(c);
    expect(first.status, first.stderr).toBe(0);
    expect(first.json).toMatchObject({ status: 'complete', changed: true, recovered: false, receiptPath: receiptPath(c) });
    expectDecoration(first.json, c);
    expectCustody(c, profile, homeBefore);
    profile.expectActivated(c);
    if (host !== 'opencode') {
      // Claude and Pi run with cwd = root and a project-scoped flag on every mutating command.
      expect(invocations(c).every((entry) => entry.cwd.toLowerCase() === c.root.toLowerCase())).toBe(true);
      expect(mutations(c).every((entry) => entry.args.includes(host === 'claude' ? 'project' : '--local'))).toBe(true);
    }

    const rootAfterFirst = snapshot(c.root);
    const mutationCount = mutations(c).length;
    const second = await setup(c);
    expect(second.status, second.stderr).toBe(0);
    expect(second.json).toMatchObject({ status: 'complete', changed: false, recovered: false });
    expectDecoration(second.json, c);
    expect(snapshot(c.root)).toEqual(rootAfterFirst);
    expect(mutations(c)).toHaveLength(mutationCount);
    expectCustody(c, profile, homeBefore);
  }, TIMEOUT);

  it.concurrent('S-2: an interrupted run is recovered from the project journal only', async () => {
    const c = createCase(profile);
    const homeBefore = snapshot(c.home, profile.hostOwnedHome(c.home));
    await profile.interruptFresh(c);
    expect(existsSync(journalPath(c))).toBe(true);
    expect(existsSync(receiptPath(c))).toBe(false);
    expect(snapshot(c.home, profile.hostOwnedHome(c.home))).toEqual(homeBefore);

    const recovery = await setup(c);
    expect(recovery.status, recovery.stderr).toBe(0);
    expect(recovery.json).toMatchObject({ status: 'complete', changed: true, recovered: true, receiptPath: receiptPath(c) });
    expectDecoration(recovery.json, c);
    expectCustody(c, profile, homeBefore);
    profile.expectActivated(c);
  }, TIMEOUT);

  it.concurrent('S-6: a pre-existing user-scope activation returns user-scope-active with zero mutation (plan, apply and text)', async () => {
    const c = createCase(profile);
    profile.seedUserActive(c);
    const homeBefore = snapshot(c.home, profile.hostOwnedHome(c.home));
    const hostStateBefore = snapshot(c.home);
    const callsBefore = invocations(c).length;
    const expected = { status: 'user-scope-active', changed: false, actions: [], receiptPath: null, recovered: false, warnings: [expect.stringMatching(new RegExp(host, 'u'))], host, scope: 'project', projectRoot: c.root };
    let warning = '';
    for (const plan of [true, false]) {
      const run = await setup(c, { plan });
      expect(run.status, run.stderr).toBe(1);
      expect(run.json).toEqual(expected);
      expect((run.json.warnings as string[])).toHaveLength(1);
      warning = (run.json.warnings as string[])[0]!;
    }
    const text = await setup(c, { json: false });
    expect(text.status).toBe(1);
    expect(text.stdout).toContain(`${host}: user-scope-active; changed=false`);
    expect(text.stdout).toContain(`Warning: ${warning}`);
    expect(snapshot(c.home, profile.hostOwnedHome(c.home))).toEqual(homeBefore);
    expect(snapshot(c.home)).toEqual(hostStateBefore);
    expect(snapshot(c.root)).toEqual({});
    expect(mutations(c, callsBefore)).toEqual([]);
  }, TIMEOUT);

  it.concurrent('S-6: user-scope-active leaves a pending project journal untouched in plan and apply', async () => {
    const c = createCase(profile);
    await profile.interruptFresh(c);
    profile.seedUserActive(c);
    const journalBefore = readFileSync(journalPath(c));
    const homeBefore = snapshot(c.home);
    const rootBefore = snapshot(c.root);
    const callsBefore = invocations(c).length;
    for (const plan of [true, false]) {
      const run = await setup(c, { plan });
      expect(run.status, run.stderr).toBe(1);
      expect(run.json).toMatchObject({ status: 'user-scope-active', changed: false, actions: [], receiptPath: null, recovered: false, host, scope: 'project', projectRoot: c.root });
    }
    expect(readFileSync(journalPath(c)).equals(journalBefore)).toBe(true);
    expect(snapshot(c.home)).toEqual(homeBefore);
    expect(snapshot(c.root)).toEqual(rootBefore);
    expect(mutations(c, callsBefore)).toEqual([]);
  }, TIMEOUT);

  it.concurrent('S-6: another failure keeps its existing exit code and status, with zero mutation', async () => {
    const c = createCase(profile);
    const conflict = profile.conflict(c);
    conflict.seed();
    const homeBefore = snapshot(c.home);
    const rootBefore = snapshot(c.root);
    const callsBefore = invocations(c).length;
    for (const plan of [true, false]) {
      const run = await setup(c, { plan });
      conflict.expectOutcome(run);
      expect(run.json.status).not.toBe('user-scope-active');
    }
    expect(snapshot(c.home)).toEqual(homeBefore);
    expect(snapshot(c.root)).toEqual(rootBefore);
    expect(mutations(c, callsBefore)).toEqual([]);
  }, TIMEOUT);

  it.concurrent('S-7: the plan is a read-only status probe that follows the project state through tampering', async () => {
    const c = createCase(profile);
    const homeBaseline = snapshot(c.home, profile.hostOwnedHome(c.home));
    const probe = async (expectCurrent: boolean): Promise<void> => {
      const homeBefore = snapshot(c.home);
      const rootBefore = snapshot(c.root);
      const callsBefore = invocations(c).length;
      const run = await setup(c, { plan: true });
      expect(run.status, run.stderr).toBe(0);
      expectDecoration(run.json, c);
      expect(run.json).toMatchObject({ status: 'planned', changed: false, receiptPath: null, recovered: false });
      if (expectCurrent) expect(run.json.actions).toEqual([]);
      else expect((run.json.actions as string[]).length).toBeGreaterThan(0);
      expect(snapshot(c.home)).toEqual(homeBefore);
      expect(snapshot(c.root)).toEqual(rootBefore);
      expect(mutations(c, callsBefore)).toEqual([]);
    };
    const apply = async (): Promise<void> => {
      const run = await setup(c);
      expect(run.status, run.stderr).toBe(0);
      expect(run.json).toMatchObject({ status: 'complete', changed: true });
    };

    await probe(false);
    await apply();
    await probe(true);

    profile.removeHostEntry(c);
    await probe(false);
    await apply();
    await probe(true);

    rmSync(receiptPath(c));
    await probe(false);
    await apply();
    await probe(true);
    expect(existsSync(receiptPath(c))).toBe(true);
    expect(snapshot(c.home, profile.hostOwnedHome(c.home))).toEqual(homeBaseline);
  }, TIMEOUT);

  it.concurrent('S-7: a pending project journal is listed by the plan without being touched, and recovery clears it', async () => {
    const c = createCase(profile);
    await profile.interruptFresh(c);
    const journalBefore = readFileSync(journalPath(c));
    const homeBefore = snapshot(c.home);
    const rootBefore = snapshot(c.root);
    const callsBefore = invocations(c).length;
    const plan = await setup(c, { plan: true });
    expect(plan.status, plan.stderr).toBe(0);
    expect(plan.json).toMatchObject({ status: 'planned', changed: false });
    expect((plan.json.actions as string[]).some((action) => /recover/iu.test(action))).toBe(true);
    expect(readFileSync(journalPath(c)).equals(journalBefore)).toBe(true);
    expect(snapshot(c.home)).toEqual(homeBefore);
    expect(snapshot(c.root)).toEqual(rootBefore);
    expect(mutations(c, callsBefore)).toEqual([]);

    const apply = await setup(c);
    expect(apply.json).toMatchObject({ status: 'complete', recovered: true });
    expect(existsSync(journalPath(c))).toBe(false);
    expect((await setup(c, { plan: true })).json).toMatchObject({ status: 'planned', changed: false, actions: [] });
  }, TIMEOUT);
});

describe('project-scope setup through the built CLI: local package root and Codex', () => {
  it.concurrent.each([opencode, pi])('S-2: $host with --local-package-root completes and reruns with custody under the root', async (profile) => {
    const c = createCase(profile);
    const homeBefore = snapshot(c.home, profile.hostOwnedHome(c.home));
    const extra = ['--local-package-root', repo];
    const first = await setup(c, { extra });
    expect(first.status, first.stderr).toBe(0);
    expect(first.json).toMatchObject({ status: 'complete', changed: true, ...(profile.host === 'pi' ? { source: repo } : { plugin: repo }) });
    expectDecoration(first.json, c);
    expectCustody(c, profile, homeBefore);
    const second = await setup(c, { extra });
    expect(second.json).toMatchObject({ status: 'complete', changed: false });
    expect((await setup(c, { extra, plan: true })).json).toMatchObject({ status: 'planned', changed: false, actions: [] });
    expectCustody(c, profile, homeBefore);
  }, TIMEOUT);

  it.concurrent('rejects codex project scope with exit 2, zero writes and zero fake-host invocations', async () => {
    const c = createCase(claude);
    const homeBefore = snapshot(c.home);
    for (const extra of [[], ['--plan', '--json']]) {
      const run = await runCli(c, ['setup', 'codex', '--scope=project', `--project-root=${c.root}`, ...extra]);
      expect(run.status).toBe(2);
      expect(run.stdout).toBe('');
      expect(run.stderr).toContain('setup project scope is not supported for codex; codex supports only user scope');
    }
    expect(snapshot(c.home)).toEqual(homeBefore);
    expect(snapshot(c.root)).toEqual({});
    expect(invocations(c)).toEqual([]);
  }, TIMEOUT);
});
