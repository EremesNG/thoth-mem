import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProjectAdmissionErrorCode } from '../../src/memory-core/contracts.js';
import { createServer } from '../../src/server.js';

const pinEnv = 'THOTH_MEM_WORKSPACE_PROJECT_KEY';
const direct = {
  evidence: { kind: 'explicit_save', content: 'Verified project behavior.' },
  memory: { kind: 'decision', title: 'Project behavior', content: 'Use the verified project.' },
};
type AdmissionCode = Exclude<ProjectAdmissionErrorCode, 'invalid_request'>;
const messages: Record<AdmissionCode, string> = {
  project_not_found: 'Target project is not registered.',
  project_mismatch: 'Target project does not match the pinned workspace project.',
};

async function withClient(run: (fixture: ReturnType<typeof createServer> & {
  save: (key: string, args?: Record<string, unknown>) => ReturnType<Client['callTool']>;
  client: Client;
  persisted: () => { counts: Record<string, number | undefined>; version: unknown };
}) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'thoth-project-admission-'));
  const built = createServer({ dataDir: root });
  const database = new Database(built.databasePath, { readonly: true });
  const client = new Client({ name: 'generic-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const save = (key: string, args: Record<string, unknown> = direct) => client.callTool({ name: 'mem_save', arguments: {
    project_key: key, project_name: key, ...args,
  } });
  const persisted = () => ({
    counts: Object.fromEntries(['projects', 'sessions', 'evidence', 'memories', 'observations'].map((table) => [table, database.prepare<[], number>(`SELECT count(*) FROM ${table}`).pluck().get()])),
    // The readonly observer also detects commits to any other table, or updates to existing rows.
    version: database.pragma('data_version', { simple: true }),
  });
  try {
    await built.server.connect(serverTransport);
    await client.connect(clientTransport);
    await run({ ...built, client, save, persisted });
  } finally {
    await client.close();
    await built.server.close();
    database.close();
    built.service.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function expectRejection(result: Awaited<ReturnType<Client['callTool']>>, code: AdmissionCode): void {
  const envelope = { schema: 'thoth-mem.mcp.error', error: { code, message: messages[code], retryable: false } };
  expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: JSON.stringify(envelope) }] });
  expect(result.structuredContent).toEqual(envelope);
}

beforeEach(() => {
  vi.stubEnv(pinEnv, undefined);
  vi.stubEnv('THOTH_MEM_NATIVE_HOST', '');
});
afterEach(() => vi.unstubAllEnvs());

