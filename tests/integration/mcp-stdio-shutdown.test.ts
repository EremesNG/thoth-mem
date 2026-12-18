import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { Client, ReadBuffer, serializeMessage, type JSONRPCMessage, type Transport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runStdioServer } from '../../src/index.js';
import type { SaveMemoryResult } from '../../src/memory-core/contracts.js';
import { createServerRuntime, type ServerRuntime } from '../../src/server.js';

/** Client side of the injected stdio pipes; messages whose id is in `ignored` never reach the client. */
class PipeTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly ignored = new Map<string | number, (message: JSONRPCMessage) => void>();
  private readonly buffer = new ReadBuffer();

  constructor(private readonly toServer: PassThrough, fromServer: PassThrough) {
    fromServer.on('data', (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) {
        const waiter = 'id' in message ? this.ignored.get(message.id) : undefined;
        if (waiter) waiter(message);
        else this.onmessage?.(message);
      }
    });
  }

  async start(): Promise<void> {}
  async send(message: JSONRPCMessage): Promise<void> { this.toServer.write(serializeMessage(message)); }
  async close(): Promise<void> { this.toServer.end(); }

  /** Sends a raw request outside the client and resolves with its response. */
  raw(message: JSONRPCMessage & { id: string }): Promise<JSONRPCMessage> {
    return new Promise((resolve) => {
      this.ignored.set(message.id, resolve);
      this.toServer.write(serializeMessage(message));
    });
  }
}

const project = { project_key: 'repo:shutdown', project_name: 'Shutdown', project_intent: 'create' };

describe('stdio server shutdown', () => {
  let directory: string;
  let runtime: ServerRuntime;
  beforeEach(() => {
    vi.stubEnv('THOTH_MEM_NATIVE_HOST', '');
    directory = mkdtempSync(join(tmpdir(), 'thoth-stdio-shutdown-'));
    runtime = createServerRuntime({ dataDir: directory });
  });
  afterEach(() => {
    try { runtime.service.close(); } catch { /* already closed by the server */ }
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  function start() {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let errorText = '';
    stderr.on('data', (chunk: Buffer) => { errorText += chunk.toString(); });
    const exitCodes: number[] = [];
    const before = new Set(process.listeners('SIGTERM'));
    const running = runStdioServer(runtime, { stdin, stdout, stderr, setExitCode: (code) => { exitCodes.push(code); } });
    const sigterm = process.listeners('SIGTERM').filter((listener) => !before.has(listener));
    const transport = new PipeTransport(stdin, stdout);
    return { running, transport, stdin, exitCodes, sigterm, stderr: () => errorText };
  }

  async function save(client: Client): Promise<SaveMemoryResult> {
    const result = await client.callTool({ name: 'mem_save', arguments: {
      ...project,
      evidence: { kind: 'explicit_save', content: 'Shutdown finalizes connection sessions.' },
      memory: { kind: 'decision', title: 'Shutdown', content: 'Finalize before closing the store.' },
    } });
    expect(result.isError).not.toBe(true);
    return (result.structuredContent as { data: SaveMemoryResult }).data;
  }

  function finalizedSummaries(): number {
    const check = createServerRuntime({ dataDir: directory });
    try { return check.service.projectSummaries({ projectKey: project.project_key, history: true }).items.length; }
    finally { check.service.close(); }
  }

  function expectClosed(): void {
    expect(() => runtime.service.listProjects()).toThrow();
  }

  it('finalizes once and closes the store on SIGTERM', async () => {
    const server = start();
    const client = new Client({ name: 'shutdown-test', version: '1' });
    await client.connect(server.transport);
    await save(client);
    expect(server.sigterm).toHaveLength(1);
    (server.sigterm[0] as () => void)();
    await server.running.shutdown();
    expect(process.listeners('SIGTERM')).not.toContain(server.sigterm[0]);
    expectClosed();
    expect(finalizedSummaries()).toBe(1);
    expect(server.exitCodes).toEqual([]);
    expect(server.stderr()).toBe('');
  });

  it('finalizes once and closes the store when the transport closes', async () => {
    const server = start();
    const client = new Client({ name: 'shutdown-test', version: '1' });
    await client.connect(server.transport);
    await save(client);
    server.stdin.end();
    await vi.waitFor(expectClosed);
    await server.running.shutdown();
    expect(finalizedSummaries()).toBe(1);
    expect(server.exitCodes).toEqual([]);
    expect(server.stderr()).toBe('');
  });

  it('reports a finalization failure on stderr with exit code 1 and still closes the store', async () => {
    const server = start();
    const client = new Client({ name: 'shutdown-test', version: '1' });
    await client.connect(server.transport);
    await save(client);
    vi.spyOn(runtime.service, 'lifecycle').mockImplementation(() => { throw new Error('forced finalize failure'); });
    server.stdin.end();
    await vi.waitFor(expectClosed);
    await server.running.shutdown();
    expect(server.stderr()).toBe('Could not finalize all MCP connection sessions\n');
    expect(server.exitCodes).toEqual([1]);
    vi.restoreAllMocks();
    expect(finalizedSummaries()).toBe(0);
  });

  it('ignores per-request client metadata on a 2025-era stdio connection and still finalizes its session', async () => {
    const server = start();
    const client = new Client({ name: 'shutdown-test', version: '1' });
    await client.connect(server.transport);
    const result = await client.callTool({ name: 'mem_save', _meta: { 'io.modelcontextprotocol/clientInfo': { name: 'thoth-mem-pi', version: '1' } }, arguments: {
      ...project,
      evidence: { kind: 'explicit_save', content: 'Legacy attribution is initialize-scoped.' },
      memory: { kind: 'decision', title: 'Legacy attribution', content: 'Ignore per-request client metadata on 2025-era connections.' },
    } });
    expect(result.isError).not.toBe(true);
    expect((result.structuredContent as { data: SaveMemoryResult }).data.sessionId).toEqual(expect.any(String));
    server.stdin.end();
    await vi.waitFor(expectClosed);
    await server.running.shutdown();
    expect(finalizedSummaries()).toBe(1);
    expect(server.stderr()).toBe('');
  });

  it('keeps the store open when a discarded version-probe instance closes', async () => {
    const server = start();
    const probe = await server.transport.raw({ jsonrpc: '2.0', id: 'probe-1', method: 'server/discover', params: { _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'probe', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    } } });
    expect(probe).toMatchObject({ id: 'probe-1', result: expect.any(Object) });
    // A legacy opening after the probe discards the probe instance and pins a 2025-era one.
    const client = new Client({ name: 'shutdown-test', version: '1' });
    await client.connect(server.transport);
    expect(client.getNegotiatedProtocolVersion()).toBe('2025-11-25');
    const saved = await save(client);
    expect(runtime.service.adoption(project.project_key).sessions.perSession).toEqual([
      { sessionId: saved.sessionId, rootSessionKey: expect.any(String), harness: 'mcp', saves: 1 },
    ]);
    server.stdin.end();
    await vi.waitFor(expectClosed);
    await server.running.shutdown();
    expect(finalizedSummaries()).toBe(1);
    expect(server.exitCodes).toEqual([]);
    expect(server.stderr()).toBe('');
  });
});
