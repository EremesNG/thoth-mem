import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Client, ReadBuffer, serializeMessage, type JSONRPCMessage, type Transport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';

import type { SaveMemoryResult } from '../../src/memory-core/contracts.js';
import { MemoryService } from '../../src/memory-core/service.js';
import { SERVER_INSTRUCTIONS } from '../../src/server.js';
import { MCP_CONNECTION_SESSION_PREFIX } from '../../src/tools/index.js';

type Era = 'legacy' | 'modern';
type RawResult = Record<string, unknown>;

/**
 * A stdio-shaped transport over a child we spawned ourselves: it records every wire result
 * by request label, lets the test observe the exit status, and (not being the SDK's base
 * StdioClientTransport) makes a pinned client probe in place instead of on a sibling process.
 */
class RecordingChildTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly results = new Map<string, RawResult>();
  readonly methods: string[] = [];
  private readonly labels = new Map<string | number, string>();
  private readonly buffer = new ReadBuffer();

  constructor(private readonly child: ChildProcessWithoutNullStreams) {}

  async start(): Promise<void> {
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) {
        if ('id' in message && 'result' in message) {
          const label = this.labels.get(message.id);
          if (label) this.results.set(label, message.result as RawResult);
        }
        this.onmessage?.(message);
      }
    });
    this.child.once('exit', () => this.onclose?.());
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if ('method' in message) {
      this.methods.push(message.method);
      if ('id' in message) {
        const name = (message.params as { name?: unknown } | undefined)?.name;
        this.labels.set(message.id, typeof name === 'string' && message.method === 'tools/call' ? `${message.method}:${name}:${this.methods.length}` : message.method);
      }
    }
    this.child.stdin.write(serializeMessage(message));
  }

  async close(): Promise<void> { this.child.stdin.end(); }

  result(prefix: string): RawResult {
    const entry = [...this.results].find(([label]) => label.startsWith(prefix));
    if (!entry) throw new Error(`no wire result for ${prefix}`);
    return entry[1];
  }
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const INSTANT = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/gu;

/** Replaces generated identifiers and timestamps so two independent saves can be compared. */
function normalize(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(UUID, '<uuid>').replace(INSTANT, '<instant>');
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, normalize(child)]));
  return value;
}

/** Application-owned part of a tools/call result; `_meta` and `resultType` belong to the SDK codec. */
function applicationResult(result: RawResult): RawResult {
  const { content, structuredContent, isError } = result;
  return { content, structuredContent, isError };
}

const SAVE = {
  project_key: 'repo:two-era', project_name: 'Two era', project_intent: 'create',
  evidence: { kind: 'explicit_save', content: 'Both protocol eras share one registry.' },
  memory: { kind: 'decision', title: 'Two-era stdio', content: 'Serve 2025 and 2026-07-28 clients from one factory.' },
};

