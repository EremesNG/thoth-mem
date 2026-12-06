import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

import type { ProjectIdentityInput } from '../memory-core/contracts.js';

export const PROJECT_ID_MARKER = 'thoth-mem.project-id';

export interface ProjectIdentityResolverOptions {
  link?: (existingPath: string, newPath: string) => void;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\n$/u;

function normalizePath(directory: string): string {
  return resolve(directory).replaceAll('\\', '/').replace(/\/$/u, '');
}

interface GitRequest {
  directory: string;
  args: string[];
  allowNonRepository?: boolean;
  env?: NodeJS.ProcessEnv;
}

// Resolution steps yield Git requests so one implementation serves both drivers.
type GitSteps<T> = Generator<GitRequest, T, string | null>;

const GIT_MAX_BUFFER = 1024 * 1024;
const GIT_OPTIONS = { encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER, windowsHide: true } as const;

function gitUnavailable(message: string): Error {
  return new Error(`Git project identity is unavailable: ${message}`);
}

function gitExitResult(request: GitRequest, stdout: string, stderr: string): null {
  const diagnostic = `${stderr}\n${stdout}`;
  if (request.allowNonRepository && /not a git repository|outside repository/iu.test(diagnostic)) return null;
  throw gitUnavailable(diagnostic.trim().slice(0, 300));
}

function runGitSync(request: GitRequest): string | null {
  const result = spawnSync('git', ['-C', request.directory, ...request.args], { ...GIT_OPTIONS, env: request.env });
  if (result.error) throw gitUnavailable(result.error.message);
  if (result.status !== 0) return gitExitResult(request, result.stdout, result.stderr);
  return result.stdout;
}

function runGitAsync(request: GitRequest): Promise<string | null> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', ['-C', request.directory, ...request.args], {
      env: request.env, windowsHide: GIT_OPTIONS.windowsHide, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    const collect = (chunks: Buffer[]) => (chunk: Buffer): void => {
      if (bytes > GIT_MAX_BUFFER) return;
      // spawnSync limits the combined raw bytes, unlike execFile's per-stream cap.
      bytes += chunk.length;
      if (bytes > GIT_MAX_BUFFER) {
        reject(gitUnavailable('spawn git ENOBUFS'));
        child.kill();
        return;
      }
      chunks.push(chunk);
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.once('error', (error) => reject(gitUnavailable(error.message)));
    child.once('close', (status) => {
      if (bytes > GIT_MAX_BUFFER) return;
      const output = Buffer.concat(stdout).toString('utf8');
      try {
        resolvePromise(status === 0 ? output : gitExitResult(request, output, Buffer.concat(stderr).toString('utf8')));
      } catch (failure) { reject(failure); }
    });
  });
}

function driveSync<T>(steps: GitSteps<T>): T {
  let step = steps.next();
  while (!step.done) {
    let output: string | null;
    try { output = runGitSync(step.value); } catch (error) { step = steps.throw(error); continue; }
    step = steps.next(output);
  }
  return step.value;
}

async function driveAsync<T>(steps: GitSteps<T>): Promise<T> {
  let step = steps.next();
  while (!step.done) {
    let output: string | null;
    try { output = await runGitAsync(step.value); } catch (error) { step = steps.throw(error); continue; }
    step = steps.next(output);
  }
  return step.value;
}

export function normalizeGitRemote(remote: string): string | undefined {
  if (/[\s\\?#\p{Cc}]/u.test(remote) || /^[a-z]:/iu.test(remote)) return undefined;
  const scp = remote.includes('://') ? null : /^(?:[^@/:]+@)?(\[[^\]]+\]|[^@/:]+):\/?([^/:].*)$/u.exec(remote);
  const remoteUrl = /^(https|ssh):\/\/([^/]+)\/(.+)$/iu.exec(scp ? `ssh://${scp[1]}/${scp[2]}` : remote);
  if (!remoteUrl) return undefined;
  const [, scheme, authority, rawPath] = remoteUrl;
  // Parse only the authority so URL normalization cannot rewrite the repository path.
  const address = URL.parse(`ssh://${authority}`);
  if (!address?.hostname) return undefined;

  const path = rawPath.replace(/\/+$/u, '').replace(/\.git$/u, '');
  const segments = path.split('/');
  if (segments.length < 2 || segments.some((segment) => !segment || segment === '.' || segment === '..')) return undefined;
  const defaultPort = scheme.toLowerCase() === 'ssh' ? '22' : '443';
  const port = address.port && address.port !== defaultPort ? `:${address.port}` : '';
  return `${address.hostname.toLowerCase()}${port}/${path}`;
}

function* readGitFingerprint(directory: string, args: string[]): GitSteps<string | undefined> {
  try {
    // Keep the history walk offline even when a partial clone is missing objects.
    const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };
    return (yield { directory, args, env })?.replace(/\r?\n$/u, '');
  } catch {
    return undefined;
  }
}

