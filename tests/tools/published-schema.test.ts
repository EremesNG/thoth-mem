import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createServer } from '../../src/server.js';
import { ALL_TOOLS, MEMORY_TOOL_CATALOG, type MemoryToolName } from '../../src/tools/index.js';

const identity = { project_key: 'repo:published-schema', project_name: 'published-schema', root_session_key: 'root', harness: 'pi' };
const observation = {
  kind: 'fact', scope: 'session', title: 'Strict validation', claim: 'Keep validation strict.',
  proposed_memory: { kind: 'convention', title: 'Strict validation', content: 'Validate every input.', topic_key: 'validation/strict', outcome: 'succeeded' },
  support_ids: ['support'], coverage: { from_sequence: 1, to_sequence: 1 },
  generator: { kind: 'root_agent', name: 'pi', version: '1', config_hash: 'a'.repeat(64) },
  concepts: ['validation'], files: ['src/tools/index.ts'],
};
const validation = { observation_id: 'candidate', result: 'passed', method: 'vitest' };
const attestation = { observation_id: 'candidate', verdict: 'accepted', reviewer: 'independent reviewer', method: 'inspection' };
const invalidInputs: Array<{ label: string; name: MemoryToolName; input: Record<string, unknown>; error: 'sdk' | 'handler' }> = [
  { label: 'empty search', name: 'mem_recall', input: { project_key: identity.project_key, query: '' }, error: 'sdk' },
  { label: 'empty evidence', name: 'mem_save', input: { ...identity, evidence: { kind: 'explicit_save', content: '' } }, error: 'sdk' },
  { label: 'over-length string', name: 'mem_save', input: { ...identity, event_key: 'invalid', observation: { ...observation, title: 'x'.repeat(501) } }, error: 'sdk' },
  { label: 'out-of-range integer', name: 'mem_project', input: { action: 'timeline', project_key: identity.project_key, limit: 101 }, error: 'sdk' },
  { label: 'nonpositive sequence', name: 'mem_save', input: { ...identity, event_key: 'invalid', observation: { ...observation, coverage: { from_sequence: 0, to_sequence: 1 } } }, error: 'sdk' },
  { label: 'empty supports', name: 'mem_save', input: { ...identity, event_key: 'invalid', observation: { ...observation, support_ids: [] } }, error: 'sdk' },
  { label: 'unknown nested key', name: 'mem_save', input: { ...identity, event_key: 'invalid', observation: { ...observation, generator: { ...observation.generator, unexpected: true } } }, error: 'sdk' },
  { label: 'combined metadata variants', name: 'mem_save', input: { ...identity, event_key: 'invalid', evidence: { kind: 'explicit_save', content: 'Support.', metadata: { observation_validation: validation, observation_review_attestation: attestation } } }, error: 'sdk' },
  { label: 'wrong evidence/metadata pairing', name: 'mem_save', input: { ...identity, event_key: 'invalid', evidence: { kind: 'handoff', content: 'Support.', metadata: { observation_validation: validation } } }, error: 'sdk' },
  { label: 'bad config_hash', name: 'mem_save', input: { ...identity, event_key: 'invalid', observation: { ...observation, generator: { ...observation.generator, config_hash: 'not-a-hash' } } }, error: 'sdk' },
  { label: 'metadata with memory', name: 'mem_save', input: { ...identity, event_key: 'invalid', evidence: { kind: 'explicit_save', content: 'Support.', metadata: { observation_validation: validation } }, memory: observation.proposed_memory }, error: 'handler' },
];

async function withClient(run: (client: Client, built: ReturnType<typeof createServer>) => Promise<void>, clientName = 'thoth-mem-pi'): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'thoth-published-schema-'));
  const built = createServer({ dataDir: root, databasePath: ':memory:' });
  const client = new Client({ name: clientName, version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await built.server.connect(serverTransport);
    await client.connect(clientTransport);
    await run(client, built);
  } finally {
    await client.close();
    await built.server.close();
    built.service.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function forbiddenKeywords(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => forbiddenKeywords(item, `${path}[${index}]`));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => [
    ...(['minLength', 'maxLength', 'minItems', 'maxItems', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'pattern', 'additionalProperties'].includes(key) ? [`${path}.${key}`] : []),
    ...forbiddenKeywords(child, `${path}.${key}`),
  ]);
}