describe('MCP save project admission', () => {
  it.each([undefined, 'repo:new'])('requires explicit creation for an unregistered key (pin=%s)', async (pin) => {
    vi.stubEnv(pinEnv, pin);
    await withClient(async ({ service, save, persisted }) => {
      const telemetry = vi.spyOn(service, 'retrievalTelemetry');
      const before = persisted();
      expectRejection(await save('repo:new'), 'project_not_found');
      expectRejection(await save('repo:new', { ...direct, project_intent: 'foreign' }), 'project_not_found');
      expect(persisted()).toEqual(before);
      expect(telemetry).not.toHaveBeenCalled();
      expect(await save('repo:new', { ...direct, project_intent: 'create' })).toMatchObject({
        structuredContent: { data: { sessionId: expect.any(String), memory: { id: expect.any(String) } } },
      });
      expect(service.listProjects().map(({ key }) => key)).toEqual(['repo:new']);
      expect(persisted().counts).toEqual({ projects: 1, sessions: 1, evidence: 1, memories: 1, observations: 0 });
      expect(await save('repo:new')).not.toHaveProperty('isError', true);
    });
  });

  it('does not write or finalize a generic connection with only a rejected save', async () => {
    await withClient(async ({ client, server, save, persisted }) => {
      const before = persisted();
      expectRejection(await save('repo:new'), 'project_not_found');
      await client.close();
      await server.close();
      expect(persisted()).toEqual(before);
    });
  });

  it('continues to admit registered projects on an unpinned server', async () => {
    await withClient(async ({ service, save }) => {
      const seed = service.save({ project: { key: 'repo:registered', name: 'Registered' }, evidence: direct.evidence });
      expect(await save('repo:registered')).toMatchObject({ structuredContent: { data: { projectId: seed.projectId } } });
    });
  });

  it('requires foreign intent for a registered foreign project and keeps the launch pin immutable', async () => {
    vi.stubEnv(pinEnv, 'repo:local');
    await withClient(async ({ service, save, persisted }) => {
      const telemetry = vi.spyOn(service, 'retrievalTelemetry');
      const local = service.save({ project: { key: 'repo:local', name: 'Local' }, evidence: direct.evidence });
      const foreign = service.save({ project: { key: 'repo:foreign', name: 'Foreign' }, evidence: direct.evidence });
      vi.stubEnv(pinEnv, 'repo:foreign');
      const before = persisted();
      expectRejection(await save('repo:foreign'), 'project_mismatch');
      expectRejection(await save('repo:foreign', { ...direct, project_intent: 'create' }), 'project_mismatch');
      // A caller-supplied pin is an unknown field: rejected by name, never silently dropped.
      expect(await save('repo:foreign', { ...direct, workspace_project_key: 'repo:foreign' })).toMatchObject({ isError: true, structuredContent: {
        schema: 'thoth-mem.mcp.error', error: { code: 'invalid_request', message: 'request: unknown field "workspace_project_key"', retryable: false },
      } });
      expect(persisted()).toEqual(before);
      expect(telemetry).not.toHaveBeenCalled();
      expect(await save('repo:local')).toMatchObject({ structuredContent: { data: { projectId: local.projectId } } });
      expect(await save('repo:foreign', { ...direct, project_intent: 'foreign' })).toMatchObject({
        structuredContent: { data: { projectId: foreign.projectId, memory: { id: expect.any(String) } } },
      });
    });
  });

  it('admits the canonical project through a pinned clone binding and then a merge', async () => {
    vi.stubEnv(pinEnv, 'git:clone');
    await withClient(async ({ service, save }) => {
      const fingerprints = { remote: 'example.test/team/project', rootCommits: ['root'] };
      const enroll = (key: string) => service.lifecycle({ operation: 'enroll', project: { key, name: key, fingerprints },
        harness: 'pi', rootSessionKey: key, eventKey: 'start',
      }, true);
      const canonical = enroll('git:canonical');
      expect(enroll('git:clone').projectId).toBe(canonical.projectId);
      expect(await save('git:canonical')).toMatchObject({ structuredContent: { data: { projectId: canonical.projectId } } });
      const merged = service.save({ project: { key: 'git:merged', name: 'Merged' }, evidence: direct.evidence });
      service.mergeProjects({ from: 'git:canonical', into: 'git:merged' });
      expect(await save('git:merged')).toMatchObject({ structuredContent: { data: { projectId: merged.projectId } } });
    });
  });

  it.each([
    { observation: { kind: 'fact', scope: 'project', title: 'Fact', claim: 'Verified claim.', proposed_memory: direct.memory,
      support_ids: ['absent-support'], generator: { kind: 'root_agent', name: 'test' } } },
    { observation_review: { observation_id: 'absent-candidate', verdict: 'accepted', basis: 'root_user_confirmed',
      policy: { id: 'policy', version: '1' }, reason: 'Confirmed.', support_ids: ['absent-support'] } },
    { observation_promotion: { observation_id: 'absent-candidate' } },
  ])('applies admission before resolving observation support or candidates (%j)', async (branch) => {
    vi.stubEnv(pinEnv, 'repo:local');
    await withClient(async ({ service, save, persisted }) => {
      service.save({ project: { key: 'repo:foreign', name: 'Foreign' }, evidence: direct.evidence });
      const before = persisted();
      const args = { ...branch, event_key: 'test', root_session_key: 'verified-root', harness: 'pi' };
      expectRejection(await save('repo:unknown', args), 'project_not_found');
      expectRejection(await save('repo:foreign', args), 'project_mismatch');
      expect(persisted()).toEqual(before);
    });
  });
});

describe('workspace pin startup validation', () => {
  it.each(['', '   ', ' repo:workspace', 'repo:workspace ', 'repo:a\nb', 'repo:a\u0085b', 'repo:a\u2028b', '🧭'.repeat(4097)])('fails startup before opening storage (case %#)', (invalidPin) => {
    vi.stubEnv(pinEnv, invalidPin);
    const root = mkdtempSync(join(tmpdir(), 'thoth-invalid-project-pin-'));
    const dataDir = join(root, 'data');
    try {
      expect(() => createServer({ dataDir }).service.close()).toThrow('Invalid THOTH_MEM_WORKSPACE_PROJECT_KEY');
      expect(existsSync(dataDir)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
