import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { parse } from 'jsonc-parser';
import { afterEach, describe, expect, test } from 'vitest';

import { setupOpenCode, type OpenCodeSetupOptions } from '../../src/setup/opencode.js';

const temporaryRoots: string[] = [];
const packageRoot = resolve(process.cwd());
const packageVersion = (JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { version: string }).version;

function tmp(name: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `thoth-mem-ocp-${name}-`)));
  temporaryRoots.push(root);
  return root;
}

interface Fixture {
  home: string;
  globalConfigDir: string;
  root: string;
  options: Omit<OpenCodeSetupOptions, 'mode'>;
}

function fixture(name: string): Fixture {
  const home = tmp(`${name}-home`);
  const root = tmp(`${name}-root`);
  const globalConfigDir = join(home, '.config', 'opencode');
  const env = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), OPENCODE_CONFIG_DIR: globalConfigDir } as NodeJS.ProcessEnv;
  return { home, globalConfigDir, root, options: { versionRunner: () => 'opencode v2.2.6', homeDir: home, env, packageRoot, scope: { kind: 'project', root } } };
}

function run(state: Fixture, extra: Partial<OpenCodeSetupOptions> = {}) {
  return setupOpenCode({ mode: 'public', ...state.options, ...extra });
}

function digest(directory: string): string {
  const hash = createHash('sha256');
  const walk = (path: string): void => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name);
      const stat = lstatSync(full);
      hash.update(`${full}\0${stat.isDirectory() ? 'd' : 'f'}\0`);
      if (stat.isDirectory()) walk(full); else hash.update(readFileSync(full));
    }
  };
  walk(directory);
  return hash.digest('hex');
}

function listFiles(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
}