function* gitFingerprints(directory: string): GitSteps<ProjectIdentityInput['fingerprints']> {
  const origin = yield* readGitFingerprint(directory, ['remote', 'get-url', 'origin']);
  const remote = origin && normalizeGitRemote(origin);
  const roots = yield* readGitFingerprint(directory, ['rev-list', '--max-parents=0', 'HEAD']);
  if (!remote && !roots) return undefined;
  return {
    ...(remote ? { remote } : {}),
    ...(roots ? { rootCommits: roots.split(/\r?\n/u).sort() } : {}),
  };
}

function readMarker(markerPath: string): string {
  const marker = lstatSync(markerPath);
  if (marker.isSymbolicLink() || !marker.isFile() || marker.size > 64) {
    throw new Error('Git project identity marker is unsafe');
  }
  const content = readFileSync(markerPath, 'utf8');
  if (!UUID_PATTERN.test(content)) throw new Error('Git project identity marker is malformed');
  return content.slice(0, -1);
}

function publishMarker(commonDirectory: string, options: ProjectIdentityResolverOptions): string {
  const markerPath = join(commonDirectory, PROJECT_ID_MARKER);
  if (existsSync(markerPath)) return readMarker(markerPath);

  const candidate = randomUUID();
  const temporaryPath = join(commonDirectory, `${PROJECT_ID_MARKER}.${process.pid}.${randomUUID()}.tmp`);
  let descriptor: number | null = null;
  try {
    descriptor = openSync(temporaryPath, 'wx', 0o600);
    writeFileSync(descriptor, `${candidate}\n`, { encoding: 'utf8' });
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    try {
      (options.link ?? linkSync)(temporaryPath, markerPath);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') {
        throw new Error(`Git project identity marker cannot be published atomically: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return readMarker(markerPath);
  } finally {
    if (descriptor !== null) closeSync(descriptor);
    rmSync(temporaryPath, { force: true });
  }
}

function* worktreePaths(directory: string): GitSteps<string[]> {
  const output = yield { directory, args: ['worktree', 'list', '--porcelain', '-z'] };
  if (output === null) return [];
  const paths = output
    .split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => {
      const path = field.slice('worktree '.length);
      return normalizePath(existsSync(path) ? realpathSync.native(path) : path);
    });
  return [...new Set(paths)];
}

export function resolveLocalProjectIdentity(directory: string, options: ProjectIdentityResolverOptions = {}): ProjectIdentityInput {
  return driveSync(resolutionSteps(directory, options));
}

// Hosts with a live event loop must use this form so Git never blocks it.
export function resolveLocalProjectIdentityAsync(directory: string, options: ProjectIdentityResolverOptions = {}): Promise<ProjectIdentityInput> {
  return driveAsync(resolutionSteps(directory, options));
}

function* resolutionSteps(directory: string, options: ProjectIdentityResolverOptions): GitSteps<ProjectIdentityInput> {
  if (!existsSync(resolve(directory))) {
    const normalized = normalizePath(directory);
    return { key: `path:${normalized}`, name: basename(normalized), aliases: [], rootHint: resolve(directory) };
  }
  // The native API also expands Windows 8.3 names to a stable long path.
  const root = realpathSync.native(resolve(directory));
  if (!statSync(root).isDirectory()) throw new Error('Project workspace must be a directory');
  const insideWorktree = yield { directory: root, args: ['rev-parse', '--is-inside-work-tree'], allowNonRepository: true };
  if (insideWorktree === null || insideWorktree.trim() !== 'true') {
    return { key: `path:${normalizePath(root)}`, name: basename(root), aliases: [], rootHint: root };
  }

  const commonOutput = yield { directory: root, args: ['rev-parse', '--path-format=absolute', '--git-common-dir'] };
  if (commonOutput === null) throw new Error('Git common directory is unavailable');
  const commonDirectory = realpathSync.native(resolve(root, commonOutput.trim()));
  if (!statSync(commonDirectory).isDirectory()) throw new Error('Git common directory is invalid');
  const markerPath = join(commonDirectory, PROJECT_ID_MARKER);
  if (dirname(markerPath) !== commonDirectory) throw new Error('Git project identity marker escaped its boundary');

  const uuid = publishMarker(commonDirectory, options);
  const orderedWorktrees = yield* worktreePaths(root);
  const currentPath = normalizePath(root);
  const paths = orderedWorktrees.includes(currentPath) ? orderedWorktrees : [currentPath, ...orderedWorktrees];
  const mainWorktree = paths[0] ?? currentPath;
  const fingerprints = yield* gitFingerprints(root);
  return {
    key: `git:${uuid}`,
    name: basename(mainWorktree),
    aliases: paths.map((path) => `path:${path}`),
    rootHint: root,
    ...(fingerprints ? { fingerprints } : {}),
  };
}
