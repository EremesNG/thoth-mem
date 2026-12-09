import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { setupNativeManager, type ManagerCommandResult, type NativeManagerExecutor } from '../../src/setup/native-manager.js';
import { userScopeActiveResult } from '../../src/setup/scope.js';

const packageVersion = (JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { version: string }).version;
const PLUGIN_ID = 'thoth-mem@thoth-plugins';
const SOURCE = 'https://github.com/EremesNG/thoth-plugins.git';
const temporary: string[] = [];

function tempDir(name: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), `thoth-claude-project-${name}-`)));
  temporary.push(path);
  return path;
}

interface PluginRecord { id: string; version: string; scope: string; enabled: boolean; installPath: string; projectPath?: string }

class FakeClaudeProject implements NativeManagerExecutor {
  readonly calls: Array<{ args: string[]; cwd: string | undefined }> = [];
  records: PluginRecord[] = [];
  marketplaceListed = false;
  marketplaceSource = SOURCE;
  failInstall = false;
  readonly noScopeHelp = new Set<string>();

  constructor(readonly root: string, readonly hostDir: string) {}

  get mutations(): string[][] {
    return this.calls.map(({ args }) => args).filter((args) => !args.includes('--version') && !args.includes('--help') && !args.includes('list'));
  }

  get settingsPath(): string { return join(this.root, '.claude', 'settings.json'); }

  readSettings(): Record<string, Record<string, unknown>> {
    return existsSync(this.settingsPath) ? JSON.parse(readFileSync(this.settingsPath, 'utf8')) as Record<string, Record<string, unknown>> : {};
  }

  writeSettings(update: (settings: Record<string, Record<string, unknown>>) => void): void {
    const settings = this.readSettings();
    update(settings);
    mkdirSync(join(this.root, '.claude'), { recursive: true });
    writeFileSync(this.settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  }

  seedMarketplace(): void {
    this.marketplaceListed = true;
    this.writeSettings((settings) => { settings.extraKnownMarketplaces = { 'thoth-plugins': { source: { source: 'git', url: SOURCE } } }; });
  }

  seedProjectPlugin(enabled: boolean): void {
    this.records.push({ id: PLUGIN_ID, version: packageVersion, scope: 'project', enabled, installPath: join(this.hostDir, 'cache'), projectPath: this.root });
    this.writeSettings((settings) => { settings.enabledPlugins = { [PLUGIN_ID]: enabled }; });
  }

  run(_command: string, args: string[], options?: { cwd?: string }): ManagerCommandResult {
    this.calls.push({ args: [...args], cwd: options?.cwd });
    const ok = (value: unknown): ManagerCommandResult => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
    const fail = (stderr: string): ManagerCommandResult => ({ status: 1, stdout: '', stderr });
    if (args.length === 1 && args[0] === '--version') return { status: 0, stdout: '2.1.339 (Claude Code)', stderr: '' };
    if (args.includes('--help')) {
      const key = args.slice(0, -1).join(' ');
      return { status: 0, stdout: `${key}${this.noScopeHelp.has(key) ? '' : ' --scope <scope>'}`, stderr: '' };
    }
    const joined = args.join(' ');
    if (joined === 'plugin marketplace list --json') return ok(this.marketplaceListed ? [{ name: 'thoth-plugins', source: 'github', repo: this.marketplaceSource }] : []);
    if (joined === 'plugin list --json') return ok(this.records);
    const scoped = args.includes('--scope') && args[args.indexOf('--scope') + 1] === 'project' && options?.cwd === this.root;
    if (!scoped || args.includes('--marketplace')) return fail('unscoped mutation rejected by fake');
    mkdirSync(this.hostDir, { recursive: true });
    writeFileSync(join(this.hostDir, 'registry.json'), `${this.calls.length}\n`);
    if (joined.startsWith('plugin marketplace add ')) {
      this.marketplaceListed = true;
      this.marketplaceSource = args[3]!;
      this.writeSettings((settings) => { settings.extraKnownMarketplaces = { ...settings.extraKnownMarketplaces, 'thoth-plugins': { source: { source: 'git', url: args[3] } } }; });
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args[1] === 'install' && args[2] === PLUGIN_ID) {
      if (this.failInstall) return fail('install failed');
      this.records = this.records.filter((record) => record.id !== PLUGIN_ID || record.scope !== 'project');
      this.records.push({ id: PLUGIN_ID, version: packageVersion, scope: 'project', enabled: true, installPath: join(this.hostDir, 'cache'), projectPath: this.root });
      this.writeSettings((settings) => { settings.enabledPlugins = { ...settings.enabledPlugins, [PLUGIN_ID]: true }; });
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args[1] === 'enable' && args[2] === PLUGIN_ID) {
      for (const record of this.records) if (record.id === PLUGIN_ID && record.scope === 'project') record.enabled = true;
      this.writeSettings((settings) => { settings.enabledPlugins = { ...settings.enabledPlugins, [PLUGIN_ID]: true }; });
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args[1] === 'uninstall' && args[2] === PLUGIN_ID) {
      this.records = this.records.filter((record) => !(record.id === PLUGIN_ID && record.scope === 'project'));
      this.writeSettings((settings) => { delete settings.enabledPlugins?.[PLUGIN_ID]; });
      return { status: 0, stdout: '', stderr: '' };
    }
    if (joined.startsWith('plugin marketplace remove thoth-plugins')) {
      this.marketplaceListed = false;
      this.writeSettings((settings) => { delete settings.extraKnownMarketplaces?.['thoth-plugins']; });
      return { status: 0, stdout: '', stderr: '' };
    }
    return fail(`unexpected ${joined}`);
  }
}

function digest(directory: string, exclude: string[] = []): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (exclude.some((excluded) => path === excluded || path.startsWith(`${excluded}${process.platform === 'win32' ? '\\' : '/'}`))) continue;
      const key = relative(directory, path);
      if (entry.isDirectory()) { result[key] = 'dir'; visit(path); }
      else result[key] = createHash('sha256').update(readFileSync(path)).digest('hex');
    }
  };
  visit(directory);
  return result;
}

