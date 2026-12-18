import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { setupPi, type PiExecutor, type PiPackageRecord } from '../../src/setup/pi.js';
import { projectStatePaths, userScopeActiveResult } from '../../src/setup/scope.js';

vi.mock('node:child_process', { spy: true });

const bases: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

const version = (JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { version: string }).version;
const npmSource = `npm:thoth-mem@${version}`;

function packageFixture(root: string): string {
  mkdirSync(join(root, 'dist'), { recursive: true });
  mkdirSync(join(root, 'integrations', 'pi', 'skills', 'thoth-mem', 'references'), { recursive: true });
  writeFileSync(join(root, 'dist', 'pi.js'), 'export default () => {}\n');
  writeFileSync(join(root, 'integrations', 'pi', 'skills', 'thoth-mem', 'SKILL.md'), '# thoth-mem\n');
  writeFileSync(join(root, 'integrations', 'pi', 'skills', 'thoth-mem', 'references', 'observation-review.md'), '# Observation review\n');
  writeFileSync(join(root, 'integrations', 'pi', 'skills', 'thoth-mem', 'references', 'pi.md'), '# Pi\n');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'thoth-mem', version, type: 'module', pi: { extensions: ['./dist/pi.js'], skills: ['./integrations/pi/skills/thoth-mem'] } }));
  return root;
}

interface Call { args: string[]; cwd: string | undefined }

// Models Pi 1.8.0: `--local --approve` writes the project scope of the cwd, anything else the user scope.
class FakeProjectPi implements PiExecutor {
  readonly calls: Call[] = [];
  userRecords: PiPackageRecord[] = [];
  projectRecords: PiPackageRecord[] = [];
  private fault: 'install' | null = null;
  constructor(private readonly publicRoot: string, private readonly projectHelp = true) {}
  failNextInstall(): void { this.fault = 'install'; }
  get mutations(): Call[] { return this.calls.filter(({ args }) => (args[0] === 'install' || args[0] === 'remove') && args[1] !== '--help'); }
  run(_command: string, args: string[], cwd?: string) {
    this.calls.push({ args, cwd });
    if (args[0] === '--version') return { status: 0, stdout: '1.8.0\n', stderr: '' };
    if (args[1] === '--help') return { status: 0, stdout: `${args[0]} --no-approve${this.projectHelp ? ' --local --approve' : ''}\n`, stderr: '' };
    if (args[0] === 'list') {
      const section = (title: string, records: PiPackageRecord[]) => records.length ? [title, ...records.flatMap((record) => [`  ${record.source}`, ...(record.installedPath === null ? [] : [`    ${record.installedPath}`])])] : [];
      const lines = [...section('User packages:', this.userRecords), ...(args[1] === '--approve' ? section('Project packages:', this.projectRecords) : [])];
      return { status: 0, stdout: `${(lines.length ? lines : ['No packages installed.']).join('\n')}\n`, stderr: '' };
    }
    const project = args.includes('--local');
    if (project && (!args.includes('--approve') || !cwd)) return { status: 1, stdout: '', stderr: '--local requires --approve and a project cwd' };
    const records = project ? this.projectRecords : this.userRecords;
    const source = args[1]!;
    if (args[0] === 'install') {
      const installedPath = source.startsWith('npm:') ? join(cwd ?? tmpdir(), '.pi', 'npm', 'node_modules', 'thoth-mem') : source;
      if (source.startsWith('npm:')) { rmSync(installedPath, { recursive: true, force: true }); cpSync(this.publicRoot, installedPath, { recursive: true }); }
      records.push({ scope: project ? 'project' : 'user', source, installedPath });
      if (project) this.writeSettings(cwd!);
      if (this.fault === 'install') { this.fault = null; return { status: 1, stdout: '', stderr: 'install failed after mutation' }; }
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'remove') {
      const index = records.findIndex((record) => record.source === source || record.installedPath === source);
      if (index < 0) return { status: 1, stdout: '', stderr: `No matching package found for ${source}` };
      const [removed] = records.splice(index, 1);
      if (removed!.source.startsWith('npm:') && removed!.installedPath !== null) rmSync(removed!.installedPath, { recursive: true, force: true });
      if (project) this.writeSettings(cwd!);
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unsupported' };
  }
  private writeSettings(cwd: string): void {
    mkdirSync(join(cwd, '.pi'), { recursive: true });
    writeFileSync(join(cwd, '.pi', 'settings.json'), `${JSON.stringify({ packages: this.projectRecords.map((record) => record.source) }, null, 2)}\n`);
  }
}

function treeSnapshot(root: string): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  const visit = (directory: string, prefix: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      if (lstatSync(path).isDirectory()) { entries.push([`${relative}/`, 'directory']); visit(path, relative); }
      else entries.push([relative, readFileSync(path).toString('base64')]);
    }
  };
  visit(root, '');
  return entries;
}