function publishedSchema(name: MemoryToolName): Record<string, unknown> {
  return MEMORY_TOOL_CATALOG.find((tool) => tool.name === name)!.inputSchema;
}

function expectDeclaredFields(schema: Record<string, unknown>, input: unknown): void {
  if (Array.isArray(input)) {
    for (const item of input) expectDeclaredFields(schema.items as Record<string, unknown>, item);
  } else if (input && typeof input === 'object') {
    const properties = schema.properties as Record<string, Record<string, unknown>>;
    for (const [key, value] of Object.entries(input)) {
      expect(Object.keys(properties)).toContain(key);
      expectDeclaredFields(properties[key], value);
    }
  }
}

describe('compact publication and strict validation', () => {
  it('publishes only structural constraints on every tool, with one evidence object', async () => {
    await withClient(async (client) => {
      const tools = (await client.listTools()).tools;
      for (const tool of tools) {
        expect(forbiddenKeywords(tool.inputSchema), tool.name).toEqual(tool.name === 'mem_recall' ? [
          '.properties.scope.anyOf[1].properties.projects.minItems',
          '.properties.scope.anyOf[1].properties.projects.maxItems',
          '.properties.scope.anyOf[1].additionalProperties',
        ] : []);
        const { $schema, ...schema } = tool.inputSchema;
        expect($schema).toBe('http://json-schema.org/draft-07/schema#');
        expect(schema).toEqual(MEMORY_TOOL_CATALOG.find((item) => item.name === tool.name)!.inputSchema);
      }
      const save = MEMORY_TOOL_CATALOG.find((tool) => tool.name === 'mem_save')!.inputSchema;
      expect(save).toMatchObject({ required: ['project_key', 'project_name'], properties: {
        evidence: { type: 'object', required: ['kind', 'content'], properties: {
          metadata: { type: 'object', properties: { observation_validation: { type: 'object' }, observation_review_attestation: { type: 'object' } } },
        } },
        observation: { properties: { coverage: { properties: { from_sequence: { type: 'integer' }, to_sequence: { type: 'integer' } } } } },
      } });
      const evidence = (save.properties as Record<string, Record<string, unknown>>).evidence;
      expect(evidence).not.toHaveProperty('anyOf');
      expect(evidence).not.toHaveProperty('oneOf');
      expect((evidence.properties as Record<string, Record<string, unknown>>).metadata).not.toHaveProperty('required');
    });
  });

  it('publishes a closed, optional project_intent and rejects invalid intents with the structured envelope', async () => {
    await withClient(async (client) => {
      const tool = (await client.listTools()).tools.find(({ name }) => name === 'mem_save')!;
      expect(tool.inputSchema.required).not.toContain('project_intent');
      expect(tool.inputSchema.properties?.project_intent).toMatchObject({ type: 'string', enum: ['create', 'foreign'] });
      const published = z.fromJSONSchema(tool.inputSchema);
      const input = { ...identity, evidence: { kind: 'explicit_save', content: 'Verified project intent.' } };
      expect(published.safeParse(input).success).toBe(true);
      for (const project_intent of ['create', 'foreign']) {
        expect(published.safeParse({ ...input, project_intent }).success).toBe(true);
      }
      for (const project_intent of ['CREATE', '', 'other', null, true, {}]) {
        const args = { ...input, project_intent };
        expect(published.safeParse(args).success).toBe(false);
        const result = await client.callTool({ name: 'mem_save', arguments: args });
        expect(result).toMatchObject({ isError: true, structuredContent: { schema: 'thoth-mem.mcp.error', error: { code: 'invalid_request', message: expect.stringMatching(/^project_intent: /u), retryable: false } } });
      }
    });
  });

  it('publishes and enforces the same closed, optional recall scope in MCP', async () => {
    await withClient(async (client) => {
      const tool = (await client.listTools()).tools.find(({ name }) => name === 'mem_recall')!;
      expect(tool.inputSchema.required).not.toContain('scope');
      expect(tool.inputSchema.properties?.scope).toMatchObject({ anyOf: [
        { const: 'all' },
        { type: 'object', additionalProperties: false, required: ['projects'], properties: {
          projects: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10 },
        } },
      ] });
      const published = z.fromJSONSchema(tool.inputSchema);
      const input = { project_key: identity.project_key, query: 'validation' };
      for (const scope of [undefined, 'all', { projects: ['repo:named'] }, { projects: Array(10).fill('repo:named') }]) {
        const args = { ...input, ...(scope === undefined ? {} : { scope }) };
        expect(published.safeParse(args).success).toBe(true);
        const result = await client.callTool({ name: 'mem_recall', arguments: args });
        expect(result.isError).not.toBe(true);
      }
      for (const scope of [null, 'global', ['repo:named'], {}, { projects: [] }, { projects: [42] },
        { projects: Array(11).fill('repo:named') }, { projects: ['repo:named'], extra: true }]) {
        const args = { ...input, scope };
        expect(published.safeParse(args).success).toBe(false);
        const result = await client.callTool({ name: 'mem_recall', arguments: args });
        expect(result).toMatchObject({ isError: true, structuredContent: { schema: 'thoth-mem.mcp.error', error: { code: 'invalid_request', message: expect.stringMatching(/^scope(?:\.projects(?:\.\d+)?)?: /u), retryable: false } } });
      }
    });
  });

  it.each(invalidInputs)('rejects the former $error-level $label with the structured envelope through MCP', async ({ name, input, error }) => {
    await withClient(async (client) => {
      const result = await client.callTool({ name, arguments: input });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ schema: 'thoth-mem.mcp.error', error: {
        code: 'invalid_request', retryable: false,
        message: error === 'sdk' ? expect.stringMatching(/^[\w.]+: /u) : 'memory: structured support evidence cannot include memory',
      } });
      expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(result.structuredContent) }]);
      expect(JSON.stringify(result.content)).not.toContain('-32602');
      expect(z.fromJSONSchema(publishedSchema(name)).safeParse(input).success).toBe(true);
    });
  });

  it('accepts strictly valid inputs for every tool, project action, and save branch in the published schema', async () => {
    await withClient(async (client) => {
      const call = async (name: MemoryToolName, input: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const schema = publishedSchema(name);
        expectDeclaredFields(schema, input);
        expect(z.fromJSONSchema(schema).safeParse(input).success, `${name}: ${JSON.stringify(input)}`).toBe(true);
        const result = await client.callTool({ name, arguments: input });
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        return (result.structuredContent as { data: Record<string, unknown> }).data;
      };
      const source = await call('mem_save', { ...identity, project_intent: 'create', event_key: 'source', evidence: { kind: 'explicit_save', content: 'Verified strict validation.', source_ref: 'src/tools/index.ts' } });
      const supportId = (source.evidence as { id: string }).id;
      const memory = await call('mem_save', { ...identity, event_key: 'memory', evidence: { kind: 'explicit_save', content: 'Verified convention.' }, memory: observation.proposed_memory });
      const memoryId = (memory.memory as { id: string }).id;
      await call('mem_save', { ...identity, event_key: 'successor', evidence: { kind: 'explicit_save', content: 'Updated convention.' }, memory: { ...observation.proposed_memory, content: 'Keep strict validation.', supersedes_id: memoryId } });
      const candidate = await call('mem_save', { ...identity, event_key: 'observation', observation: { ...observation, support_ids: [supportId] } });
      const candidateId = (candidate.observation as { id: string }).id;
      const correction = await call('mem_save', { ...identity, event_key: 'correction', observation: { ...observation, support_ids: [supportId], predecessor_id: candidateId } });
      const correctionId = (correction.observation as { id: string }).id;
      const { coverage: _coverage, ...projectObservation } = observation;
      await call('mem_save', { ...identity, event_key: 'project-observation', observation: { ...projectObservation, scope: 'project', support_ids: [supportId] } });
      const validated = await call('mem_save', { ...identity, event_key: 'validation', evidence: { kind: 'explicit_save', content: 'Tests passed.', source_ref: 'vitest', metadata: { observation_validation: { ...validation, observation_id: correctionId } } } });
      await call('mem_save', { ...identity, event_key: 'attestation', evidence: { kind: 'handoff', content: 'Independently inspected.', source_ref: 'review', metadata: { observation_review_attestation: { ...attestation, observation_id: correctionId } } } });
      await call('mem_save', { ...identity, event_key: 'review', observation_review: { observation_id: correctionId, verdict: 'accepted', basis: 'observable_validation', policy: { id: 'durable-memory', version: '1' }, reason: 'Verified with tests.', support_ids: [(validated.evidence as { id: string }).id] } });
      await call('mem_save', { ...identity, event_key: 'promotion', observation_promotion: { observation_id: correctionId } });
      await call('mem_session', { ...identity, operation: 'checkpoint_pre_compact', event_key: 'summary', content: 'Verified summary.', summary: { coverage: { from_sequence: 1, to_sequence: 1 }, generator: observation.generator, claims: [{ kind: 'verification', content: 'Verified strict validation.', outcome: 'succeeded', support_ids: [supportId] }] } });
      await call('mem_recall', { project_key: identity.project_key, query: 'validation', mode: 'compact', temporal: 'current', budget_chars: 2_000, limit: 5, correlation_id: 'published-recall', finalize_answer: true });
      await call('mem_context', { project_key: identity.project_key, root_session_key: identity.root_session_key, harness: identity.harness, budget_chars: 2_000, correlation_id: 'published-context', finalize_answer: true });
      await call('mem_get', { id: memoryId, history: true, correlation_id: 'published-get' });
      await call('mem_project', { action: 'list' });
      await call('mem_project', { action: 'history', id: memoryId });
      const timelineInput = { action: 'timeline', project_key: identity.project_key, since: '2020-01-01T00:00:00Z', until: '2099-01-01T00:00:00Z', limit: 1, budget_chars: 2_000 };
      const timeline = await call('mem_project', timelineInput);
      expect(timeline.nextCursor).toEqual(expect.any(String));
      await call('mem_project', { ...timelineInput, cursor: timeline.nextCursor });
      for (const action of ['briefing', 'summaries', 'observations']) {
        await call('mem_project', { action, project_key: identity.project_key, root_session_key: identity.root_session_key, harness: identity.harness, budget_chars: 2_000, ...(action !== 'briefing' ? { temporal: 'history' } : {}), ...(action === 'observations' ? { state: 'pending', limit: 10 } : {}) });
      }
    });
  });
});