const statePaths = (root: string) => ({
  receipt: join(root, '.thoth-mem', 'receipts', 'opencode.json'),
  journal: join(root, '.thoth-mem', 'receipts', 'opencode.in-progress.json'),
  gitignore: join(root, '.thoth-mem', '.gitignore'),
});

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('OpenCode project scope', () => {
  test('creates opencode.json and project state on a fresh root without touching the isolated home', () => {
    const state = fixture('fresh');
    const before = digest(state.home);
    const result = run(state);
    const paths = statePaths(state.root);
    expect(result).toMatchObject({ status: 'complete', changed: true, plugin: `thoth-mem@${packageVersion}`, configPath: join(state.root, 'opencode.json'), skillPath: null, providerConfigPath: null, receiptPath: paths.receipt, recovered: false });
    expect(parse(readFileSync(join(state.root, 'opencode.json'), 'utf8'))).toEqual({ plugins: [`thoth-mem@${packageVersion}`] });
    expect(readFileSync(paths.gitignore, 'utf8')).toBe('*\n');
    expect(existsSync(paths.journal)).toBe(false);
    expect(JSON.parse(readFileSync(paths.receipt, 'utf8'))).toMatchObject({ schemaVersion: 2, host: 'opencode', scope: 'project', projectRoot: state.root, plugin: `thoth-mem@${packageVersion}` });
    expect(digest(state.home)).toBe(before);
    for (const file of listFiles(state.root)) expect(file.startsWith(state.root)).toBe(true);
    expect(listFiles(state.root).map((file) => file.slice(state.root.length + 1).replaceAll('\\', '/'))).toEqual(['.thoth-mem/.gitignore', '.thoth-mem/receipts/opencode.json', 'opencode.json']);
    expect(run(state).changed).toBe(false);
  });

  test('updates an existing opencode.jsonc preserving comments and unrelated plugins', () => {
    const state = fixture('jsonc');
    const path = join(state.root, 'opencode.jsonc');
    writeFileSync(path, `{\n  // keep me\n  "plugins": ["other@1", "thoth-mem@0.0.1"],\n  "plugin": ["thoth-mem@0.0.0", "legacy-other"]\n}\n`);
    const result = run(state);
    expect(result).toMatchObject({ changed: true, configPath: path });
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('// keep me');
    expect(parse(text)).toEqual({ plugins: ['other@1', `thoth-mem@${packageVersion}`], plugin: ['legacy-other'] });
    expect(existsSync(join(state.root, 'opencode.json'))).toBe(false);
    expect(run(state).changed).toBe(false);
  });

  test('prefers opencode.json over opencode.jsonc', () => {
    const state = fixture('prefer-json');
    writeFileSync(join(state.root, 'opencode.json'), '{}\n');
    writeFileSync(join(state.root, 'opencode.jsonc'), '{}\n');
    expect(run(state).configPath).toBe(join(state.root, 'opencode.json'));
    expect(readFileSync(join(state.root, 'opencode.jsonc'), 'utf8')).toBe('{}\n');
  });

  test('local mode writes the verified package root', () => {
    const state = fixture('local');
    const result = run(state, { mode: 'local' });
    expect(result.plugin).toBe(packageRoot);
    expect(parse(readFileSync(join(state.root, 'opencode.json'), 'utf8')).plugins).toEqual([packageRoot]);
  });

  test('requires the OpenCode version gate', () => {
    const state = fixture('version');
    expect(() => run(state, { versionRunner: () => '2.2.5' })).toThrow(/2\.2\.6/u);
    expect(listFiles(state.root)).toEqual([]);
  });

  describe('plan mode', () => {
    test('writes nothing and lists actions on a fresh root', () => {
      const state = fixture('plan-fresh');
      const result = run(state, { planOnly: true });
      expect(result).toMatchObject({ status: 'planned', changed: false, receiptPath: null });
      expect(result.actions.length).toBeGreaterThan(0);
      expect(readdirSync(state.root)).toEqual([]);
      expect(existsSync(state.home) && readdirSync(state.home)).toEqual([]);
    });

    test('is empty exactly when entry and receipt are current', () => {
      const state = fixture('plan-current');
      run(state);
      const before = digest(state.root);
      expect(run(state, { planOnly: true })).toMatchObject({ status: 'planned', changed: false, actions: [] });
      expect(digest(state.root)).toBe(before);
    });

    test('refreshes the receipt after opencode.json is renamed to opencode.jsonc', () => {
      const state = fixture('rename-config');
      run(state);
      const configPath = join(state.root, 'opencode.jsonc');
      const receiptPath = statePaths(state.root).receipt;
      renameSync(join(state.root, 'opencode.json'), configPath);
      const receiptBefore = readFileSync(receiptPath, 'utf8');
      const configBefore = readFileSync(configPath, 'utf8');

      expect(run(state, { planOnly: true })).toMatchObject({
        status: 'planned', changed: false, configPath, actions: [expect.stringContaining('receipt')],
      });
      expect(readFileSync(receiptPath, 'utf8')).toBe(receiptBefore);
      expect(run(state)).toMatchObject({ status: 'complete', changed: true, configPath });
      expect(JSON.parse(readFileSync(receiptPath, 'utf8'))).toMatchObject({ configPath });
      expect(readFileSync(configPath, 'utf8')).toBe(configBefore);
      expect(run(state, { planOnly: true })).toMatchObject({ status: 'planned', changed: false, actions: [] });
    });

    test.each([
      ['projectRoot', 'some-other-root'],
      ['scope', 'user'],
      ['plugin', 'thoth-mem@0.0.0'],
      ['result', 'planned'],
      ['verification', { plugin: false }],
      ['operationId', undefined],
      ['provenance', 'unknown'],
    ])('repairs a project receipt with invalid or stale %s', (field, value) => {
      const state = fixture(`stale-${field}`);
      run(state);
      const receiptPath = statePaths(state.root).receipt;
      const original = JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
      const tampered = JSON.stringify({ ...original, [field]: value });
      writeFileSync(receiptPath, tampered);

      expect(run(state, { planOnly: true }).actions).toEqual([expect.stringContaining('receipt')]);
      expect(readFileSync(receiptPath, 'utf8')).toBe(tampered);
      expect(run(state)).toMatchObject({ status: 'complete', changed: true });
      expect(JSON.parse(readFileSync(receiptPath, 'utf8'))).toMatchObject({ ...original, operationId: expect.any(String) });
      expect(run(state, { planOnly: true }).actions).toEqual([]);
    });

    test('lists actions when the entry or receipt is missing or a journal is pending', () => {
      const state = fixture('plan-stale');
      run(state);
      const paths = statePaths(state.root);
      const config = readFileSync(join(state.root, 'opencode.json'), 'utf8');
      writeFileSync(join(state.root, 'opencode.json'), '{}\n');
      expect(run(state, { planOnly: true }).actions).toHaveLength(1);
      writeFileSync(join(state.root, 'opencode.json'), config);
      const receipt = readFileSync(paths.receipt, 'utf8');
      rmSync(paths.receipt);
      expect(run(state, { planOnly: true }).actions).toHaveLength(1);
      writeFileSync(paths.receipt, receipt);
      writeFileSync(paths.journal, '{}');
      const pending = run(state, { planOnly: true });
      expect(pending.actions).toHaveLength(1);
      expect(pending.actions[0]).toMatch(/recover/u);
      expect(readFileSync(paths.journal, 'utf8')).toBe('{}');
    });
  });

  describe('conflicts', () => {
    test.each(['opencode.json', 'opencode.jsonc'])('a thoth-mem entry in .opencode/%s is a provenance conflict with zero mutation', (name) => {
      const state = fixture('dot-opencode');
      mkdirSync(join(state.root, '.opencode'));
      writeFileSync(join(state.root, '.opencode', name), '{"plugins":["thoth-mem@0.1.0"]}\n');
      const before = digest(state.root);
      for (const planOnly of [true, false]) expect(() => run(state, { planOnly })).toThrow(/provenance conflict/u);
      expect(digest(state.root)).toBe(before);
    });

    test.each([
      ['plugins', 'opencode.json', '{"plugins":["thoth-mem@0.1.0"]}'],
      ['legacy plugin', 'opencode.jsonc', '{"plugin":["thoth-mem@0.1.0"]}'],
    ])('a global %s entry returns user-scope-active with zero mutation', (_label, name, content) => {
      const state = fixture('global-active');
      mkdirSync(state.globalConfigDir, { recursive: true });
      writeFileSync(join(state.globalConfigDir, name), content);
      mkdirSync(join(state.root, '.thoth-mem', 'receipts'), { recursive: true });
      writeFileSync(statePaths(state.root).journal, '{"pending":true}');
      const homeBefore = digest(state.home);
      const rootBefore = digest(state.root);
      for (const planOnly of [true, false]) {
        expect(run(state, { planOnly })).toEqual({
          status: 'user-scope-active', changed: false, actions: [], receiptPath: null, recovered: false,
          warnings: [expect.stringContaining('opencode')], host: 'opencode', scope: 'project', projectRoot: state.root,
        });
      }
      expect(digest(state.home)).toBe(homeBefore);
      expect(digest(state.root)).toBe(rootBefore);
    });

    test('an unrelated global plugin is not a conflict', () => {
      const state = fixture('global-unrelated');
      mkdirSync(state.globalConfigDir, { recursive: true });
      writeFileSync(join(state.globalConfigDir, 'opencode.json'), '{"plugins":["other@1"]}');
      expect(run(state).status).toBe('complete');
    });
  });

  describe('recovery', () => {
    test('rolls back a failed run and preserves the prior config', () => {
      const state = fixture('fail');
      const path = join(state.root, 'opencode.json');
      writeFileSync(path, '{"plugins":["other@1"]}\n');
      expect(() => run(state, { failAfter: 'config' })).toThrow(/Injected/u);
      expect(readFileSync(path, 'utf8')).toBe('{"plugins":["other@1"]}\n');
      expect(existsSync(statePaths(state.root).journal)).toBe(false);
      expect(existsSync(statePaths(state.root).receipt)).toBe(false);
    });

    test('an interrupted run is rolled back from the project journal on rerun, keeping concurrent edits', () => {
      const state = fixture('interrupt');
      const path = join(state.root, 'opencode.json');
      writeFileSync(path, '{"plugins":["other@1"]}\n');
      expect(() => run(state, { interruptAfter: 'config' })).toThrow(/interruption/u);
      expect(existsSync(statePaths(state.root).journal)).toBe(true);
      // A concurrent unrelated edit lands before recovery.
      writeFileSync(path, readFileSync(path, 'utf8').replace('"other@1"', '"other@1", "concurrent@2"'));
      const result = run(state);
      expect(result).toMatchObject({ status: 'complete', changed: true, recovered: true });
      expect(parse(readFileSync(path, 'utf8')).plugins).toEqual(['other@1', 'concurrent@2', `thoth-mem@${packageVersion}`]);
      expect(existsSync(statePaths(state.root).journal)).toBe(false);
    });

    test('an interrupted fresh run removes the created config before re-applying', () => {
      const state = fixture('interrupt-fresh');
      expect(() => run(state, { interruptAfter: 'config' })).toThrow(/interruption/u);
      expect(run(state)).toMatchObject({ recovered: true, changed: true });
    });

    test('a committed receipt after interruption only finishes cleanup', () => {
      const state = fixture('interrupt-receipt');
      expect(() => run(state, { interruptAfter: 'receipt' })).toThrow(/interruption/u);
      const result = run(state);
      expect(result).toMatchObject({ recovered: true, changed: false });
      expect(parse(readFileSync(join(state.root, 'opencode.json'), 'utf8')).plugins).toEqual([`thoth-mem@${packageVersion}`]);
      expect(existsSync(statePaths(state.root).journal)).toBe(false);
    });

    test('never reads a global journal', () => {
      const state = fixture('global-journal');
      mkdirSync(join(state.globalConfigDir, '.thoth-mem'), { recursive: true });
      writeFileSync(join(state.globalConfigDir, '.thoth-mem', 'opencode.in-progress.json'), '{"garbage":true}');
      const before = digest(state.home);
      expect(run(state)).toMatchObject({ status: 'complete', recovered: false });
      expect(digest(state.home)).toBe(before);
    });
  });

  describe('physical containment', () => {
    function link(target: string, path: string): void {
      symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
    }

    test('a linked .thoth-mem fails closed with zero mutation', () => {
      const state = fixture('link-state');
      const outside = tmp('link-state-outside');
      link(outside, join(state.root, '.thoth-mem'));
      const before = digest(outside);
      for (const planOnly of [true, false]) expect(() => run(state, { planOnly })).toThrow(/outside the project root/u);
      expect(digest(outside)).toBe(before);
      expect(existsSync(join(state.root, 'opencode.json'))).toBe(false);
    });

    test('a linked opencode.json fails closed with zero mutation', () => {
      const state = fixture('link-config');
      const outside = tmp('link-config-outside');
      writeFileSync(join(outside, 'target.json'), '{}\n');
      try { symlinkSync(join(outside, 'target.json'), join(state.root, 'opencode.json'), 'file'); } catch { return; } // File symlinks may need privileges on Windows.
      for (const planOnly of [true, false]) expect(() => run(state, { planOnly })).toThrow(/outside the project root/u);
      expect(readFileSync(join(outside, 'target.json'), 'utf8')).toBe('{}\n');
      expect(existsSync(join(state.root, '.thoth-mem'))).toBe(false);
    });

    test('a pending journal with a config path outside the root fails closed', () => {
      const state = fixture('journal-escape');
      const outside = tmp('journal-escape-outside');
      writeFileSync(join(outside, 'opencode.json'), '{}\n');
      mkdirSync(join(state.root, '.thoth-mem', 'receipts'), { recursive: true });
      writeFileSync(statePaths(state.root).journal, JSON.stringify({ schemaVersion: 1, host: 'opencode', scope: 'project', operationId: 'x', projectRoot: state.root, configPath: join(outside, 'opencode.json'), configExisted: true, configChanged: true, priorManagedPlugins: [], configBeforeText: '{}', configAfterText: '{}' }));
      expect(() => run(state)).toThrow(/invalid/u);
      expect(readFileSync(join(outside, 'opencode.json'), 'utf8')).toBe('{}\n');
    });
  });
});
