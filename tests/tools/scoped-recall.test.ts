import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RecallItem } from '../../src/memory-core/contracts.js';
import { MemoryService } from '../../src/memory-core/service.js';
import { TOOL_OUTPUT_MAX_CHARS } from '../../src/tools/bounded-json.js';
import { createToolHandlers, type ToolResult } from '../../src/tools/index.js';

const query = 'scoped-test-topic';
const content = 'Exact recall snippet.';

function expectBounded(result: ToolResult): void {
  expect(result.content[0].text).toBe(JSON.stringify(result.structuredContent));
  expect(result.content[0].text.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX_CHARS);
}

function expectError(result: ToolResult, code: string): void {
  expectBounded(result);
  expect(result).toMatchObject({ isError: true, structuredContent: { schema: 'thoth-mem.mcp.error', error: { code, retryable: false } } });
}

function itemsOf(result: ToolResult): Array<Omit<RecallItem, 'evidenceIds'>> {
  expect(result.isError).not.toBe(true);
  return (result.structuredContent.data as { items: Array<Omit<RecallItem, 'evidenceIds'>> }).items;
}

describe('scoped mem_recall envelopes', () => {
  let service: MemoryService;
  let handlers: ReturnType<typeof createToolHandlers>;
  beforeEach(() => {
    service = new MemoryService({ databasePath: ':memory:' });
    handlers = createToolHandlers(service);
  });
  afterEach(() => service.close());

  function save(key: string, name: string): string {
    return service.save({ project: { key, name }, evidence: { kind: 'explicit_save', content },
      memory: { kind: 'decision', title: 'Exact', topicKey: query, content } }).memory!.id;
  }

  it('keeps both reserved foreign slots when a third short current hit matches', async () => {
    const current = { key: 'repo:current', name: 'Current' };
    const foreign = { key: 'repo:foreign', name: 'Foreign' };
    const saveHit = (project: typeof current, index: number, content: string) => service.save({
      project,
      eventKey: `registry-${index}`,
      evidence: { kind: 'explicit_save', content },
      memory: { kind: 'decision', title: `Registry mirror ${index}`, content },
    });
    const long = `registry ${'x'.repeat(100)}`;
    saveHit(current, 0, 'short');
    saveHit(current, 1, 'short');
    saveHit(foreign, 0, long);
    saveHit(foreign, 1, long);
    const input = { project_key: current.key, query: 'registry', scope: 'all', limit: 4, budget_chars: 128 };
    const expected = [[current.key, 5], [current.key, 5], [foreign.key, 63], [foreign.key, 54]];
    const delivered = async () => itemsOf(await handlers.mem_recall(input)).map(({ project, snippet }) => [project?.key, snippet.length]);
    expect(await delivered()).toEqual(expected);

    saveHit(current, 2, 'short');
    expect(await delivered()).toEqual(expected);
  });

  it('keeps the leading whole items, exact long labels, and matching sources and measurements', async () => {
    const projects = Array.from({ length: 6 }, (_, i) => ({ key: `${i}:${'k'.repeat(4_094)}`, name: `Project ${i} "${'n'.repeat(300)}" ✅` }));
    for (const { key, name } of projects) save(key, name);
    const current = projects[0]!;
    const ranked = service.recall({ projectKey: current.key, query, scope: 'all', mode: 'context', limit: 6 });
    expect(ranked.items).toHaveLength(6);

    const result = await handlers.mem_recall({ project_key: current.key, query, scope: 'all', mode: 'context', limit: 6, correlation_id: 'oversized-labels' });
    expectBounded(result);
    const items = itemsOf(result);
    expect(items.map(({ id }) => id)).toEqual(ranked.items.slice(0, 4).map(({ id }) => id));
    for (const [index, item] of items.entries()) expect(item.project).toEqual(ranked.items[index]?.project);
    expect(items[0]?.project).toEqual(current);
    expect(items.every((item) => !('evidenceIds' in item))).toBe(true);
    expect(result.structuredContent).toMatchObject({
      sources: items.map(({ id }) => id),
      warnings: ['payload_truncated'],
      budget: {
        requested_chars: 4_000, returned_chars: 4 * content.length, truncated_chars: 2 * content.length,
        source_chars: 6 * content.length, full_chars: 6 * content.length, compression_ratio: 4 / 6,
      },
    });
  });

  it('returns a bounded empty success when the leading exact label cannot fit', async () => {
    const key = '"'.repeat(4_096);
    save(key, '"'.repeat(6_000)); // JSON escaping alone puts the label over the envelope cap.
    save('repo:foreign', 'Foreign');
    const result = await handlers.mem_recall({ project_key: key, query, scope: 'all' });
    expectBounded(result);
    expect(itemsOf(result)).toEqual([]);
    expect(result.structuredContent).toMatchObject({ sources: [], warnings: expect.arrayContaining(['envelope_no_fit']),
      budget: { returned_chars: 0, truncated_chars: 2 * content.length, compression_ratio: 0 } });
  });

  it('allows 256 Unicode code points and preserves the scoped correlation through mem_get', async () => {
    const correlationId = '🧭'.repeat(256);
    const foreignId = save('repo:foreign', 'Foreign');
    const input = { project_key: 'repo:current', query, scope: { projects: ['repo:foreign'] }, correlation_id: correlationId };
    const recall = await handlers.mem_recall(input);
    expect(itemsOf(recall)).toMatchObject([{ id: foreignId, project: { key: 'repo:foreign', name: 'Foreign' } }]);
    expect(recall.structuredContent).toMatchObject({ correlation_id: correlationId, telemetry: { finalized: false } });
    const expanded = await handlers.mem_get({ id: foreignId, correlation_id: correlationId });
    expect(expanded.structuredContent).toMatchObject({ data: { record: { id: foreignId } }, correlation_id: correlationId, telemetry: { stage: 'full_fetch' } });
    expect((await handlers.mem_recall(input)).structuredContent).toMatchObject({ telemetry: { escalated: true, full_fetches: 1 } });
  });

  it.each(['🧭', ' '])('rejects 257 code points (%j) without finalizing telemetry', async (character) => {
    const correlationId = `x${character.repeat(256)}`;
    const input = { project_key: 'repo:current', query, correlation_id: correlationId };
    expectError(await handlers.mem_recall({ ...input, scope: 'all', finalize_answer: true }), 'correlation_id_too_long');
    const accepted = await handlers.mem_recall(input);
    expect(accepted.structuredContent).toMatchObject({ correlation_id: correlationId, telemetry: { finalized: false, avoided: false } });
  });

  it('fails when mandatory warnings cannot fit, without finalizing telemetry', async () => {
    const input = { project_key: 'repo:current', query, correlation_id: 'cannot-fit' };
    save(input.project_key, 'Current');
    const projects = Array.from({ length: 5 }, (_, i) => `${i}:${'m'.repeat(4_094)}`);
    expectError(await handlers.mem_recall({ ...input, scope: { projects }, finalize_answer: true }), 'envelope_no_fit');
    const accepted = await handlers.mem_recall({ ...input, scope: 'all' });
    expect(accepted.structuredContent).toMatchObject({ correlation_id: input.correlation_id, telemetry: { finalized: false, avoided: false } });
  });

  it('reserves the two telemetry units at the cap even for a reused finalized ID', async () => {
    const input = { project_key: 'repo:current', query, correlation_id: 'reused-finalized' };
    const finalized = await handlers.mem_recall({ ...input, scope: 'all', finalize_answer: true });
    expect(finalized.structuredContent).toMatchObject({ telemetry: { finalized: true, avoided: true } });

    const keys = Array.from({ length: 4 }, (_, i) => `${i}:${'m'.repeat(4_094)}`);
    const recall = (extra: number) => handlers.mem_recall({ ...input, scope: { projects: [...keys, `tail${'m'.repeat(extra)}`] } });
    const short = await recall(0);
    expect(itemsOf(short)).toEqual([]);
    const availableWithFinalizedTelemetry = TOOL_OUTPUT_MAX_CHARS - short.content[0].text.length;
    const safe = await recall(availableWithFinalizedTelemetry - 2);
    expectBounded(safe);
    expect(safe.content[0].text.length).toBe(TOOL_OUTPUT_MAX_CHARS - 2);
    expect(safe.structuredContent).toMatchObject({ correlation_id: input.correlation_id, telemetry: { finalized: true, avoided: true } });
    expectError(await recall(availableWithFinalizedTelemetry), 'envelope_no_fit');
  });

  it('preserves the unscoped JSON bytes, including legacy long correlation trimming', async () => {
    const id = save('repo:current', 'Current');
    save('repo:foreign', 'Foreign');
    const input = { project_key: 'repo:current', query };
    const expected = {
      schema: 'thoth-mem.mcp.mem_recall',
      data: { mode: 'compact', items: [{ id, title: 'Exact', kind: 'decision', topicKey: query, outcome: 'unknown', status: 'current',
        snippet: content, score: 1001, scoreComponents: { exact: 1, lexical: 1000, temporal: 1 }, lane: 'structured' }] },
      sources: [id],
      budget: { requested_chars: 1200, returned_chars: 21, truncated_chars: 0, source_chars: 21, evidence_chars: 21,
        full_chars: 21, compression_ratio: 1, token_basis: service.recall({ projectKey: input.project_key, query }).budget.tokenBasis },
      lanes: { lexical: 'ready' },
      warnings: [], correlation_id: 'legacy',
      telemetry: { stage: 'compact', finalized: false, escalated: false, avoided: false, full_fetches: 0, avoided_full_fetches: 0 },
    };
    const short = await handlers.mem_recall({ ...input, correlation_id: expected.correlation_id });
    expectBounded(short);
    expect(short.content[0].text).toBe(JSON.stringify(expected));
    const long = await handlers.mem_recall({ ...input, correlation_id: 'x'.repeat(20_100) });
    expectBounded(long);
    expect(long.content[0].text).toBe(JSON.stringify({ ...expected, warnings: ['payload_truncated'], correlation_id: `${'x'.repeat(10_049)}…` }));
  });
});
