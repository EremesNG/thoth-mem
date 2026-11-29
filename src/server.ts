import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { loadRuntimeConfig } from './config/runtime.js';
import { MemoryService, validateProjectSelector } from './memory-core/service.js';
import { MCP_CONNECTION_SESSION_PREFIX, MEMORY_INSTRUCTION_SENTENCES, registerTools } from './tools/index.js';
import { VERSION } from './version.js';

export interface ServerOptions { dataDir?: string; databasePath?: string }

export const SERVER_INSTRUCTIONS = MEMORY_INSTRUCTION_SENTENCES.join(' ');

export function createServer(options: ServerOptions = {}): { server: McpServer; service: MemoryService; databasePath: string; finalizeConnectionSessions: () => void } {
  const workspaceProjectKey = process.env.THOTH_MEM_WORKSPACE_PROJECT_KEY;
  if (workspaceProjectKey !== undefined) {
    try {
      if (workspaceProjectKey !== workspaceProjectKey.trim()) throw new Error();
      validateProjectSelector(workspaceProjectKey);
    } catch {
      throw new Error('Invalid THOTH_MEM_WORKSPACE_PROJECT_KEY: expected a trimmed, bounded project key.');
    }
  }
  const dataDir = loadRuntimeConfig({ ...(options.dataDir ? { explicitDataDir: options.dataDir } : {}) }).dataDir;
  mkdirSync(dataDir, { recursive: true });
  const databasePath = options.databasePath ?? join(dataDir, 'memory.sqlite');
  const service = new MemoryService({ databasePath });
  const server = new McpServer({ name: 'thoth-mem', version: VERSION }, { instructions: SERVER_INSTRUCTIONS });
  // Only the launch marker can admit fingerprints. Client info is attribution-only.
  const launchHost = process.env.THOTH_MEM_NATIVE_HOST?.trim();
  const nativeHarness = (['opencode', 'codex', 'claude', 'pi'] as const).find((host) => host === launchHost);
  let nativeClient: boolean | undefined;
  let rootSessionKey: string | undefined;
  let finalized = false;
  const finalizeConnectionSessions = (): void => {
    if (finalized) return;
    finalized = true;
    if (!rootSessionKey) return;
    const errors: unknown[] = [];
    for (const project of service.listProjects()) {
      try {
        const ownsSession = service.adoption(project.key).sessions.perSession.some((session) => session.harness === 'mcp' && session.rootSessionKey === rootSessionKey);
        if (!ownsSession) continue;
        service.lifecycle({ operation: 'finalize', project: { key: project.key, name: project.name }, rootSessionKey, harness: 'mcp', eventKey: 'mcp-connection:finalize' });
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Could not finalize all MCP connection sessions');
  };
  server.server.onclose = finalizeConnectionSessions;
  registerTools(server, service, {
    nativeHarness,
    workspaceProjectKey,
    connectionSession: () => {
      if (finalized) throw new Error('MCP connection is closed');
      nativeClient ??= nativeHarness !== undefined || server.server.getClientVersion()?.name === 'thoth-mem-pi';
      return nativeClient ? undefined : { rootSessionKey: rootSessionKey ??= `${MCP_CONNECTION_SESSION_PREFIX}${randomUUID()}`, harness: 'mcp' };
    },
  });
  return { server, service, databasePath, finalizeConnectionSessions };
}
