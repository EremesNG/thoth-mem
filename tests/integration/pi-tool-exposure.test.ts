import { afterEach, describe, expect, it, vi } from 'vitest';

import { createPiExtension } from '../../src/integration/pi/index.js';
import { MEMORY_TOOL_CATALOG } from '../../src/tools/index.js';

type PiApi = Parameters<ReturnType<typeof createPiExtension>>[0];
type Tool = Parameters<PiApi['registerTool']>[0];

function withoutDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDescriptions);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'description').map(([key, child]) => [key, withoutDescriptions(child)]));
}

function host(initialActive: string[] = [], capabilities: 'bound' | 'unbound' | 'missing' | 'read-only' = 'bound') {
  let active = [...initialActive];
  const setActiveTools = vi.fn((names: string[]) => { active = names; });
  const registerTool = vi.fn((tool: Tool) => {
    tools.set(tool.name, tool);
    // Pi re-registration preserves existing active declarations.
    if ((tool.exposure ?? 'direct') === 'direct' && tool.defaultActive !== false && !active.includes(tool.name)) active.push(tool.name);
  });
  const tools = new Map<string, Tool>();
  const handlers = new Map<string, Parameters<PiApi['on']>[1]>();
  createPiExtension({ client: { callTool: async () => ({}), close: async () => undefined } })({
    registerTool,
    on: (name, handler) => handlers.set(name, handler),
    ...(capabilities === 'missing' ? {} : {
      getActiveTools: () => { if (capabilities === 'unbound') throw new Error('runtime not bound'); return [...active]; },
      ...(capabilities === 'read-only' ? {} : { setActiveTools }),
    }),
  });
  const notify = vi.fn();
  const context = { cwd: process.cwd(), sessionManager: { getSessionId: () => 'root', getLeafId: () => 'leaf', getBranch: () => [] }, ui: { notify } };
  return { tools, handlers, registerTool, setActiveTools, notify,
    active: () => [...active], changeActive: (names: string[]) => { active = names; },
    fire: (name: string, event: Record<string, unknown> = {}) => handlers.get(name)!(event, context),
  };
}

afterEach(() => vi.unstubAllEnvs());

