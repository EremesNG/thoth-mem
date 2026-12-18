import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Plugin } from '@opencode/plugin';
import type { Info } from '@opencode/plugin/promise/tool';
import { expect, it } from 'vitest';

import { createThothMemPlugin } from '../../src/integration/opencode/plugin.js';
import { createPiExtension } from '../../src/integration/pi/index.js';
import type { PiMcpClient } from '../../src/integration/pi/mcp-client.js';

type PiApi = Parameters<ReturnType<typeof createPiExtension>>[0];
type ToolDefinition = Parameters<PiApi['registerTool']>[0];

it('keeps the five registered Pi definitions within their model-facing budget', () => {
  const tools: ToolDefinition[] = [];
  const client: PiMcpClient = {
    callTool: async () => ({ content: [] }),
    close: async () => undefined,
  };
  createPiExtension({ client })({ registerTool: (tool) => tools.push(tool), on: () => undefined });
  expect(tools.map((tool) => tool.name)).toEqual(['thoth_mem__mem_save', 'thoth_mem__mem_recall', 'thoth_mem__mem_context', 'thoth_mem__mem_get', 'thoth_mem__mem_project']);

  const size = tools.reduce((total, { name, description, parameters, promptSnippet, promptGuidelines }) => total + JSON.stringify({
    name, description, parameters, promptSnippet, promptGuidelines,
  }).length, 0);

  // Recall scope added 219 chars; project intent adds 63: 6,653 → 6,716 (ceiling 7,038).
  // Pi codemode namespace prefix (thoth_mem__) adds 11 chars per name: 55.
  // Namespace metadata and the always-on guideline are measured separately.
  // The usual mem_save call adds 241 (description + evidence/memory property prose): 7,012.
  const recallScopeGrowth = 219;
  const projectIntentGrowth = 63;
  const namespacePrefixGrowth = 55;
  const usualSaveCallGrowth = 241;
  expect(size).toBe(6_434 + recallScopeGrowth + projectIntentGrowth + namespacePrefixGrowth + usualSaveCallGrowth);
  expect(size).toBeLessThanOrEqual(6_756 + recallScopeGrowth + projectIntentGrowth + namespacePrefixGrowth + usualSaveCallGrowth);
  expect(size).toBeLessThanOrEqual(Math.floor(9_478 * 0.8));
});

it('locks the six OpenCode native definitions aggregate model-facing budget', async () => {
  const tools: Info[] = [];
  const homeDir = mkdtempSync(join(tmpdir(), 'thoth-opencode-budget-'));
  const context = {
    tool: { transform: async (transform: Parameters<Plugin.Context['tool']['transform']>[0]) => {
      transform({ add: (tool: Info) => tools.push(tool) } as Parameters<typeof transform>[0]);
      return { dispose: async () => undefined };
    } },
  } as unknown as Plugin.Context;
  const client: PiMcpClient = { callTool: async () => ({ content: [] }), close: async () => undefined };
  try {
    const cleanup = await createThothMemPlugin({ client, runtimeConfig: { homeDir, env: {} } }).setup(context);
    try {
      expect(tools.map(({ name }) => name)).toEqual([
        'mem_save', 'mem_recall', 'mem_context', 'mem_get', 'mem_project', 'thoth_mem_root_identity',
      ]);
      const size = tools.reduce((total, { name, description, input }) => total + JSON.stringify({ name, description, input }).length, 0);
      // All six native definitions, including identity; project intent adds 194 chars: 9,077 → 9,271.
      // The usual mem_save call adds 299 (190 description + 109 evidence/memory field prose): 9,570.
      const usualSaveCallGrowth = 299;
      expect(size).toBe(9_271 + usualSaveCallGrowth);
    } finally {
      await cleanup();
    }
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});