interface Environment { home: string; root: string; hostDir: string; manager: FakeClaudeProject; env: NodeJS.ProcessEnv }

function environment(): Environment {
  const home = tempDir('home');
  const root = tempDir('root');
  const hostDir = join(home, '.claude');
  return {
    home, root, hostDir, manager: new FakeClaudeProject(root, hostDir),
    env: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), CLAUDE_CONFIG_DIR: join(home, '.claude') },
  };
}

function run(context: Environment, extra: Partial<Parameters<typeof setupNativeManager>[0]> = {}) {
  return setupNativeManager({ host: 'claude', homeDir: context.home, env: context.env, executor: context.manager, scope: { kind: 'project', root: context.root }, ...extra });
}

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('Claude project scope', () => {
  test('installs with scoped argv from the project root and verifies settings plus list record', () => {
    const context = environment();
    const result = run(context);

    expect(result).toMatchObject({ status: 'complete', changed: true, strategy: 'plugin_manager', restartRequired: true, recovered: false });
    expect(result).toMatchObject({ verification: { marketplace: true, plugin: true, enabled: true, modelUse: false } });
    expect(context.manager.mutations.map((args) => args.join(' '))).toEqual([
      `plugin marketplace add ${SOURCE} --scope project`,
      `plugin install ${PLUGIN_ID} --scope project`,
    ]);
    expect(context.manager.calls.every(({ cwd }) => cwd === context.root)).toBe(true);
    expect(context.manager.calls.some(({ args }) => args.includes('--marketplace'))).toBe(false);
    expect(readFileSync(join(context.root, '.thoth-mem', '.gitignore'), 'utf8')).toBe('*\n');
    const receiptPath = join(context.root, '.thoth-mem', 'receipts', 'claude.json');
    expect((result as { receiptPath: string }).receiptPath).toBe(receiptPath);
    expect(JSON.parse(readFileSync(receiptPath, 'utf8'))).toMatchObject({ result: 'complete', scope: 'project', projectRoot: context.root });
    expect(existsSync(join(context.root, '.thoth-mem', 'receipts', 'claude.in-progress.json'))).toBe(false);
  });

  test('a rerun is a no-op and its plan is empty', () => {
    const context = environment();
    run(context);
    const mutations = context.manager.mutations.length;

    const second = run(context);
    expect(second).toMatchObject({ status: 'complete', changed: false, actions: [], restartRequired: false });
    expect(context.manager.mutations).toHaveLength(mutations);

    const before = digest(context.root);
    const plan = run(context, { planOnly: true });
    expect(plan).toMatchObject({ status: 'planned', changed: false, actions: [] });
    expect(digest(context.root)).toEqual(before);
  });

  test('plan on a fresh root writes nothing and lists the pending actions', () => {
    const context = environment();
    const plan = run(context, { planOnly: true });

    expect(plan).toMatchObject({ status: 'planned', changed: false });
    const actions = (plan as { actions: string[] }).actions.join('\n');
    expect(actions).toContain(`plugin marketplace add ${SOURCE} --scope project`);
    expect(actions).toContain(`plugin install ${PLUGIN_ID} --scope project`);
    expect(context.manager.mutations).toEqual([]);
    expect(readdirSync(context.root)).toEqual([]);
    expect(readdirSync(context.home)).toEqual([]);
  });

  test('plan lists actions when the settings entry, the receipt or a pending journal is missing', () => {
    const context = environment();
    run(context);
    const receiptPath = join(context.root, '.thoth-mem', 'receipts', 'claude.json');
    const receipt = readFileSync(receiptPath, 'utf8');

    rmSync(receiptPath);
    const noReceipt = run(context, { planOnly: true });
    expect(noReceipt).toMatchObject({ status: 'planned', changed: false });
    expect((noReceipt as { actions: string[] }).actions.length).toBeGreaterThan(0);
    writeFileSync(receiptPath, receipt);

    context.manager.writeSettings((settings) => { delete settings.enabledPlugins?.[PLUGIN_ID]; });
    const noEntry = run(context, { planOnly: true });
    expect((noEntry as { actions: string[] }).actions.join('\n')).toContain(`plugin enable ${PLUGIN_ID} --scope project`);
    context.manager.writeSettings((settings) => { settings.enabledPlugins = { [PLUGIN_ID]: true }; });

    writeFileSync(join(context.root, '.thoth-mem', 'receipts', 'claude.in-progress.json'), '{}\n');
    const pending = run(context, { planOnly: true });
    expect((pending as { actions: string[] }).actions.length).toBeGreaterThan(0);
    expect(context.manager.mutations).toHaveLength(2);
  });

  test('an enabled user-scope record yields user-scope-active with zero mutations in plan and mutating runs', () => {
    const context = environment();
    expect(() => run(context, { interruptAfter: 'marketplace' })).toThrow(/Simulated manager interruption/u);
    const journalPath = join(context.root, '.thoth-mem', 'receipts', 'claude.in-progress.json');
    const journal = readFileSync(journalPath, 'utf8');
    context.manager.records.push({ id: PLUGIN_ID, version: packageVersion, scope: 'user', enabled: true, installPath: join(context.home, 'x') });
    const mutations = context.manager.mutations.length;

    for (const planOnly of [true, false]) {
      expect(run(context, { planOnly })).toEqual(userScopeActiveResult('claude', context.root));
    }
    expect(context.manager.mutations).toHaveLength(mutations);
    expect(readFileSync(journalPath, 'utf8')).toBe(journal);
  });

  test('a disabled user-scope record is not a conflict', () => {
    const context = environment();
    context.manager.records.push({ id: PLUGIN_ID, version: packageVersion, scope: 'user', enabled: false, installPath: join(context.home, 'x') });
    expect(run(context)).toMatchObject({ status: 'complete', changed: true });
  });

  test('rolls back only the project state this run introduced', () => {
    const fresh = environment();
    fresh.manager.failInstall = true;
    const failed = run(fresh);
    expect(failed).toMatchObject({ status: 'requires-user-action' });
    expect(fresh.manager.mutations.map((args) => args.join(' '))).toEqual([
      `plugin marketplace add ${SOURCE} --scope project`,
      `plugin install ${PLUGIN_ID} --scope project`,
      'plugin marketplace remove thoth-plugins --scope project',
    ]);
    expect(fresh.manager.readSettings().extraKnownMarketplaces).toEqual({});
    expect(existsSync(join(fresh.root, '.thoth-mem', 'receipts', 'claude.in-progress.json'))).toBe(false);

    const preexisting = environment();
    preexisting.manager.seedMarketplace();
    preexisting.manager.failInstall = true;
    expect(run(preexisting)).toMatchObject({ status: 'requires-user-action' });
    expect(preexisting.manager.mutations.map((args) => args.join(' '))).toEqual([`plugin install ${PLUGIN_ID} --scope project`]);
    expect(preexisting.manager.marketplaceListed).toBe(true);
  });

  test('re-enables a disabled project record with the project-scoped enable command', () => {
    const context = environment();
    context.manager.seedMarketplace();
    context.manager.seedProjectPlugin(false);

    expect(run(context)).toMatchObject({ status: 'complete', changed: true });
    expect(context.manager.mutations.map((args) => args.join(' '))).toEqual([`plugin enable ${PLUGIN_ID} --scope project`]);
  });

  test('a disabled project record requires user action when enable has no --scope', () => {
    const context = environment();
    context.manager.seedMarketplace();
    context.manager.seedProjectPlugin(false);
    context.manager.noScopeHelp.add('plugin enable');

    for (const planOnly of [true, false]) {
      expect(run(context, { planOnly })).toMatchObject({ status: 'requires-user-action', changed: false, receiptPath: null });
    }
    expect(context.manager.mutations).toEqual([]);
  });

  test('is unsupported when a mutating command lacks --scope', () => {
    const context = environment();
    context.manager.noScopeHelp.add('plugin marketplace remove');
    expect(run(context)).toMatchObject({ status: 'unsupported', changed: false });
    expect(context.manager.mutations).toEqual([]);
  });

  test('fails closed on a same-name marketplace with different provenance', () => {
    const context = environment();
    context.manager.marketplaceListed = true;
    context.manager.marketplaceSource = 'https://example.invalid/unrelated.git';
    expect(run(context)).toMatchObject({ status: 'requires-user-action', changed: false });
    expect(context.manager.mutations).toEqual([]);
  });

  test.each(['.claude', '.thoth-mem'])('fails closed with zero mutations when %s links outside the root', (name) => {
    const context = environment();
    const outside = tempDir('outside');
    symlinkSync(outside, join(context.root, name), process.platform === 'win32' ? 'junction' : 'dir');

    for (const planOnly of [true, false]) {
      expect(run(context, { planOnly })).toMatchObject({ status: 'requires-user-action', changed: false, receiptPath: null });
    }
    expect(context.manager.mutations).toEqual([]);
    expect(readdirSync(outside)).toEqual([]);
  });

  test('keeps every thoth-mem write under the root and leaves the isolated home unchanged', () => {
    const context = environment();
    mkdirSync(join(context.home, '.config'), { recursive: true });
    writeFileSync(join(context.home, 'keep.txt'), 'keep\n');
    const homeBefore = digest(context.home, [context.hostDir]);

    run(context);
    run(context);
    run(context, { planOnly: true });

    expect(digest(context.home, [context.hostDir])).toEqual(homeBefore);
    expect(existsSync(join(context.home, '.config', 'thoth-mem'))).toBe(false);
    expect(Object.keys(digest(context.root)).sort()).toEqual([
      '.claude', join('.claude', 'settings.json'), '.thoth-mem', join('.thoth-mem', '.gitignore'), join('.thoth-mem', 'receipts'), join('.thoth-mem', 'receipts', 'claude.json'),
    ].sort());
    expect(statSync(join(context.root, '.thoth-mem')).isDirectory()).toBe(true);
  });
});
