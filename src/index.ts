#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { Readable, Writable } from 'node:stream';

import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';

import { createConnectionServer, createServerRuntime, type ConnectionServer, type ServerRuntime } from './server.js';

export { MemoryService } from './memory-core/service.js';
export * from './memory-core/contracts.js';
export { buildFtsQueryPlan } from './memory-core/sqlite/fts.js';
export { createConnectionServer, createServer, createServerRuntime } from './server.js';
export { ALL_TOOLS, createToolHandlers } from './tools/index.js';

export function shouldRunCli(args: string[]): boolean {
  const command = args[0];
  return args.includes('--help') || args.includes('-h') || (command !== undefined && !command.startsWith('-') && command !== 'mcp');
}

// Node resolves the main module to its real path, while package-manager shims may pass a linked path.
export function isMainModule(moduleUrl: string, entry: string | undefined): boolean {
  if (!entry) return false;
  try { return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(entry); } catch { return false; }
}

export interface StdioServerIo {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  setExitCode: (code: number) => void;
}

export interface RunningStdioServer {
  /** Idempotent; resolves once sessions are finalized and the store is closed. */
  shutdown: () => Promise<void>;
}

const processIo = (): StdioServerIo => ({
  stdin: process.stdin, stdout: process.stdout, stderr: process.stderr,
  setExitCode: (code) => { process.exitCode = code; },
});

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Serves 2025-era and 2026-07-28 clients on one stdio connection. Every factory instance
 * (including a discarded version probe) shares the runtime's store; only shutdown closes it,
 * after finalizing each instance's connection sessions.
 */
export function runStdioServer(runtime: ServerRuntime, io: StdioServerIo = processIo()): RunningStdioServer {
  const instances: ConnectionServer[] = [];
  const transport = new StdioServerTransport(io.stdin, io.stdout);
  const report = (error: unknown): void => { io.stderr.write(`${errorText(error)}\n`); };
  let closing: Promise<void> | undefined;
  const shutdown = (): Promise<void> => closing ??= (async () => {
    io.stdin.off('end', stop); io.stdin.off('close', stop);
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
    const errors: unknown[] = [];
    for (const instance of instances) {
      try { instance.finalizeConnectionSessions(); } catch (error) { errors.push(error); }
    }
    try { await handle.close(); } catch (error) { errors.push(error); }
    try { runtime.service.close(); } catch (error) { errors.push(error); }
    if (errors.length) {
      for (const error of errors) report(error);
      io.setExitCode(1);
    }
  })();
  const stop = (): void => { void shutdown(); };
  const handle = serveStdio(({ era }) => {
    const instance = createConnectionServer(runtime, era);
    instances.push(instance);
    return instance.server;
  }, { transport, onerror: report });
  // serveStdio installs its own close handler on the transport; chain ours after it.
  const sdkOnClose = transport.onclose;
  transport.onclose = () => { sdkOnClose?.(); stop(); };
  io.stdin.once('end', stop); io.stdin.once('close', stop);
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  return { shutdown };
}

export async function startMcpServer(argv: string[] = process.argv.slice(2)): Promise<void> {
  const dataIndex = argv.findIndex((arg) => arg === '--data-dir');
  const dataDir = dataIndex >= 0 ? argv[dataIndex + 1] : argv.find((arg) => arg.startsWith('--data-dir='))?.slice(11);
  runStdioServer(createServerRuntime({ ...(dataDir ? { dataDir } : {}) }));
}

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (shouldRunCli(args)) { const { runCli } = await import('./cli.js'); process.exitCode = await runCli(args); return; }
  await startMcpServer(args[0] === 'mcp' ? args.slice(1) : args);
}

if (isMainModule(import.meta.url, process.argv[1])) void main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
