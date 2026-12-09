import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  SetupScopeError,
  assertPhysicallyContained,
  decorateProjectResult,
  ensureProjectGitignore,
  projectStatePaths,
  protectedGlobalDirectories,
  resolveProjectRoot,
  resolveSetupScope,
  userScopeActiveResult,
} from '../../src/setup/scope.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function sandbox() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'thoth-scope-')));
  roots.push(base);
  const homeDir = join(base, 'home');
  const project = join(base, 'project');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(project, { recursive: true });
  // Explicit env overrides for every protected host directory keep the real home out of play.
  const env: NodeJS.ProcessEnv = {
    XDG_CONFIG_HOME: join(base, 'xdg'),
    OPENCODE_CONFIG_DIR: join(base, 'oc'),
    CLAUDE_CONFIG_DIR: join(base, 'claude'),
    PI_CODING_AGENT_DIR: join(base, 'pi-agent'),
    CODEX_HOME: join(base, 'codex'),
  };
  return { base, homeDir, project, env, options: { env, homeDir } };
}

describe('resolveProjectRoot', () => {
  it('returns the realpath of an absolute existing directory', () => {
    const { project, options } = sandbox();
    expect(resolveProjectRoot(project, options)).toBe(realpathSync.native(project));
  });

  it('rejects missing, relative, missing-on-disk and non-directory roots', () => {
    const { base, project, options } = sandbox();
    const file = join(base, 'file.txt');
    writeFileSync(file, 'x');
    for (const root of [undefined, '', 'relative/dir', join(project, 'missing'), file]) {
      expect(() => resolveProjectRoot(root, options)).toThrow(SetupScopeError);
    }
  });

  it('rejects the home directory but allows directories inside it', () => {
    const { homeDir, options } = sandbox();
    expect(() => resolveProjectRoot(homeDir, options)).toThrow(/home directory/u);
    const inside = join(homeDir, 'work');
    mkdirSync(inside);
    expect(resolveProjectRoot(inside, options)).toBe(realpathSync.native(inside));
  });

  it('rejects roots equal to, inside, or containing each protected global directory', () => {
    const { base, homeDir, options } = sandbox();
    for (const directory of protectedGlobalDirectories(options)) {
      mkdirSync(directory, { recursive: true });
      expect(() => resolveProjectRoot(directory, options)).toThrow(/protected global/u);
      const inside = join(directory, 'nested');
      mkdirSync(inside, { recursive: true });
      expect(() => resolveProjectRoot(inside, options)).toThrow(/protected global/u);
    }
    expect(() => resolveProjectRoot(base, options)).toThrow(/protected global/u);
    // Default (non-overridden) locations under the isolated home are protected too.
    const defaults = { env: {}, homeDir };
    for (const relative of [['.config', 'thoth-mem'], ['.config', 'opencode'], ['.claude'], ['.pi', 'agent'], ['.codex']]) {
      const directory = join(homeDir, ...relative);
      mkdirSync(directory, { recursive: true });
      expect(() => resolveProjectRoot(directory, defaults)).toThrow(/protected global/u);
      expect(() => resolveProjectRoot(join(homeDir, relative[0]!), defaults)).toThrow(/protected global/u);
    }
  });

  it('rejects a project root whose own .claude is the Claude config dir', () => {
    const { project, homeDir } = sandbox();
    const env = { CLAUDE_CONFIG_DIR: join(project, '.claude') };
    expect(() => resolveProjectRoot(project, { env, homeDir })).toThrow(/protected global/u);
  });

  it('honours XDG_CONFIG_HOME for the thoth-mem config directory', () => {
    const { base, homeDir } = sandbox();
    const xdg = join(base, 'xdg-only');
    mkdirSync(join(xdg, 'thoth-mem'), { recursive: true });
    expect(() => resolveProjectRoot(join(xdg, 'thoth-mem'), { env: { XDG_CONFIG_HOME: xdg }, homeDir })).toThrow(/protected global/u);
  });
});

describe('resolveSetupScope', () => {
  it('defaults to user scope and rejects a project root without project scope', () => {
    const { project, options } = sandbox();
    expect(resolveSetupScope({ host: 'pi' }, options)).toEqual({ kind: 'user' });
    expect(resolveSetupScope({ host: 'pi', scope: 'user' }, options)).toEqual({ kind: 'user' });
    expect(() => resolveSetupScope({ host: 'pi', projectRoot: project }, options)).toThrow(SetupScopeError);
    expect(() => resolveSetupScope({ host: 'pi', scope: 'user', projectRoot: project }, options)).toThrow(SetupScopeError);
  });

  it('resolves project scope for supported hosts and rejects the documented conflicts', () => {
    const { project, options } = sandbox();
    const root = realpathSync.native(project);
    for (const host of ['opencode', 'pi', 'claude'] as const) {
      expect(resolveSetupScope({ host, scope: 'project', projectRoot: project }, options)).toEqual({ kind: 'project', root });
    }
    expect(() => resolveSetupScope({ host: 'codex', scope: 'project', projectRoot: project }, options))
      .toThrow('setup project scope is not supported for codex; codex supports only user scope');
    expect(() => resolveSetupScope({ host: 'pi', scope: 'workspace' }, options)).toThrow(/user or project/u);
    expect(() => resolveSetupScope({ host: 'pi', scope: 'project' }, options)).toThrow(/requires --project-root/u);
    expect(() => resolveSetupScope({ host: 'pi', scope: 'project', projectRoot: project, dataDir: join(project, 'd') }, options)).toThrow(/--data-dir/u);
    expect(() => resolveSetupScope({ host: 'claude', scope: 'project', projectRoot: project, localPackageRoot: project }, options)).toThrow(/--local-package-root/u);
    expect(resolveSetupScope({ host: 'pi', scope: 'project', projectRoot: project, localPackageRoot: project }, options)).toEqual({ kind: 'project', root });
  });
});