describe('Pi tool exposure', () => {
  it.each([
    { active: ['codemode', 'read'], frequent: 'codemode', rare: 'deferred', declared: ['codemode', 'read'] },
    { active: ['tool_search', 'read'], frequent: 'direct', rare: 'deferred', declared: ['tool_search', 'read', 'thoth_mem__mem_save', 'thoth_mem__mem_recall'] },
    { active: ['read'], frequent: 'direct', rare: 'direct', declared: ['read', 'thoth_mem__mem_save', 'thoth_mem__mem_recall', 'thoth_mem__mem_context', 'thoth_mem__mem_get', 'thoth_mem__mem_project'] },
  ])('reconciles actual declarations for $active', async ({ active, frequent, rare, declared }) => {
    const h = host(active);
    expect([...h.tools.values()].every((tool) => tool.exposure === 'direct')).toBe(true);
    await h.fire('session_start');
    for (const name of ['thoth_mem__mem_save', 'thoth_mem__mem_recall']) expect(h.tools.get(name)?.exposure).toBe(frequent);
    for (const name of ['thoth_mem__mem_context', 'thoth_mem__mem_get', 'thoth_mem__mem_project']) expect(h.tools.get(name)?.exposure).toBe(rare);
    expect(h.active()).toEqual(declared);
    h.registerTool.mockClear(); h.setActiveTools.mockClear();
    await h.fire('before_agent_start');
    expect(h.registerTool).not.toHaveBeenCalled();
    expect(h.setActiveTools).not.toHaveBeenCalled();
  });

  it('switches exposure both ways and preserves unrelated active tools', async () => {
    const h = host(['read', 'codemode']);
    await h.fire('session_start');
    expect(h.active()).toEqual(['read', 'codemode']);
    h.changeActive(['read', 'bash']);
    await h.fire('before_agent_start');
    expect(h.active()).toEqual(['read', 'bash', 'thoth_mem__mem_save', 'thoth_mem__mem_recall', 'thoth_mem__mem_context', 'thoth_mem__mem_get', 'thoth_mem__mem_project']);
    h.registerTool.mockClear();
    h.changeActive([...h.active(), 'tool_search']);
    await h.fire('before_agent_start');
    expect(h.registerTool).toHaveBeenCalledTimes(3);
    expect(h.active()).toEqual(['read', 'bash', 'thoth_mem__mem_save', 'thoth_mem__mem_recall', 'tool_search']);
    h.changeActive([...h.active(), 'codemode']);
    await h.fire('before_agent_start');
    expect(h.active()).toEqual(['read', 'bash', 'tool_search', 'codemode']);
    // Explicit activation of a non-direct tool is reconciled even without re-registration.
    h.changeActive([...h.active(), 'thoth_mem__mem_get']);
    await h.fire('before_agent_start');
    expect(h.active()).toEqual(['read', 'bash', 'tool_search', 'codemode']);
  });

  it.each(['unbound', 'missing', 'read-only'] as const)('falls back to direct with %s capability APIs', async (capability) => {
    const h = host(['codemode'], capability);
    await h.fire('session_start'); await h.fire('before_agent_start');
    expect([...h.tools.values()].every((tool) => tool.exposure === 'direct')).toBe(true);
    expect(h.active()).toEqual(['codemode', 'thoth_mem__mem_save', 'thoth_mem__mem_recall', 'thoth_mem__mem_context', 'thoth_mem__mem_get', 'thoth_mem__mem_project']);
    expect(h.setActiveTools).not.toHaveBeenCalled();
  });
  it('honors direct override and warns once per session for invalid configuration', async () => {
    vi.stubEnv('THOTH_MEM_PI_EXPOSURE', 'direct');
    const h = host(['codemode', 'read']);
    await h.fire('session_start');
    expect([...h.tools.values()].every((tool) => tool.exposure === 'direct')).toBe(true);
    vi.stubEnv('THOTH_MEM_PI_EXPOSURE', 'invalid-value-'.repeat(500));
    await h.fire('session_start');
    expect(h.active()).toEqual(['codemode', 'read']);
    await h.fire('before_agent_start'); await h.fire('before_agent_start');
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]![0].length).toBeLessThan(160);
    await h.fire('session_start'); await h.fire('before_agent_start');
    expect(h.notify).toHaveBeenCalledTimes(2);
  });

  it.each([{ active: ['codemode'] }, { active: ['tool_search'] }, { active: [] }])('adds one static guideline each turn with $active without replacing system prompt', async ({ active }) => {
    const h = host(active);
    const sections = Object.freeze({ unrelated: 'preserved' });
    const options = { sections, promptGuidelines: ['Other extension rule.'] };
    const event = { systemPrompt: 'Original prompt', systemPromptOptions: options };
    // Includes before session initialization, when no recovery exists.
    await h.fire('before_agent_start', event);
    const guideline = options.promptGuidelines[1]!;
    expect(guideline).toContain('Before exploring non-trivial');
    for (const marker of ['task key terms', 'unprompted', 'verified decisions', 'root causes', 'conventions', 'codemode', 'tools.thoth_mem.mem_recall', 'thoth_mem__mem_save', 'api("thoth_mem")'])
      expect(guideline).toContain(marker);
    expect(guideline).not.toContain('searchTools');
    await h.fire('session_start');
    const recovery = await h.fire('before_agent_start', event);
    expect(recovery).toMatchObject({ message: { customType: 'thoth-mem-recovery', display: false } });
    expect(recovery).not.toHaveProperty('systemPrompt');
    await h.fire('before_agent_start', event);
    expect(options.promptGuidelines).toEqual(['Other extension rule.', guideline]);
    const freshOptions = { promptGuidelines: [] as string[] };
    await h.fire('before_agent_start', { systemPromptOptions: freshOptions });
    expect(freshOptions.promptGuidelines).toEqual([guideline]);
    expect(event.systemPrompt).toBe('Original prompt');
    expect(options.sections).toEqual({ unrelated: 'preserved' });
    expect(guideline).not.toContain('root_session_id=');
  });

  it('trims only descriptions while preserving every shared schema structure and save rule', () => {
    const before = JSON.stringify(MEMORY_TOOL_CATALOG);
    const { tools } = host();
    expect([...tools.keys()]).toEqual(['thoth_mem__mem_save', 'thoth_mem__mem_recall', 'thoth_mem__mem_context', 'thoth_mem__mem_get', 'thoth_mem__mem_project']);
    for (const shared of MEMORY_TOOL_CATALOG.filter(({ name }) => name !== 'mem_session')) {
      const tool = tools.get(`thoth_mem__${shared.name}`)!;
      // Pi codemode resolves tools.thoth_mem.<tool> only through the <namespace>__<tool> name.
      expect(tool.name).toBe(`${tool.namespace!.name}__${shared.name}`);
      expect(tool.label).toBe(shared.name);
      expect(withoutDescriptions(tool.parameters)).toEqual(withoutDescriptions(shared.inputSchema));
      expect(tool.parameters).not.toBe(shared.inputSchema);
      expect(tool.description.length).toBeLessThan(shared.description.length);
      expect(tool).toMatchObject({ namespace: { name: 'thoth_mem' } });
      expect(tool.promptGuidelines).toBeUndefined();
      expect(tool.promptSnippet).toBeUndefined();
    }
    const save = JSON.stringify(tools.get('thoth_mem__mem_save'));
    for (const marker of ['verified project_key', 'verbatim', 'never derived', 'root_session_key and harness together or neither', 'stable topic_key', 'exactly one', 'evidence', 'observation_review', 'observation_promotion']) expect(save).toContain(marker);
    expect(JSON.stringify(MEMORY_TOOL_CATALOG)).toBe(before);
  });
});