function fixture(setup = setupPi) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'thoth-pi-project-'))); bases.push(base);
  const homeDir = join(base, 'home');
  const piAgentDir = join(homeDir, '.pi', 'agent');
  mkdirSync(join(homeDir, '.config', 'thoth-mem'), { recursive: true });
  mkdirSync(piAgentDir, { recursive: true });
  writeFileSync(join(homeDir, '.config', 'thoth-mem', 'config.json'), '{"provider":{"dataDir":"/elsewhere"}}\n');
  writeFileSync(join(piAgentDir, 'settings.json'), '{"packages":["npm:user-package"]}\n');
  const env = { HOME: homeDir, USERPROFILE: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config'), PI_CODING_AGENT_DIR: piAgentDir };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const root = join(base, 'project'); mkdirSync(root);
  const outside = join(base, 'outside'); mkdirSync(outside);
  const publicRoot = packageFixture(join(base, 'public'));
  const localRoot = packageFixture(join(base, 'local'));
  const executor = new FakeProjectPi(publicRoot);
  const run = (extra: Parameters<typeof setupPi>[0] = {}) => setup({ homeDir, env, executor, scope: { kind: 'project', root }, ...extra });
  return { base, homeDir, root, outside, publicRoot, localRoot, executor, run, paths: projectStatePaths(root, 'pi') };
}

