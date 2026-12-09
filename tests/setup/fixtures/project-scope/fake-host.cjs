'use strict';
// Fake `claude`, `pi` and `opencode` host executables for tests/setup/project-scope-cli.test.ts.
// Invoked as `node fake-host.cjs <host> <args...>` by a per-host launcher placed first on PATH.
// Every invocation is appended to $FAKE_HOST_STATE/invocations.jsonl (argv + cwd).
// Host-owned state: Claude registry under $CLAUDE_CONFIG_DIR/plugins, Pi cache under $HOME/.npm,
// and the project files the real hosts write (.claude/settings.json, .pi/settings.json, .pi/npm/**).
const fs = require('node:fs');
const path = require('node:path');

const [host, ...args] = process.argv.slice(2);
const stateDir = process.env.FAKE_HOST_STATE;
const cwd = process.cwd();
const out = (text) => process.stdout.write(`${text}\n`);
const fail = (text) => { process.stderr.write(`${text}\n`); process.exit(1); };
const readJson = (file, fallback) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback);
const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`); };
const same = (left, right) => path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();

if (stateDir) fs.appendFileSync(path.join(stateDir, 'invocations.jsonl'), `${JSON.stringify({ host, args, cwd })}\n`);

// Kills the CLI process (pid published by the test) to simulate an interrupted setup run.
function crashCli() {
  const pidFile = path.join(stateDir, 'cli.pid');
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(pidFile) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  process.exit(1);
}

function flag(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; }

function opencode() {
  if (args[0] === '--version') return out('2.4.4');
  fail('fake opencode only implements --version');
}

function claude() {
  const MARKETPLACE_URL = 'https://github.com/EremesNG/thoth-plugins.git';
  const registryFile = path.join(process.env.CLAUDE_CONFIG_DIR, 'plugins', 'fake-registry.json');
  const settingsFile = path.join(cwd, '.claude', 'settings.json');
  const registry = readJson(registryFile, { marketplaces: [], plugins: [] });
  const save = () => writeJson(registryFile, registry);
  const settings = () => readJson(settingsFile, {});
  const scope = flag('--scope') ?? 'user';
  const visible = (item) => item.scope === 'user' || (item.projectPath && same(item.projectPath, cwd));
  if (args[0] === '--version') return out('2.1.339 (Claude Code)');
  if (args.includes('--help')) {
    return out('Commands:\n  plugin marketplace add <source> [--scope <scope>]\n  plugin marketplace remove <name> [--scope <scope>]\n  plugin install <plugin> [--scope <scope>]\n  plugin uninstall <plugin> [--scope <scope>] [--yes]\n  plugin enable <plugin> [--scope <scope>]\n  plugin list [--json]');
  }
  if (args[0] !== 'plugin') fail(`unsupported: ${args.join(' ')}`);
  if (args[1] === 'marketplace' && args[2] === 'list') return out(JSON.stringify(registry.marketplaces.filter(visible).map(({ name, source, url }) => ({ name, source, url }))));
  if (args[1] === 'list') return out(JSON.stringify(registry.plugins.filter(visible)));
  if (args[1] === 'marketplace' && args[2] === 'add') {
    if (scope !== 'project') fail('fake claude only models project marketplace adds');
    registry.marketplaces.push({ name: 'thoth-plugins', source: 'git', url: args[3], scope, projectPath: cwd });
    save();
    const next = settings();
    next.extraKnownMarketplaces = { ...next.extraKnownMarketplaces, 'thoth-plugins': { source: { source: 'git', url: args[3] } } };
    return writeJson(settingsFile, next);
  }
  if (args[1] === 'marketplace' && args[2] === 'remove') {
    registry.marketplaces = registry.marketplaces.filter((item) => !(item.name === args[3] && item.scope === scope && item.projectPath && same(item.projectPath, cwd)));
    save();
    const next = settings();
    if (next.extraKnownMarketplaces) delete next.extraKnownMarketplaces[args[3]];
    return writeJson(settingsFile, next);
  }
  if (args[1] === 'install') {
    if (!registry.marketplaces.some((item) => item.name === 'thoth-plugins' && visible(item))) fail('marketplace not found');
    if (process.env.FAKE_CRASH === 'claude-install') crashCli();
    registry.plugins.push({ id: args[2], version: process.env.FAKE_PLUGIN_VERSION, scope, enabled: true, installPath: path.join(path.dirname(registryFile), 'cache', args[2]), ...(scope === 'project' ? { projectPath: cwd } : {}) });
    save();
    if (scope !== 'project') return;
    const next = settings();
    next.enabledPlugins = { ...next.enabledPlugins, [args[2]]: true };
    return writeJson(settingsFile, next);
  }
  if (args[1] === 'enable') {
    const record = registry.plugins.find((item) => item.id === args[2] && item.scope === scope && visible(item));
    if (!record) fail('plugin not installed');
    record.enabled = true;
    save();
    const next = settings();
    next.enabledPlugins = { ...next.enabledPlugins, [args[2]]: true };
    return writeJson(settingsFile, next);
  }
  if (args[1] === 'uninstall') {
    registry.plugins = registry.plugins.filter((item) => !(item.id === args[2] && item.scope === scope && (scope === 'user' || (item.projectPath && same(item.projectPath, cwd)))));
    save();
    const next = settings();
    if (next.enabledPlugins) delete next.enabledPlugins[args[2]];
    return writeJson(settingsFile, next);
  }
  fail(`unsupported: ${args.join(' ')}`);
}

function pi() {
  const userSettingsFile = path.join(process.env.PI_CODING_AGENT_DIR, 'settings.json');
  const projectSettingsFile = path.join(cwd, '.pi', 'settings.json');
  const packageName = (source) => source.replace(/^npm:/u, '').replace(/(?<=.)@.*$/u, '');
  const installedPathOf = (source, base) => (path.isAbsolute(source) ? source : path.join(base, 'npm', 'node_modules', packageName(source)));
  const recordsOf = (file, base) => (readJson(file, {}).packages ?? []).map((source) => ({ source, installedPath: installedPathOf(source, base) }));
  const save = (file, records) => { const next = readJson(file, {}); next.packages = records.map((record) => record.source); writeJson(file, next); };
  if (args[0] === '--version') return out('1.8.0');
  if (args[1] === '--help') return out(`${args[0]} [--no-approve] [--local] [--approve]`);
  if (args[0] === 'list') {
    const section = (title, records) => (records.length ? [title, ...records.flatMap((record) => [`  ${record.source}`, `    ${record.installedPath}`])] : []);
    const lines = [...section('User packages:', recordsOf(userSettingsFile, path.dirname(userSettingsFile))), ...(args.includes('--approve') ? section('Project packages:', recordsOf(projectSettingsFile, path.join(cwd, '.pi'))) : [])];
    return out(lines.length ? lines.join('\n') : 'No packages installed.');
  }
  const project = args.includes('--local');
  if (project && !args.includes('--approve')) fail('--local requires --approve');
  const file = project ? projectSettingsFile : userSettingsFile;
  const base = project ? path.join(cwd, '.pi') : path.dirname(userSettingsFile);
  const records = recordsOf(file, base);
  const source = args[1];
  if (args[0] === 'install') {
    const record = { source, installedPath: installedPathOf(source, base) };
    if (source.startsWith('npm:')) {
      fs.rmSync(record.installedPath, { recursive: true, force: true });
      fs.cpSync(process.env.FAKE_PI_PAYLOAD, record.installedPath, { recursive: true });
      fs.mkdirSync(path.join(process.env.HOME, '.npm', '_cacache'), { recursive: true });
      fs.writeFileSync(path.join(process.env.HOME, '.npm', '_cacache', 'fake-pi-install'), source);
    } else if (!fs.existsSync(source)) fail(`Package path not found: ${source}`);
    records.push(record);
    save(file, records);
    if (process.env.FAKE_CRASH === 'pi-after-install') crashCli();
    return;
  }
  if (args[0] === 'remove') {
    const index = records.findIndex((record) => record.source === source || same(record.installedPath, source));
    if (index < 0) fail(`No matching package found for ${source}`);
    const [removed] = records.splice(index, 1);
    if (removed.source.startsWith('npm:')) fs.rmSync(removed.installedPath, { recursive: true, force: true });
    return save(file, records);
  }
  fail(`unsupported: ${args.join(' ')}`);
}

const handler = { opencode, claude, pi }[host];
if (!handler) fail(`unknown fake host: ${host}`);
handler();
