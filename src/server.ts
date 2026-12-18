import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { CLIENT_INFO_META_KEY, McpServer, type ServerContext } from '@modelcontextprotocol/server';

import { loadRuntimeConfig } from './config/runtime.js';
import { MemoryService, validateProjectSelector } from './memory-core/service.js';
import { MCP_CONNECTION_SESSION_PREFIX, MEMORY_INSTRUCTION_SENTENCES, registerTools } from './tools/index.js';
import { VERSION } from './version.js';

export interface ServerOptions { dataDir?: string; databasePath?: string }

export const SERVER_INSTRUCTIONS = MEMORY_INSTRUCTION_SENTENCES.join(' ');

type NativeHarness = 'opencode' | 'codex' | 'claude' | 'pi';

/** Process-wide state shared by every connection server built from it. */
export interface ServerRuntime {
  service: MemoryService;
  databasePath: string;
  workspaceProjectKey?: string;
  nativeHarness?: NativeHarness;
}

export interface ConnectionServer {
  server: McpServer;
  /** Idempotent. Later calls rethrow the first call's failure so a shutdown can still report it. */
  finalizeConnectionSessions: () => void;
}

export function createServerRuntime(options: ServerOptions = {}): ServerRuntime {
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
  // Only the launch marker can admit fingerprints. Client info is attribution-only.
  const launchHost = process.env.THOTH_MEM_NATIVE_HOST?.trim();
  const nativeHarness = (['opencode', 'codex', 'claude', 'pi'] as const).find((host) => host === launchHost);
  return { service, databasePath, ...(workspaceProjectKey !== undefined ? { workspaceProjectKey } : {}), ...(nativeHarness ? { nativeHarness } : {}) };
}

// 2026-07-28 requests carry client info per request under the namespaced envelope key.
// The SDK lifts that key on 2025-era requests too, so only modern connections may read it.
function envelopeClientName(ctx: ServerContext): string | undefined {
  const envelope: Record<string, unknown> | undefined = ctx.mcpReq.envelope;
  const info = envelope?.[CLIENT_INFO_META_KEY];
  if (!info || typeof info !== 'object') return undefined;
  const name: unknown = (info as Record<string, unknown>).name;
  return typeof name === 'string' ? name : undefined;
}

/**
 * Builds the server for one connection. Its connection-session state never outlives that connection.
 * `era` is the protocol era `serveStdio` selected; in-process transports are 2025-era.
 */
export function createConnectionServer(runtime: ServerRuntime, era: 'legacy' | 'modern' = 'legacy'): ConnectionServer {
  const { service, nativeHarness, workspaceProjectKey } = runtime;
  const server = new McpServer({ name: 'thoth-mem', version: VERSION }, { instructions: SERVER_INSTRUCTIONS });
  let nativeClient: boolean | undefined;
  let rootSessionKey: string | undefined;
  let finalized = false;
  let failure: { error: unknown } | undefined;
  const finalize = (): void => {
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
  const finalizeConnectionSessions = (): void => {
    if (!finalized) {
      finalized = true;
      try { finalize(); } catch (error) { failure = { error }; }
    }
    if (failure) throw failure.error;
  };
  // Never throw into the SDK close path; the owner reports the failure through finalizeConnectionSessions.
  server.server.onclose = () => { try { finalizeConnectionSessions(); } catch { /* kept in failure */ } };
  registerTools(server, service, {
    nativeHarness,
    workspaceProjectKey,
    describeRequest: (ctx) => {
      // 2025-era attribution is initialize-scoped; per-request metadata must not override it.
      const clientName = era === 'modern' ? envelopeClientName(ctx) : server.server.getClientVersion()?.name;
      return clientName === undefined ? undefined : { clientName };
    },
    connectionSession: (_projectKey, request) => {
      if (finalized) throw new Error('MCP connection is closed');
      nativeClient ??= nativeHarness !== undefined || request?.clientName === 'thoth-mem-pi';
      return nativeClient ? undefined : { rootSessionKey: rootSessionKey ??= `${MCP_CONNECTION_SESSION_PREFIX}${randomUUID()}`, harness: 'mcp' };
    },
  });
  return { server, finalizeConnectionSessions };
}

/** One runtime plus one connection server, for in-process transports and library use. */
export function createServer(options: ServerOptions = {}): { server: McpServer; service: MemoryService; databasePath: string; finalizeConnectionSessions: () => void } {
  const runtime = createServerRuntime(options);
  return { ...createConnectionServer(runtime), service: runtime.service, databasePath: runtime.databasePath };
}