async function runEra(era: Era, clientName = 'two-era-generic', stop: 'eof' | 'sigterm' = 'eof') {
  const directory = mkdtempSync(join(tmpdir(), `thoth-two-era-${era}-`));
  const env: NodeJS.ProcessEnv = { ...process.env, THOTH_MEM_NATIVE_HOST: '', XDG_CONFIG_HOME: join(directory, 'config') };
  delete env.THOTH_MEM_WORKSPACE_PROJECT_KEY;
  const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/index.ts'), 'mcp', '--data-dir', directory], {
    env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 20_000, killSignal: 'SIGKILL',
  });
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const transport = new RecordingChildTransport(child);
  const client = new Client({ name: clientName, version: '1' }, {
    versionNegotiation: { mode: era === 'modern' ? { pin: '2026-07-28' } : 'legacy' },
  });
  try {
    await client.connect(transport);
    const negotiated = client.getNegotiatedProtocolVersion();
    const instructions = client.getInstructions();
    await client.listTools();
    const save = await client.callTool({ name: 'mem_save', arguments: SAVE });
    await client.callTool({ name: 'mem_recall', arguments: { project_key: SAVE.project_key, query: 'registry', limt: 3 } });
    await client.request({ method: 'tools/call', params: { name: 'mem_nope', arguments: {} } });
    if (stop === 'eof') await transport.close();
    else child.kill('SIGTERM');
    const [code, signal] = await exited;
    const saved = (save.structuredContent as { data: SaveMemoryResult }).data;
    const service = new MemoryService({ databasePath: join(directory, 'memory.sqlite') });
    try {
      return {
        negotiated, instructions, methods: transport.methods, exit: [code, signal], stderr, saved,
        toolsWire: JSON.stringify(transport.result('tools/list').tools),
        saveWire: transport.result('tools/call:mem_save'),
        unknownKeyWire: applicationResult(transport.result('tools/call:mem_recall')),
        unknownToolWire: applicationResult(transport.result('tools/call:mem_nope')),
        sessions: service.adoption(SAVE.project_key).sessions.perSession,
        summaries: service.projectSummaries({ projectKey: SAVE.project_key, history: true }).items,
      };
    } finally { service.close(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('two-era stdio server', () => {
  it('serves a 2025 initialize client and a 2026-07-28 pinned client from one registry', async () => {
    const legacy = await runEra('legacy');
    const modern = await runEra('modern');

    expect(legacy.methods[0]).toBe('initialize');
    expect(modern.methods[0]).toBe('server/discover');
    expect(modern.methods).not.toContain('initialize');
    expect(legacy.negotiated).toBe('2025-11-25');
    expect(modern.negotiated).toBe('2026-07-28');

    expect(legacy.instructions).toBe(SERVER_INSTRUCTIONS);
    expect(modern.instructions).toBe(SERVER_INSTRUCTIONS);
    expect(modern.toolsWire).toBe(legacy.toolsWire);
    expect(JSON.parse(legacy.toolsWire)).toHaveLength(6);
    expect(legacy.toolsWire).not.toContain('taskSupport');

    expect(modern.unknownKeyWire).toEqual(legacy.unknownKeyWire);
    expect(legacy.unknownKeyWire).toMatchObject({ isError: true, structuredContent: { schema: 'thoth-mem.mcp.error', error: { code: 'invalid_request', message: expect.stringContaining('limt') } } });
    expect(modern.unknownToolWire).toEqual(legacy.unknownToolWire);
    expect(legacy.unknownToolWire).toMatchObject({ isError: true, structuredContent: { error: { code: 'unknown_tool' } } });

    expect(normalize(applicationResult(modern.saveWire))).toEqual(normalize(applicationResult(legacy.saveWire)));
    for (const era of [legacy, modern]) {
      const wire = applicationResult(era.saveWire);
      expect(wire.isError).not.toBe(true);
      expect(wire.content).toEqual([{ type: 'text', text: JSON.stringify(wire.structuredContent) }]);
      expect(era.saved.evidence.id).toMatch(UUID);
      expect(era.saved.memory?.id).toMatch(UUID);
      expect(era.sessions).toEqual([{ sessionId: era.saved.sessionId, rootSessionKey: expect.stringMatching(new RegExp(`^${MCP_CONNECTION_SESSION_PREFIX}`, 'u')), harness: 'mcp', saves: 1 }]);
      expect(era.summaries).toMatchObject([{ sessionId: era.saved.sessionId, version: 1, generator: { kind: 'harness' } }]);
      expect(era.summaries).toHaveLength(1);
      expect(era.exit).toEqual([0, null]);
      expect(era.stderr).toBe('');
    }
    expect(modern.sessions[0]!.rootSessionKey).not.toBe(legacy.sessions[0]!.rootSessionKey);
  }, 60_000);

  // Windows child.kill() terminates abruptly; the signal path there is covered in-process by mcp-stdio-shutdown.test.ts.
  it.skipIf(process.platform === 'win32')('finalizes each era once and exits cleanly on a real SIGTERM', async () => {
    for (const era of ['legacy', 'modern'] as const) {
      const result = await runEra(era, 'two-era-generic', 'sigterm');
      expect(result.exit, era).toEqual([0, null]);
      expect(result.stderr, era).toBe('');
      expect(result.summaries, era).toMatchObject([{ sessionId: result.saved.sessionId, version: 1, generator: { kind: 'harness' } }]);
      expect(result.summaries, era).toHaveLength(1);
    }
  }, 60_000);

  it('reads the repository-owned Pi client name from the 2026-07-28 request envelope', async () => {
    const modern = await runEra('modern', 'thoth-mem-pi');
    expect(modern.negotiated).toBe('2026-07-28');
    expect(modern.saved.sessionId).toBeNull();
    expect(modern.sessions).toEqual([]);
    expect(modern.exit).toEqual([0, null]);
  }, 30_000);
});