const baseline = JSON.parse(readFileSync(new URL('./fixtures/tools-list-baseline.json', import.meta.url), 'utf8')) as Array<{ name: MemoryToolName; inputSchema: Record<string, any> }>;
const EVIDENCE_DESCRIPTION = 'Compact factual evidence; kind "explicit_save" for a usual save with memory. Metadata requires event_key + session pair and forbids memory.';
const MEMORY_DESCRIPTION = 'Promoted memory holding all memory fields; send with evidence {kind:"explicit_save", content} without metadata.';
const USUAL_SAVE_CALL = '{ evidence: { kind: "explicit_save", content: "<why saved>" }, memory: { kind: "decision", title: "<title>", content: "<content>" } }';
const validCalls: Record<MemoryToolName, Record<string, unknown>> = {
  mem_save: { ...identity, project_intent: 'create', evidence: { kind: 'explicit_save', content: 'Verified.' }, memory: { kind: 'decision', title: 'Strict', content: 'Result: strict.' } },
  mem_recall: { project_key: identity.project_key, query: 'strict' },
  mem_context: { project_key: identity.project_key },
  mem_get: { id: 'missing' },
  mem_project: { action: 'list' },
  mem_session: { ...identity, operation: 'checkpoint_pre_compact', event_key: 'unknown-key', content: 'Must not persist.' },
};

