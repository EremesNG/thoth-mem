import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { afterEach, describe, expect, it, vi } from 'vitest';

const setupPiMock = vi.hoisted(() => vi.fn());
const setupOpenCodeMock = vi.hoisted(() => vi.fn());
const setupNativeManagerMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/setup/pi.js', () => ({ setupPi: setupPiMock }));
vi.mock('../../src/setup/opencode.js', () => ({ setupOpenCode: setupOpenCodeMock }));
vi.mock('../../src/setup/native-manager.js', () => ({ setupNativeManager: setupNativeManagerMock }));

import { CANONICAL_PLUGIN_INVENTORY } from '../../src/integration/package-inventory.js';
import { runCli } from '../../src/cli.js';

describe('first-product native setup boundary', () => {
  it('points human setup to the optional README instructions once and leaves JSON output unchanged', async () => {
    const result = { host: 'pi', status: 'planned', changed: false, actions: [], receiptPath: null, warnings: [] };
    setupPiMock.mockReturnValue(result);
    let stdout = '';
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((value) => { stdout += String(value); return true; });
    try {
      expect(await runCli(['setup', 'pi', '--plan'])).toBe(0);
      const pointer = 'Optional AGENTS.md/CLAUDE.md instructions: README.md#optional-agent-instructions';
      expect(stdout.split('\n').filter((line) => line === pointer)).toHaveLength(1);
      stdout = '';
      expect(await runCli(['setup', 'pi', '--plan', '--json'])).toBe(0);
      expect(stdout).toBe(`${JSON.stringify(result, null, 2)}\n`);
      expect(stdout).not.toContain(pointer);
    } finally { stdoutSpy.mockRestore(); setupPiMock.mockClear(); }
  });

  it('advertises Pi setup and rejects project scope without a root before manager access', async () => {
    let stdout = ''; let stderr = '';
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((value) => { stdout += String(value); return true; });
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((value) => { stderr += String(value); return true; });
    try {
      expect(await runCli(['--help'])).toBe(0);
      expect(stdout).toContain('setup <opencode|codex|claude|pi>');
      expect(await runCli(['setup', 'pi', '--scope', 'project'])).toBe(2);
      expect(stderr).toContain('requires --project-root');
    } finally { stdoutSpy.mockRestore(); stderrSpy.mockRestore(); }
  });

  it('parses the exact Pi setup flags and rejects duplicate or unknown options', async () => {
    const root = mkdtempSync(join(tmpdir(), 'thoth-pi-cli-'));
    const localRoot = join(root, 'package'); const dataDir = join(root, 'data');
    setupPiMock.mockReturnValue({ host: 'pi', status: 'planned', changed: false, source: localRoot, version: '0.5.1', piVersion: '1.0.1', actions: [], receiptPath: null, recovered: false, verification: { package: false, source: false, manifest: false }, warnings: [] });
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(await runCli(['setup', 'pi', '--plan', '--json', '--data-dir', dataDir, `--local-package-root=${localRoot}`])).toBe(0);
      expect(setupPiMock).toHaveBeenCalledWith({ packageRoot: localRoot, dataDir, planOnly: true });
      expect(await runCli(['setup', 'pi', '--force-version'])).toBe(2);
      expect(await runCli(['setup', 'pi', '--plan', '--plan'])).toBe(2);
      expect(await runCli(['setup', 'pi', '--unknown'])).toBe(2);
      expect(await runCli(['setup', 'pi', '--data-dir'])).toBe(2);
      expect(setupPiMock).toHaveBeenCalledTimes(1);
    } finally { stdoutSpy.mockRestore(); stderrSpy.mockRestore(); rmSync(root, { recursive: true, force: true }); }
  });

  it('exposes only native setup commands and rejects the removed copied setup command', () => {
    const removedCommand = `setup-v${2}`;
    const cli = join(process.cwd(), 'dist', 'index.js');
    const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8', windowsHide: true });
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain('setup <opencode|codex|claude|pi>');
    expect(help.stdout).not.toContain(removedCommand);
    expect(help.stdout).not.toContain('--target <plugin-dir>');

    const root = mkdtempSync(join(tmpdir(), 'thoth-removed-setup-'));
    try {
      const removed = spawnSync(process.execPath, [cli, removedCommand, '--harness', 'opencode', '--target', root], { encoding: 'utf8', windowsHide: true });
      expect(removed.status).toBe(2);
      expect(removed.stderr).toContain(`Unknown command: ${removedCommand}`);
      expect(existsSync(join(root, 'thoth-mem'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('treats global, MCP, and every setup help form as a zero-write operation', () => {
    const cli = join(process.cwd(), 'dist', 'index.js');
    const root = mkdtempSync(join(tmpdir(), 'thoth-setup-help-'));
    try {
      const cases = [
        ['--help'], ['-h'], ['mcp', '--help'], ['mcp', '-h'],
        ...(['opencode', 'codex', 'claude', 'pi'] as const).flatMap((host) => [['setup', host, '--help'], ['setup', host, '-h']]),
      ];
      for (const [index, args] of cases.entries()) {
        const isolatedHome = join(root, `case-${index}`);
        const configDirectory = join(isolatedHome, 'opencode');
        const result = spawnSync(process.execPath, [cli, ...args], {
          encoding: 'utf8',
          env: {
            ...process.env,
            HOME: isolatedHome,
            USERPROFILE: isolatedHome,
            OPENCODE_CONFIG_DIR: configDirectory,
            XDG_CONFIG_HOME: join(isolatedHome, 'config'),
            THOTH_MEM_DATA_DIR: join(isolatedHome, 'data'),
          },
          input: '',
          windowsHide: true,
        });

        expect(result.status, `${args.join(' ')}\n${result.stderr}`).toBe(0);
        expect(result.stdout, args.join(' ')).toContain('setup <opencode|codex|claude|pi>');
        expect(result.stdout, args.join(' ')).not.toContain('complete; changed=');
        expect(existsSync(isolatedHome) ? readdirSync(isolatedHome, { recursive: true }) : [], args.join(' ')).toEqual([]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('retains only the canonical OpenCode Skill source and native Codex/Claude bundle contracts', () => {
    expect(CANONICAL_PLUGIN_INVENTORY.opencode).toEqual([
      'skills/thoth-mem/SKILL.md',
      'skills/thoth-mem/references/observation-review.md',
      'skills/thoth-mem/references/opencode.md',
    ]);
    for (const removed of ['hooks.json', 'manifest.json', 'mcp.json', 'plugin.mjs', 'runner.mjs']) {
      expect(existsSync(join(process.cwd(), 'integrations', 'opencode', removed))).toBe(false);
    }
    for (const harness of ['codex', 'claude-code'] as const) {
      for (const asset of CANONICAL_PLUGIN_INVENTORY[harness]) {
        expect(existsSync(join(process.cwd(), 'integrations', harness, asset))).toBe(true);
      }
    }
    expect(readFileSync(join(process.cwd(), 'package.json'), 'utf8')).toContain('"main": "dist/opencode.js"');
  });
});

const hostCalls = () => setupPiMock.mock.calls.length + setupOpenCodeMock.mock.calls.length + setupNativeManagerMock.mock.calls.length;

describe('setup scope CLI contract', () => {
  const temporary: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const mock of [setupPiMock, setupOpenCodeMock, setupNativeManagerMock]) mock.mockReset();
    for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function isolated() {
    for (const mock of [setupPiMock, setupOpenCodeMock, setupNativeManagerMock]) mock.mockReset();
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'thoth-scope-cli-')));
    temporary.push(base);
    const home = join(base, 'home');
    const project = join(base, 'project');
    mkdirSync(home); mkdirSync(project);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('XDG_CONFIG_HOME', join(base, 'xdg'));
    vi.stubEnv('OPENCODE_CONFIG_DIR', join(base, 'oc'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(base, 'claude'));
    vi.stubEnv('PI_CODING_AGENT_DIR', join(base, 'pi-agent'));
    vi.stubEnv('CODEX_HOME', join(base, 'codex'));
    return { base, home, project };
  }

  async function run(args: string[]) {
    let stdout = ''; let stderr = '';
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { stdout += String(chunk); return true; });
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { stderr += String(chunk); return true; });
    try { return { code: await runCli(args), stdout, stderr }; }
    finally { out.mockRestore(); err.mockRestore(); }
  }

  it('keeps user scope byte-identical with and without --scope=user and passes no scope option', async () => {
    isolated();
    const result = { host: 'pi', status: 'planned', changed: false, actions: ['a'], receiptPath: null, warnings: [] };
    setupPiMock.mockReturnValue(result);
    const expected = `${JSON.stringify(result, null, 2)}\n`;
    const bare = await run(['setup', 'pi', '--plan', '--json']);
    const explicit = await run(['setup', 'pi', '--plan', '--json', '--scope=user']);
    const spaced = await run(['setup', 'pi', '--plan', '--json', '--scope', 'user']);
    for (const output of [bare, explicit, spaced]) expect(output).toMatchObject({ code: 0, stdout: expected });
    expect(setupPiMock.mock.calls).toEqual([[{ planOnly: true }], [{ planOnly: true }], [{ planOnly: true }]]);
    const text = await run(['setup', 'pi', '--plan', '--scope=user']);
    expect(text.stdout).toContain('pi: planned; changed=false\n- a\n');
    expect(text.stdout).not.toContain('project');
  });

  it('rejects every invalid scope combination with exit 2, no output on stdout and zero host calls', async () => {
    const { base, home, project } = isolated();
    const file = join(base, 'file.txt'); writeFileSync(file, 'x');
    const protectedDir = join(base, 'oc'); mkdirSync(protectedDir);
    const claudeInside = join(project, '.claude'); mkdirSync(claudeInside);
    const cases: Array<[string[], RegExp]> = [
      [['setup', 'codex', '--scope=project', `--project-root=${project}`], /not supported for codex; codex supports only user scope/u],
      [['setup', 'pi', '--scope=project'], /requires --project-root/u],
      [['setup', 'pi', '--scope=project', '--project-root', 'relative/dir'], /absolute/u],
      [['setup', 'pi', '--scope=project', `--project-root=${join(project, 'missing')}`], /existing directory/u],
      [['setup', 'pi', '--scope=project', `--project-root=${file}`], /existing directory/u],
      [['setup', 'opencode', '--scope=project', `--project-root=${home}`], /home directory/u],
      [['setup', 'opencode', '--scope=project', `--project-root=${protectedDir}`], /protected global/u],
      [['setup', 'opencode', '--scope=project', `--project-root=${base}`], /protected global/u],
      [['setup', 'pi', '--project-root', project], /requires --scope=project/u],
      [['setup', 'pi', '--scope=user', `--project-root=${project}`], /requires --scope=project/u],
      [['setup', 'pi', '--scope=workspace'], /user or project/u],
      [['setup', 'pi', '--scope=project', `--project-root=${project}`, `--data-dir=${join(base, 'data')}`], /--data-dir/u],
      [['setup', 'claude', '--scope=project', `--project-root=${project}`, `--local-package-root=${project}`], /--local-package-root/u],
      [['setup', 'pi', '--project'], /duplicate or unknown option/u],
      [['setup', 'pi', '--scope=project', '--scope=user'], /duplicate or unknown option/u],
      [['setup', 'pi', '--scope'], /requires a value/u],
    ];
    for (const [args, message] of cases) {
      const outcome = await run(args);
      expect(outcome.code, args.join(' ')).toBe(2);
      expect(outcome.stderr, args.join(' ')).toMatch(message);
      expect(outcome.stdout, args.join(' ')).toBe('');
    }
    const claudeConfig = join(project, '.claude');
    vi.stubEnv('CLAUDE_CONFIG_DIR', claudeConfig);
    const overlap = await run(['setup', 'claude', '--scope=project', `--project-root=${project}`]);
    expect(overlap.code).toBe(2);
    expect(overlap.stderr).toMatch(/protected global/u);
    expect(hostCalls()).toBe(0);
    expect(readdirSync(project)).toEqual(['.claude']);
    expect(readdirSync(home)).toEqual([]);
  });

  it('passes a realpath project scope to the host and prints the decorated result', async () => {
    const { project } = isolated();
    const root = realpathSync.native(project);
    setupPiMock.mockReturnValue({ host: 'pi', status: 'planned', changed: false, actions: [], receiptPath: null, warnings: [] });
    const json = await run(['setup', 'pi', '--plan', '--json', '--scope=project', `--project-root=${project}`]);
    expect(json.code).toBe(0);
    expect(setupPiMock).toHaveBeenCalledWith({ scope: { kind: 'project', root }, planOnly: true });
    expect(JSON.parse(json.stdout)).toMatchObject({ host: 'pi', scope: 'project', projectRoot: root, status: 'planned' });
    setupNativeManagerMock.mockReturnValue({ status: 'complete', changed: true, actions: [], receiptPath: null, strategy: 'plugin_manager', warnings: [] });
    const claude = await run(['setup', 'claude', '--json', '--scope', 'project', '--project-root', project]);
    expect(claude.code).toBe(0);
    expect(JSON.parse(claude.stdout)).toMatchObject({ host: 'claude', scope: 'project', projectRoot: root });
    expect(setupNativeManagerMock).toHaveBeenCalledWith(expect.objectContaining({ host: 'claude', scope: { kind: 'project', root } }));
  });

  it('exits 1 for user-scope-active with JSON on stdout and a warning in text mode', async () => {
    const { project } = isolated();
    const root = realpathSync.native(project);
    const active = {
      status: 'user-scope-active', changed: false, actions: [], receiptPath: null, recovered: false,
      warnings: ['opencode already has a user-scope thoth-mem activation'], host: 'opencode', scope: 'project', projectRoot: root,
    };
    setupOpenCodeMock.mockReturnValue(active);
    const json = await run(['setup', 'opencode', '--plan', '--json', '--scope=project', `--project-root=${project}`]);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toEqual(active);
    const text = await run(['setup', 'opencode', '--scope=project', `--project-root=${project}`]);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain('opencode: user-scope-active; changed=false');
    expect(text.stdout).toContain('Warning: opencode already has a user-scope thoth-mem activation');
  });
});