describe('project state helpers', () => {
  it('derives receipt, journal and backup paths under <root>/.thoth-mem', () => {
    const paths = projectStatePaths(join('/r'), 'pi');
    expect(paths.receiptPath).toBe(join('/r', '.thoth-mem', 'receipts', 'pi.json'));
    expect(paths.journalPath).toBe(join('/r', '.thoth-mem', 'receipts', 'pi.in-progress.json'));
    expect(paths.backupsDir).toBe(join('/r', '.thoth-mem', 'receipts', 'backups'));
    expect(paths.gitignorePath).toBe(join('/r', '.thoth-mem', '.gitignore'));
  });

  it('writes the self-ignoring .gitignore once and leaves an existing file untouched', () => {
    const { project } = sandbox();
    expect(ensureProjectGitignore(project)).toBe(true);
    const path = join(project, '.thoth-mem', '.gitignore');
    expect(readFileSync(path, 'utf8')).toBe('*\n');
    expect(ensureProjectGitignore(project)).toBe(false);
    writeFileSync(path, '*\n!keep\n');
    expect(ensureProjectGitignore(project)).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe('*\n!keep\n');
  });
});

describe('assertPhysicallyContained', () => {
  it('accepts existing and not-yet-existing paths inside the root', () => {
    const { project } = sandbox();
    mkdirSync(join(project, '.thoth-mem'));
    expect(() => assertPhysicallyContained(project, join(project, '.thoth-mem', 'receipts', 'pi.json'))).not.toThrow();
    expect(() => assertPhysicallyContained(project, join(project, 'a', 'b'))).not.toThrow();
  });

  it('rejects lexical escapes', () => {
    const { base, project } = sandbox();
    expect(() => assertPhysicallyContained(project, join(base, 'elsewhere'))).toThrow(SetupScopeError);
  });

  it('fails closed when .thoth-mem is a junction or symlink pointing outside the root', () => {
    const { base, project } = sandbox();
    const outside = join(base, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(project, '.thoth-mem'), 'junction');
    expect(() => assertPhysicallyContained(project, join(project, '.thoth-mem', 'receipts', 'pi.json'))).toThrow(/outside the project root/u);
    expect(() => ensureProjectGitignore(project)).toThrow(SetupScopeError);
    expect(existsSync(join(outside, '.gitignore'))).toBe(false);
  });

  it('fails closed on a link to a file outside the root and on a dangling link', () => {
    const { base, project } = sandbox();
    const outsideFile = join(base, 'outside.json');
    writeFileSync(outsideFile, '{}');
    try { symlinkSync(outsideFile, join(project, 'opencode.json'), 'file'); }
    catch { return; } // file symlinks need privileges on Windows
    expect(() => assertPhysicallyContained(project, join(project, 'opencode.json'))).toThrow(SetupScopeError);
    symlinkSync(join(base, 'missing-target'), join(project, 'dangling'), 'junction');
    expect(() => assertPhysicallyContained(project, join(project, 'dangling', 'x'))).toThrow(SetupScopeError);
  });
});

describe('conflict result and decoration', () => {
  it('builds the user-scope-active result with exact fields', () => {
    expect(userScopeActiveResult('opencode', '/root')).toEqual({
      status: 'user-scope-active',
      changed: false,
      actions: [],
      receiptPath: null,
      recovered: false,
      warnings: [expect.stringContaining('opencode')],
      host: 'opencode',
      scope: 'project',
      projectRoot: '/root',
    });
    expect(Object.keys(userScopeActiveResult('pi', '/root'))).toEqual(['status', 'changed', 'actions', 'receiptPath', 'recovered', 'warnings', 'host', 'scope', 'projectRoot']);
  });

  it('decorates host results without mutating them', () => {
    const result = { status: 'planned', changed: false, actions: [] as string[] };
    expect(decorateProjectResult(result, 'claude', '/root')).toEqual({ ...result, host: 'claude', scope: 'project', projectRoot: '/root' });
    expect(result).toEqual({ status: 'planned', changed: false, actions: [] });
  });
});