describe('Pi project-scope setup', () => {
  it('installs with --local --approve from cwd = root, keeps all state under the root and reruns without change', () => {
    const { root, homeDir, executor, run, paths } = fixture();
    const homeBefore = treeSnapshot(homeDir);
    const first = run();
    expect(first).toMatchObject({ host: 'pi', status: 'complete', changed: true, source: npmSource, receiptPath: paths.receiptPath, recovered: false, verification: { package: true, source: true, manifest: true } });
    expect(executor.mutations).toEqual([{ args: ['install', npmSource, '--local', '--approve'], cwd: root }]);
    expect(executor.calls.every(({ cwd }) => cwd === root)).toBe(true);
    expect(executor.calls.filter(({ args }) => args[0] === 'list' && args[1] !== '--help').every(({ args }) => args.join(' ') === 'list --approve')).toBe(true);
    expect(JSON.parse(readFileSync(paths.receiptPath, 'utf8'))).toMatchObject({ source: npmSource, provenance: 'public', installedPath: join(root, '.pi', 'npm', 'node_modules', 'thoth-mem') });
    expect(readFileSync(paths.gitignorePath, 'utf8')).toBe('*\n');
    expect(existsSync(paths.journalPath)).toBe(false);
    expect(JSON.parse(readFileSync(join(root, '.pi', 'settings.json'), 'utf8'))).toEqual({ packages: [npmSource] });
    expect(treeSnapshot(homeDir)).toEqual(homeBefore);

    const mutationCount = executor.mutations.length;
    expect(run()).toMatchObject({ status: 'complete', changed: false, actions: [] });
    expect(executor.mutations).toHaveLength(mutationCount);
  });

  it('requires --local and --approve in the capability probes before any mutation', () => {
    const { publicRoot, root, homeDir, run } = fixture();
    const executor = new FakeProjectPi(publicRoot, false);
    expect(() => run({ executor })).toThrow(/capability/u);
    expect(executor.mutations).toEqual([]);
    expect(treeSnapshot(root)).toEqual([]);
    expect(existsSync(join(homeDir, '.config', 'thoth-mem', 'receipts'))).toBe(false);
  });

  it('plan writes nothing, lists pending actions, and is empty only when the package and receipt are current', () => {
    const { root, homeDir, executor, run, paths } = fixture();
    const rootBefore = treeSnapshot(root); const homeBefore = treeSnapshot(homeDir);
    const fresh = run({ planOnly: true });
    expect(fresh).toMatchObject({ status: 'planned', changed: false, receiptPath: null, actions: [`pi install ${npmSource} --local --approve`, expect.stringContaining('verify '), expect.stringContaining('write project setup receipt')] });
    expect(treeSnapshot(root)).toEqual(rootBefore); expect(treeSnapshot(homeDir)).toEqual(homeBefore);
    expect(executor.mutations).toEqual([]);

    run();
    const current = treeSnapshot(root);
    expect(run({ planOnly: true })).toMatchObject({ status: 'planned', changed: false, actions: [] });
    expect(treeSnapshot(root)).toEqual(current);

    const receiptBytes = readFileSync(paths.receiptPath);
    rmSync(paths.receiptPath);
    expect(run({ planOnly: true }).actions).toEqual([expect.stringContaining('write project setup receipt')]);
    writeFileSync(paths.receiptPath, receiptBytes);

    const [removed] = executor.projectRecords.splice(0);
    expect(run({ planOnly: true }).actions).toContain(`pi install ${npmSource} --local --approve`);
    executor.projectRecords.push(removed!);
    expect(run({ planOnly: true }).actions).toEqual([]);
  });

  it('reports a missing runtime dependency of the built Pi bundle as pending', () => {
    const { base, root, localRoot, run } = fixture();
    cpSync(join(process.cwd(), 'dist', 'pi.js'), join(localRoot, 'dist', 'pi.js'));
    mkdirSync(join(localRoot, 'node_modules', '@modelcontextprotocol'), { recursive: true });
    for (const name of ['zod', '@modelcontextprotocol/client']) {
      symlinkSync(realpathSync.native(join(process.cwd(), 'node_modules', name)), join(localRoot, 'node_modules', name), 'junction');
    }
    run({ packageRoot: localRoot });
    expect(run({ packageRoot: localRoot, planOnly: true })).toMatchObject({ status: 'planned', changed: false, actions: [] });

    renameSync(join(localRoot, 'node_modules', 'zod'), join(base, 'detached-zod'));
    const before = treeSnapshot(root);
    expect(run({ packageRoot: localRoot, planOnly: true })).toMatchObject({ status: 'planned', changed: false, actions: expect.arrayContaining([expect.stringContaining('verify ')]), warnings: [expect.stringContaining('ERR_MODULE_NOT_FOUND')] });
    expect(treeSnapshot(root)).toEqual(before);
  });

  it('blocks writes during the load probe and never probes a project plan unrestricted', () => {
    const { root, homeDir, executor, run } = fixture();
    run();
    const childInvocations = vi.mocked(spawnSync);
    childInvocations.mockClear();
    const extensionPath = join(executor.projectRecords[0]!.installedPath!, 'dist', 'pi.js');
    const writeTarget = join(homeDir, 'must-not-be-created.txt');
    writeFileSync(extensionPath, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(writeTarget)}, 'changed');\n`);
    vi.stubEnv('NODE_OPTIONS', '--allow-fs-write=*');
    const projectBefore = treeSnapshot(root); const homeBefore = treeSnapshot(homeDir);
    expect(run({ planOnly: true })).toMatchObject({ status: 'planned', changed: false, actions: expect.arrayContaining([expect.stringContaining('verify ')]), warnings: [expect.stringContaining('load probe failed')] });
    expect(treeSnapshot(root)).toEqual(projectBefore);
    expect(treeSnapshot(homeDir)).toEqual(homeBefore);
    expect(childInvocations).toHaveBeenCalledTimes(1);
    const [command, argv, options] = childInvocations.mock.calls[0]!;
    expect(command).toBe(process.execPath);
    expect(argv).toEqual([expect.stringMatching(/^--(?:experimental-)?permission$/u), '--allow-fs-read=*', '--input-type=module', '--eval', expect.stringContaining('await import')]);
    expect(options).toMatchObject({ cwd: root, timeout: 10_000, maxBuffer: 256_000 });
    expect(options?.env).not.toHaveProperty('NODE_OPTIONS');
    expect(childInvocations.mock.results[0]!.value.stderr.toString()).toContain('ERR_ACCESS_DENIED');
  });

  it('recovers a committed receipt after a benign Skill edit without reinstalling', () => {
    const { executor, run, paths } = fixture();
    expect(() => run({ interruptAfter: 'commit-cleanup' })).toThrow(/Simulated Pi commit cleanup interruption/u);
    expect(JSON.parse(readFileSync(paths.journalPath, 'utf8'))).toMatchObject({ mutationPhase: 'receipt-committed' });
    const installedPath = executor.projectRecords[0]!.installedPath!;
    const skill = join(installedPath, 'integrations', 'pi', 'skills', 'thoth-mem', 'SKILL.md');
    const edited = `${readFileSync(skill, 'utf8')}\nBenign edit.\n`;
    writeFileSync(skill, edited);
    const receipt = JSON.parse(readFileSync(paths.receiptPath, 'utf8'));
    expect(Object.keys(receipt).sort()).toEqual(['host', 'installedPath', 'piVersion', 'provenance', 'schemaVersion', 'source', 'version']);
    // Older receipts can carry extra metadata; committed recovery only checks scope-local identity.
    writeFileSync(paths.receiptPath, JSON.stringify({ ...receipt, oldMetadata: { example: 'not identity' } }));
    expect(run()).toMatchObject({ status: 'complete', changed: true, recovered: true });
    expect(JSON.parse(readFileSync(paths.receiptPath, 'utf8'))).toEqual(receipt);
    expect(executor.mutations).toHaveLength(1);
    expect(existsSync(paths.journalPath)).toBe(false);
    expect(readFileSync(skill, 'utf8')).toBe(edited);
    expect(run({ planOnly: true })).toMatchObject({ status: 'planned', changed: false, actions: [] });
  });

  it('plan lists pending recovery of a project journal and leaves it untouched', () => {
    const { root, homeDir, executor, run, paths } = fixture();
    expect(() => run({ interruptAfter: 'install' })).toThrow(/Simulated/u);
    expect(existsSync(paths.journalPath)).toBe(true);
    const rootBefore = treeSnapshot(root); const homeBefore = treeSnapshot(homeDir);
    const plan = run({ planOnly: true });
    expect(plan).toMatchObject({ status: 'planned', changed: false });
    expect(plan.actions[0]).toContain('recover pending project setup journal');
    expect(treeSnapshot(root)).toEqual(rootBefore); expect(treeSnapshot(homeDir)).toEqual(homeBefore);

    expect(run()).toMatchObject({ status: 'complete', changed: true, recovered: true });
    expect(existsSync(paths.journalPath)).toBe(false);
    expect(executor.projectRecords).toHaveLength(1);
  });

  it('recovers a journal-owned npm registration whose payload disappeared', () => {
    const { root, executor, run, paths } = fixture();
    expect(() => run({ interruptAfter: 'install' })).toThrow(/Simulated/u);
    const configured = executor.projectRecords[0]!;
    rmSync(configured.installedPath!, { recursive: true });
    configured.installedPath = null;

    expect(run({ planOnly: true })).toMatchObject({ status: 'planned', changed: false, actions: expect.arrayContaining([expect.stringContaining('recover pending')]) });
    expect(executor.mutations).toHaveLength(1);
    expect(run()).toMatchObject({ status: 'complete', changed: true, recovered: true });
    expect(executor.mutations.slice(1)).toEqual([
      { args: ['remove', npmSource, '--local', '--approve'], cwd: root },
      { args: ['install', npmSource, '--local', '--approve'], cwd: root },
    ]);
    expect(existsSync(paths.journalPath)).toBe(false);
  });

  it('recovers when an interrupted switch leaves the prior npm registration without its payload', () => {
    const { localRoot, executor, run, paths } = fixture();
    run();
    expect(() => run({ packageRoot: localRoot, interruptAfter: 'remove' })).toThrow(/Simulated/u);
    executor.projectRecords.push({ scope: 'project', source: npmSource, installedPath: null });

    expect(run({ packageRoot: localRoot })).toMatchObject({ status: 'complete', recovered: true, source: localRoot });
    expect(existsSync(paths.journalPath)).toBe(false);
    expect(executor.mutations.slice(2).map(({ args }) => args.slice(0, 2))).toEqual([
      ['remove', npmSource], ['install', npmSource], ['remove', npmSource], ['install', localRoot],
    ]);
  });

  it('does not remove a missing npm registration when its expected destination escapes the root', () => {
    const { root, outside, executor, run, paths } = fixture();
    expect(() => run({ interruptAfter: 'install' })).toThrow(/Simulated/u);
    const modules = join(root, '.pi', 'npm', 'node_modules');
    rmSync(modules, { recursive: true });
    symlinkSync(outside, modules, 'junction');
    executor.projectRecords[0]!.installedPath = null;
    const journalBefore = readFileSync(paths.journalPath);

    expect(() => run()).toThrow(/resolves outside the project root/u);
    expect(executor.mutations).toHaveLength(1);
    expect(readFileSync(paths.journalPath)).toEqual(journalBefore);
    expect(treeSnapshot(outside)).toEqual([]);
  });

  it.each([false, true])('returns user-scope-active before any mutation or recovery (plan=%s)', (planOnly) => {
    const { base, root, homeDir, executor, run, paths } = fixture();
    mkdirSync(paths.receiptsDir, { recursive: true });
    writeFileSync(paths.journalPath, '{ pending project journal, even unreadable\n');
    executor.projectRecords.push({ scope: 'project', source: 'npm:other-project@1.0.0', installedPath: join(base, 'other') });
    executor.userRecords.push({ scope: 'user', source: 'npm:thoth-mem@0.0.1', installedPath: join(base, 'user-thoth-mem') });
    const rootBefore = treeSnapshot(root); const homeBefore = treeSnapshot(homeDir);
    const result = run({ planOnly });
    expect(result).toEqual(userScopeActiveResult('pi', root));
    expect(result).toMatchObject({ status: 'user-scope-active', changed: false, actions: [], receiptPath: null, recovered: false });
    expect(executor.mutations).toEqual([]);
    expect(executor.calls.every(({ cwd }) => cwd === root)).toBe(true);
    expect(treeSnapshot(root)).toEqual(rootBefore); expect(treeSnapshot(homeDir)).toEqual(homeBefore);
  });

  it('rolls back a failed install and recovers an interrupted one, preserving unrelated project and user packages', () => {
    const { base, executor, run, paths } = fixture();
    const unrelatedProject: PiPackageRecord = { scope: 'project', source: 'npm:unrelated-project@1.0.0', installedPath: join(base, 'unrelated-project') };
    const unrelatedUser: PiPackageRecord = { scope: 'user', source: 'npm:unrelated-user@1.0.0', installedPath: join(base, 'unrelated-user') };
    executor.projectRecords.push(unrelatedProject); executor.userRecords.push(unrelatedUser);

    executor.failNextInstall();
    expect(() => run()).toThrow(/installation failed/u);
    expect(executor.projectRecords).toEqual([unrelatedProject]);
    expect(executor.userRecords).toEqual([unrelatedUser]);
    expect(existsSync(paths.journalPath)).toBe(false);
    expect(existsSync(paths.receiptPath)).toBe(false);
    expect(executor.mutations.map(({ args }) => args.join(' '))).toEqual([`install ${npmSource} --local --approve`, `remove ${npmSource} --local --approve`]);

    expect(() => run({ interruptAfter: 'install' })).toThrow(/Simulated/u);
    expect(run()).toMatchObject({ status: 'complete', changed: true, recovered: true });
    expect(executor.projectRecords.map((record) => record.source).sort()).toEqual([npmSource, unrelatedProject.source].sort());
    expect(executor.userRecords).toEqual([unrelatedUser]);
  });

  it('restores only the prior local registration and keeps edits to the external checkout', () => {
    const { root, localRoot, executor, run, paths } = fixture();
    run({ packageRoot: localRoot });
    expect(() => run({ interruptAfter: 'remove' })).toThrow(/Simulated/u);
    writeFileSync(join(localRoot, 'new-edit.txt'), 'edited after interruption\n');
    const digest = () => createHash('sha256').update(JSON.stringify(treeSnapshot(localRoot))).digest('hex');
    const before = digest();

    // Recover, then fail the attempted switch again so the prior registration remains observable.
    expect(() => run({ failAfter: 'install' })).toThrow(/Injected/u);
    expect(executor.projectRecords).toEqual([{ scope: 'project', source: localRoot, installedPath: localRoot }]);
    expect(executor.mutations.at(-1)).toEqual({ args: ['install', localRoot, '--local', '--approve'], cwd: root });
    expect(JSON.parse(readFileSync(paths.receiptPath, 'utf8'))).toMatchObject({ source: localRoot });
    expect(digest()).toBe(before);
    expect(existsSync(paths.backupsDir)).toBe(false);
  });

  it('rechecks npm restore custody after Pi runs and refuses to replace an escaped payload', () => {
    const { root, localRoot, outside, executor, run, paths } = fixture();
    run();
    expect(() => run({ packageRoot: localRoot, interruptAfter: 'remove' })).toThrow(/Simulated/u);
    const modules = join(root, '.pi', 'npm', 'node_modules');
    const external = join(outside, 'thoth-mem');
    mkdirSync(external);
    writeFileSync(join(external, 'keep.txt'), 'unrelated external content\n');
    const before = treeSnapshot(outside);
    const swapAfterReinstall: PiExecutor = {
      run(command, args, cwd) {
        const result = executor.run(command, args, cwd);
        if (args[0] === 'install' && args[1] === npmSource) {
          renameSync(modules, join(root, 'moved-modules'));
          symlinkSync(outside, modules, 'junction');
        }
        return result;
      },
    };

    expect(() => run({ packageRoot: localRoot, executor: swapAfterReinstall })).toThrow(/outside the project root/u);
    expect(treeSnapshot(outside)).toEqual(before);
    expect(existsSync(paths.journalPath)).toBe(true);
  });

  it('fails closed when the npm package backup destination is linked outside the root', () => {
    const { localRoot, outside, executor, run, paths } = fixture();
    run();
    const mutationsBefore = executor.mutations.length;
    const swapAfterList: PiExecutor = {
      run(command, args, cwd) {
        const result = executor.run(command, args, cwd);
        if (args[0] === 'list' && args[1] === '--approve' && !existsSync(paths.backupsDir)) symlinkSync(outside, paths.backupsDir, 'junction');
        return result;
      },
    };

    expect(() => run({ packageRoot: localRoot, executor: swapAfterList })).toThrow(/outside the project root/u);
    expect(treeSnapshot(outside)).toEqual([]);
    expect(executor.mutations).toHaveLength(mutationsBefore);
  });

  it('repairs a receipt-owned corrupted project package with --local --approve remove and install', () => {
    const { root, executor, run } = fixture();
    run();
    const extensionPath = join(root, '.pi', 'npm', 'node_modules', 'thoth-mem', 'dist', 'pi.js');
    writeFileSync(extensionPath, 'corrupted\n');
    expect(() => run({ failAfter: 'install' })).toThrow(/Injected/u);
    expect(readFileSync(extensionPath, 'utf8')).toBe('corrupted\n');
    expect(run()).toMatchObject({ status: 'complete', changed: true });
    expect(executor.mutations.slice(-2).map(({ args, cwd }) => ({ args, cwd }))).toEqual([
      { args: ['remove', npmSource, '--local', '--approve'], cwd: root },
      { args: ['install', npmSource, '--local', '--approve'], cwd: root },
    ]);
    expect(readFileSync(extensionPath, 'utf8')).toBe('export default () => {}\n');
    expect(run()).toMatchObject({ changed: false, actions: [] });
  });

  it('installs and reruns a local package root as the absolute local source', () => {
    const { root, localRoot, executor, run } = fixture();
    const first = run({ packageRoot: localRoot });
    expect(first).toMatchObject({ status: 'complete', changed: true, source: localRoot });
    expect(executor.mutations).toEqual([{ args: ['install', localRoot, '--local', '--approve'], cwd: root }]);
    expect(executor.projectRecords).toEqual([{ scope: 'project', source: localRoot, installedPath: localRoot }]);
    expect(run({ packageRoot: localRoot })).toMatchObject({ changed: false, actions: [] });
    expect(run({ packageRoot: localRoot, planOnly: true }).actions).toEqual([]);
  });

  it('does not treat a local source resolving to a different path as current', () => {
    const { localRoot, publicRoot, executor, run } = fixture();
    executor.projectRecords.push({ scope: 'project', source: localRoot, installedPath: publicRoot });
    expect(() => run({ packageRoot: localRoot, planOnly: true })).toThrow(/Unowned/u);
    expect(executor.mutations).toEqual([]);
  });

  it('rejects a project package installed outside the project .pi directory as not current', () => {
    const { base, publicRoot, executor, run } = fixture();
    executor.projectRecords.push({ scope: 'project', source: npmSource, installedPath: publicRoot });
    expect(() => run()).toThrow(/outside the project \.pi directory|Unowned/u);
    expect(executor.mutations).toEqual([]);
    expect(existsSync(join(base, 'project', '.thoth-mem'))).toBe(false);
  });

  it.each(['.pi', '.thoth-mem'])('fails closed with zero mutation when %s is linked outside the root', (name) => {
    const { root, outside, homeDir, executor, run } = fixture();
    symlinkSync(outside, join(root, name), 'junction');
    const outsideBefore = treeSnapshot(outside); const homeBefore = treeSnapshot(homeDir);
    for (const planOnly of [true, false]) expect(() => run({ planOnly })).toThrow(/outside the project root/u);
    expect(executor.mutations).toEqual([]);
    expect(treeSnapshot(outside)).toEqual(outsideBefore); expect(treeSnapshot(homeDir)).toEqual(homeBefore);
  });

  it('leaves the whole isolated home unchanged and writes thoth-mem state only under the root', () => {
    const { root, homeDir, run } = fixture();
    const homeBefore = treeSnapshot(homeDir);
    expect(() => run({ interruptAfter: 'install' })).toThrow(/Simulated/u);
    run(); run(); run({ planOnly: true });
    expect(treeSnapshot(homeDir)).toEqual(homeBefore);
    expect(readdirSync(root).sort()).toEqual(['.pi', '.thoth-mem']);
    expect(treeSnapshot(join(root, '.thoth-mem')).map(([path]) => path)).toEqual(['.gitignore', 'receipts/', 'receipts/pi.json']);
  });

  it('reports pending without executing the extension if Node lacks permission flags', async () => {
    const allowedFlags = process.allowedNodeEnvironmentFlags;
    let setup: typeof setupPi;
    try {
      Object.defineProperty(process, 'allowedNodeEnvironmentFlags', { value: new Set<string>() });
      vi.resetModules();
      ({ setupPi: setup } = await import('../../src/setup/pi.js'));
    } finally {
      Object.defineProperty(process, 'allowedNodeEnvironmentFlags', { value: allowedFlags });
    }
    const { root, executor, run } = fixture(setup);
    run();
    const childInvocations = vi.mocked(spawnSync);
    childInvocations.mockClear();
    const before = treeSnapshot(root);
    expect(run({ planOnly: true })).toMatchObject({
      status: 'planned', changed: false,
      actions: [expect.stringContaining('verify ')],
      warnings: [expect.stringContaining('does not support the permission model')],
    });
    expect(childInvocations).not.toHaveBeenCalled();
    expect(executor.mutations).toHaveLength(1);
    expect(treeSnapshot(root)).toEqual(before);
  });
});
