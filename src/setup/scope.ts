import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { getRuntimeConfigPath } from '../config/runtime.js';
import { getOpenCodeConfigDirectory } from './opencode-config.js';
import { atomicWriteText, isPathWithin } from './transaction.js';

export type SetupScope = { kind: 'user' } | { kind: 'project'; root: string };
export type SetupHost = 'opencode' | 'codex' | 'claude' | 'pi';

export interface SetupScopeEnvironment {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface SetupScopeRequest {
  host: SetupHost;
  scope?: string;
  projectRoot?: string;
  dataDir?: string;
  localPackageRoot?: string;
}

export interface ProjectStatePaths {
  stateDir: string;
  gitignorePath: string;
  receiptsDir: string;
  receiptPath: string;
  journalPath: string;
  backupsDir: string;
}

export interface UserScopeActiveResult {
  status: 'user-scope-active';
  changed: false;
  actions: [];
  receiptPath: null;
  recovered: false;
  warnings: [string];
  host: SetupHost;
  scope: 'project';
  projectRoot: string;
}

export type ProjectScopeDecoration = { host: SetupHost; scope: 'project'; projectRoot: string };

export class SetupScopeError extends Error {}

export const USER_SCOPE: SetupScope = { kind: 'user' };

function nativeRealpath(path: string): string {
  return realpathSync.native(path);
}

// Real path of the deepest existing ancestor plus the not-yet-existing remainder.
function realpathLenient(path: string): string {
  const absolute = resolve(path);
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try { return join(nativeRealpath(current), ...missing.reverse()); }
    catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(current.slice(parent.length).replace(/^[\\/]+/u, ''));
      current = parent;
    }
  }
}

function envPath(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  return env[name]?.trim() ? resolve(env[name]!) : fallback;
}

export function protectedGlobalDirectories(options: SetupScopeEnvironment = {}): string[] {
  const env = options.env ?? process.env;
  const homeDir = resolve(options.homeDir ?? homedir());
  const directories = [
    dirname(getRuntimeConfigPath({ env, homeDir })),
    getOpenCodeConfigDirectory({ env, homeDir }),
    envPath(env, 'CLAUDE_CONFIG_DIR', join(homeDir, '.claude')),
    envPath(env, 'PI_CODING_AGENT_DIR', join(homeDir, '.pi', 'agent')),
    envPath(env, 'CODEX_HOME', join(homeDir, '.codex')),
  ];
  return directories.map(realpathLenient);
}

export function resolveProjectRoot(rawRoot: string | undefined, options: SetupScopeEnvironment = {}): string {
  if (!rawRoot?.trim()) throw new SetupScopeError('setup --scope=project requires --project-root');
  if (rawRoot.includes('\0') || !isAbsolute(rawRoot)) throw new SetupScopeError('setup --project-root must be an absolute directory');
  let root: string;
  try {
    root = nativeRealpath(rawRoot);
    if (!statSync(root).isDirectory()) throw new Error('not a directory');
  } catch { throw new SetupScopeError('setup --project-root must be an existing directory'); }
  if (root === realpathLenient(options.homeDir ?? homedir())) throw new SetupScopeError('setup --project-root must not be the home directory');
  const overlap = protectedGlobalDirectories(options).find((directory) => isPathWithin(directory, root) || isPathWithin(root, directory));
  if (overlap) throw new SetupScopeError(`setup --project-root must not overlap the protected global directory ${overlap}`);
  return root;
}

export function resolveSetupScope(request: SetupScopeRequest, options: SetupScopeEnvironment = {}): SetupScope {
  const { host, scope, projectRoot } = request;
  if (scope !== undefined && scope !== 'user' && scope !== 'project') throw new SetupScopeError('setup --scope must be user or project');
  if (scope !== 'project') {
    if (projectRoot !== undefined) throw new SetupScopeError('setup --project-root requires --scope=project');
    return USER_SCOPE;
  }
  if (host === 'codex') throw new SetupScopeError('setup project scope is not supported for codex; codex supports only user scope');
  if (request.dataDir !== undefined) throw new SetupScopeError('setup --data-dir is not supported with project scope');
  if (host === 'claude' && request.localPackageRoot !== undefined) throw new SetupScopeError('setup --local-package-root is not supported for claude project scope');
  return { kind: 'project', root: resolveProjectRoot(projectRoot, options) };
}

export function projectStatePaths(root: string, host: SetupHost): ProjectStatePaths {
  const stateDir = join(root, '.thoth-mem');
  const receiptsDir = join(stateDir, 'receipts');
  return {
    stateDir,
    gitignorePath: join(stateDir, '.gitignore'),
    receiptsDir,
    receiptPath: join(receiptsDir, `${host}.json`),
    journalPath: join(receiptsDir, `${host}.in-progress.json`),
    backupsDir: join(receiptsDir, 'backups'),
  };
}

// Fails closed when any existing component of `target` resolves outside the root's real path.
export function assertPhysicallyContained(root: string, target: string): void {
  const rootReal = nativeRealpath(root);
  const relation = relative(resolve(root), resolve(target));
  if (isAbsolute(relation) || relation === '..' || relation.startsWith(`..${sep}`)) throw new SetupScopeError(`project path is outside the project root: ${target}`);
  let current = resolve(root);
  for (const segment of relation.split(sep).filter(Boolean)) {
    current = join(current, segment);
    try { lstatSync(current); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      throw new SetupScopeError(`project path cannot be inspected: ${current}`);
    }
    let real: string;
    try { real = nativeRealpath(current); }
    catch { throw new SetupScopeError(`project path cannot be resolved: ${current}`); }
    if (!isPathWithin(rootReal, real)) throw new SetupScopeError(`project path resolves outside the project root: ${current}`);
  }
}

// Returns true when the file was created; an existing file is left untouched.
export function ensureProjectGitignore(root: string): boolean {
  const gitignorePath = join(root, '.thoth-mem', '.gitignore');
  assertPhysicallyContained(root, gitignorePath);
  if (existsSync(gitignorePath)) return false;
  atomicWriteText(gitignorePath, '*\n');
  return true;
}

export function userScopeActiveResult(host: SetupHost, projectRoot: string): UserScopeActiveResult {
  return {
    status: 'user-scope-active',
    changed: false,
    actions: [],
    receiptPath: null,
    recovered: false,
    warnings: [`${host} already has a user-scope thoth-mem activation; project scope setup was not applied`],
    host,
    scope: 'project',
    projectRoot,
  };
}

export function decorateProjectResult<T extends object>(result: T, host: SetupHost, projectRoot: string): T & ProjectScopeDecoration {
  return { ...result, host, scope: 'project', projectRoot };
}