function errorOf(result: Awaited<ReturnType<Client['callTool']>>): { code: string; message: string; retryable: boolean } {
  expect(result.isError).toBe(true);
  const envelope = result.structuredContent as { schema: string; error: { code: string; message: string; retryable: boolean } };
  expect(envelope.schema).toBe('thoth-mem.mcp.error');
  expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(envelope) }]);
  expect(JSON.stringify(result)).not.toContain('-32602');
  return envelope.error;
}

describe('structured and corrective input errors', () => {
  it('keeps every listed schema byte-identical except two mem_save field descriptions, drops the removed tasks execution member, and adds titles and annotations', async () => {
    await withClient(async (client) => {
      expect(client.getServerCapabilities()?.tools).toEqual({ listChanged: true });
      const listed = (await client.listTools()).tools;
      expect(listed.map((tool) => tool.name)).toEqual(baseline.map((tool) => tool.name));
      for (const [index, tool] of listed.entries()) {
        const expected = structuredClone(baseline[index]!.inputSchema);
        if (tool.name === 'mem_save') {
          expect(expected.properties.evidence.description).not.toBe(EVIDENCE_DESCRIPTION);
          expected.properties.evidence.description = EVIDENCE_DESCRIPTION;
          expected.properties.memory.description = MEMORY_DESCRIPTION;
        }
        expect(JSON.stringify(tool.inputSchema), tool.name).toBe(JSON.stringify(expected));
        // SDK v2 removed tasks; an absent execution member means the same as taskSupport "forbidden".
        expect(tool).not.toHaveProperty('execution');
        expect(baseline[index]).not.toHaveProperty('execution');
      }
      expect(Object.fromEntries(listed.map((tool) => [tool.name, { title: tool.title, annotations: tool.annotations }]))).toEqual({
        mem_save: { title: 'Save memory', annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } },
        mem_recall: { title: 'Recall memory', annotations: { readOnlyHint: true, openWorldHint: false } },
        mem_context: { title: 'Session context', annotations: { readOnlyHint: true, openWorldHint: false } },
        mem_get: { title: 'Get record', annotations: { readOnlyHint: true, openWorldHint: false } },
        mem_project: { title: 'Project views', annotations: { readOnlyHint: true, openWorldHint: false } },
        mem_session: { title: 'Session lifecycle', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
      });
      const scope = (listed.find((tool) => tool.name === 'mem_recall')!.inputSchema.properties as Record<string, unknown>).scope;
      expect(scope).toMatchObject({ anyOf: [{ const: 'all' }, { additionalProperties: false, properties: { projects: { minItems: 1, maxItems: 10 } } }] });
    });
  });

  it.each(ALL_TOOLS)('rejects an unknown top-level key on %s with zero side effects', async (name) => {
    await withClient(async (client, built) => {
      const error = errorOf(await client.callTool({ name, arguments: { ...validCalls[name], unexpected_field: true } }));
      expect(error).toEqual({ code: 'invalid_request', message: 'request: unknown field "unexpected_field"', retryable: false });
      expect(built.service.listProjects()).toEqual([]);
    });
  });

  it('names misplaced memory fields and keeps a top-level topic_key from being dropped', async () => {
    await withClient(async (client, built) => {
      const { memory, ...withoutMemory } = validCalls.mem_save as { memory: Record<string, unknown> };
      const topic = errorOf(await client.callTool({ name: 'mem_save', arguments: { ...validCalls.mem_save, topic_key: 'area/topic' } }));
      expect(topic).toEqual({ code: 'invalid_request', message: 'request: unknown field "topic_key" (did you mean memory.topic_key?)', retryable: false });
      const fields = '"kind" (did you mean memory.kind?), "title" (did you mean memory.title?), "content" (did you mean memory.content?)';
      const withEvidence = errorOf(await client.callTool({ name: 'mem_save', arguments: { ...withoutMemory, ...memory } }));
      expect(withEvidence.message).toBe(`request: unknown fields ${fields}`);
      const { evidence: _evidence, ...identityOnly } = withoutMemory as Record<string, unknown>;
      const flat = errorOf(await client.callTool({ name: 'mem_save', arguments: { ...identityOnly, ...memory } }));
      expect(flat.message).toBe(`request: unknown fields ${fields}; request: usual save is ${USUAL_SAVE_CALL}`);
      expect(Array.from(flat.message).length).toBeLessThanOrEqual(300);
      // The first suggestion stays beside its key and inside the bridges' 300-code-point cap.
      const crowded = Object.fromEntries(Array.from({ length: 5 }, (_, index) => [`${index}${'x'.repeat(63)}`, true]));
      const first = errorOf(await client.callTool({ name: 'mem_save', arguments: { ...validCalls.mem_save, topic_key: 'area/topic', ...crowded } })).message;
      expect(Array.from(first).slice(0, 300).join('')).toContain('"topic_key" (did you mean memory.topic_key?)');
      expect(first).toMatch(/^request: unknown fields "topic_key" \(did you mean memory\.topic_key\?\), "0x{63}", "1x{63}", \+3 more$/u);
      // Nested unknown groups (reported first by Zod) never displace the top-level correction.
      const nestedCases = [
        Object.fromEntries(Array.from({ length: 4 }, (_, index) => [`${index}${'n'.repeat(63)}`, true])),
        Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`n${index}`, true])),
      ];
      for (const nested of nestedCases) {
        const mixed = errorOf(await client.callTool({ name: 'mem_save', arguments: { topic_key: 'area/topic', ...validCalls.mem_save, memory: { ...memory, ...nested } } })).message;
        expect(mixed.startsWith('request: unknown field "topic_key" (did you mean memory.topic_key?); memory: unknown fields ')).toBe(true);
        expect(mixed).toMatch(/\+\d+ more/u);
        expect(Array.from(mixed).length).toBeLessThanOrEqual(300);
      }
      expect(built.service.listProjects()).toEqual([]);
    });
  });

  it('replays the three failed screenshot saves into corrective errors', async () => {
    await withClient(async (client, built) => {
      const { project_name: _name, ...withoutName } = validCalls.mem_save;
      expect(errorOf(await client.callTool({ name: 'mem_save', arguments: withoutName })).message).toMatch(/^project_name: /u);
      const { evidence: _evidence, ...memoryOnly } = validCalls.mem_save;
      expect(errorOf(await client.callTool({ name: 'mem_save', arguments: memoryOnly })).message).toBe(`memory: ${USUAL_SAVE_CALL} is the usual save; memory requires direct evidence`);
      const { evidence: _e, memory: _m, ...noBranch } = validCalls.mem_save;
      const branchMessage = errorOf(await client.callTool({ name: 'mem_save', arguments: noBranch })).message;
      expect(branchMessage).toBe(`request: ${USUAL_SAVE_CALL} is the usual save; otherwise send exactly one of evidence, observation, observation_review, observation_promotion`);
      expect(Array.from(branchMessage).length).toBeLessThanOrEqual(300);
      const partialObservation = errorOf(await client.callTool({ name: 'mem_save', arguments: { ...noBranch, event_key: 'obs', observation: { kind: 'procedure', scope: 'project', title: 'Procedures', claim: 'Eleven procedures.' } } })).message;
      for (const field of ['observation.proposed_memory', 'observation.support_ids', 'observation.generator']) expect(partialObservation).toContain(`${field}: `);
      expect(built.service.listProjects()).toEqual([]);
    });
  });

  it('bounds unknown-key reporting to ten clipped keys', async () => {
    await withClient(async (client) => {
      const long = 'k'.repeat(80);
      const extra = Object.fromEntries([long, ...Array.from({ length: 10 }, (_, index) => `extra_${index}`)].map((key) => [key, true]));
      const { message } = errorOf(await client.callTool({ name: 'mem_get', arguments: { id: 'missing', ...extra } }));
      expect(message).toBe(`request: unknown fields "${'k'.repeat(63)}…", ${Array.from({ length: 9 }, (_, index) => `"extra_${index}"`).join(', ')}, +1 more`);
      // Astral keys clip on code points and keep the omission count.
      const astral = Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`${index}${'\u{1F600}'.repeat(70)}`, true]));
      const astralMessage = errorOf(await client.callTool({ name: 'mem_get', arguments: { id: 'missing', ...astral } })).message;
      expect(astralMessage).toMatch(/, \+\d+ more$/u);
      expect(astralMessage.isWellFormed()).toBe(true);
      expect(Array.from(astralMessage).length).toBeLessThanOrEqual(300);
    });
  });

  it('redacts private content and controls in caller-supplied names before clipping', async () => {
    await withClient(async (client) => {
      const secret = 'SYNTHETIC-PRIVATE-MARKER';
      for (const key of [`<private>${secret}</private>`, `<private>${secret}${'p'.repeat(80)}</private>`, `[private]${secret}`, `token=ghp_${'a'.repeat(30)}`, `bad\u0000‮key`]) {
        const { message } = errorOf(await client.callTool({ name: 'mem_get', arguments: { id: 'missing', [key]: true } }));
        expect(message).not.toContain(secret);
        expect(message).not.toContain('ghp_');
        expect(message).not.toMatch(/[\u0000‮]/u);
      }
      const tool = errorOf(await client.callTool({ name: `<private>${secret}${'t'.repeat(80)}</private>`, arguments: {} }));
      expect(tool.code).toBe('unknown_tool');
      expect(tool.message).not.toContain(secret);
    });
  });

  it('keeps rejecting blank identities before generic connection attribution', async () => {
    await withClient(async (client, built) => {
      expect(errorOf(await client.callTool({ name: 'mem_context', arguments: { project_key: identity.project_key, root_session_key: '' } })).message).toMatch(/^root_session_key: /u);
      expect(errorOf(await client.callTool({ name: 'mem_context', arguments: { project_key: ' ' } })).message).toBe('project_key is required');
      const { root_session_key: _root, harness: _harness, ...sessionless } = validCalls.mem_save;
      expect(errorOf(await client.callTool({ name: 'mem_save', arguments: { ...sessionless, project_key: ' ' } })).message).toBe('project_key is required');
      expect(built.service.listProjects()).toEqual([]);
    }, 'generic-client');
  });

  it('rejects typos, mistyped fields, omitted arguments, and unknown tools with envelopes', async () => {
    await withClient(async (client) => {
      expect(errorOf(await client.callTool({ name: 'mem_recall', arguments: { ...validCalls.mem_recall, limt: 3 } })).message).toBe('request: unknown field "limt"');
      expect(errorOf(await client.callTool({ name: 'mem_recall', arguments: { ...validCalls.mem_recall, limit: 'five' } })).message).toMatch(/^limit: /u);
      expect(errorOf(await client.callTool({ name: 'mem_get', arguments: { id: 5 } })).message).toMatch(/^id: /u);
      expect(errorOf(await client.callTool({ name: 'mem_get', arguments: { id: 'missing', history: 'yes' } })).message).toMatch(/^history: /u);
      expect(errorOf(await client.callTool({ name: 'mem_get' }))).toMatchObject({ code: 'invalid_request', message: expect.stringMatching(/^id: /u) });
      expect(errorOf(await client.callTool({ name: 'mem_forget', arguments: {} }))).toEqual({
        code: 'unknown_tool', message: 'Unknown tool "mem_forget"; use one of mem_save, mem_recall, mem_context, mem_get, mem_project, mem_session.', retryable: false,
      });
    });
  });
});
