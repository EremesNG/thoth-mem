import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import type { ProjectIdentityInput, ReviewObservationInput, SubmitObservationInput } from '../../src/memory-core/contracts.js';
import { MemoryService } from '../../src/memory-core/service.js';

const target = { key: 'path:/target', name: 'Target' };
const workspace = { key: 'path:/workspace', name: 'Workspace' };
const unregisteredGit = { key: 'git:unregistered', name: 'New Git project' };
const adoptionInput = { ...unregisteredGit, aliases: [target.key] };
const createPolicy = { intent: 'create', workspaceProjectKey: workspace.key } as const;
const session = { harness: 'pi' as const, rootSessionKey: 'save-session' };
const evidence = { kind: 'explicit_save' as const, content: 'Evidence for the project decision.' };
const memory = { kind: 'decision' as const, title: 'Project decision', content: 'Use project-scoped evidence.' };
const saveInput = { project: target, session, evidence, memory, eventKey: 'guarded-save' };

function withLedger(run: (service: MemoryService, snapshot: () => unknown) => void) {
  const root = mkdtempSync(join(tmpdir(), 'thoth-save-admission-'));
  const databasePath = join(root, 'memory.sqlite');
  try {
    const service = new MemoryService({ databasePath });
    try {
      const reader = new Database(databasePath, { readonly: true });
      try {
        const tables = ['projects', 'project_aliases', 'project_key_bindings', 'sessions', 'session_events',
          'evidence', 'memories', 'observations', 'memory_fts', 'save_receipts', 'observation_receipts'];
        run(service, () => ({
          version: reader.pragma('data_version', { simple: true }),
          counts: tables.map((table) => reader.prepare(`SELECT count(*) FROM ${table}`).pluck().get()),
        }));
      } finally { reader.close(); }
    } finally { service.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function enroll(service: MemoryService, project: ProjectIdentityInput) {
  return service.lifecycle({ operation: 'enroll', project, harness: 'pi', rootSessionKey: 'enroll-session', eventKey: 'enroll' }, true);
}

const matrix = [
  { state: 'unregistered without pin', targetRegistered: false, workspaceProjectKey: undefined, outcomes: ['project_not_found', 'admit', 'project_not_found'] },
  { state: 'unregistered with same (unregistered) pin', targetRegistered: false, workspaceProjectKey: target.key, outcomes: ['project_not_found', 'admit', 'project_not_found'] },
  { state: 'unregistered with different registered pin', targetRegistered: false, workspaceProjectKey: workspace.key, outcomes: ['project_not_found', 'admit', 'project_not_found'] },
  { state: 'registered without pin', targetRegistered: true, workspaceProjectKey: undefined, outcomes: ['admit', 'admit', 'admit'] },
  { state: 'registered with matching pin', targetRegistered: true, workspaceProjectKey: target.key, outcomes: ['admit', 'admit', 'admit'] },
  { state: 'registered with different registered pin', targetRegistered: true, workspaceProjectKey: workspace.key, outcomes: ['project_mismatch', 'project_mismatch', 'admit'] },
  { state: 'registered with unregistered pin', targetRegistered: true, workspaceProjectKey: 'path:/unknown', outcomes: ['project_mismatch', 'project_mismatch', 'admit'] },
] as const;
const intents = [undefined, 'create', 'foreign'] as const;
const cases = matrix.flatMap(({ outcomes, ...row }) => intents.map((intent, index) => ({
  ...row, intentLabel: intent ?? 'absent', policy: { intent, workspaceProjectKey: row.workspaceProjectKey }, expected: outcomes[index],
})));

function registerProjects(service: MemoryService, testCase: (typeof cases)[number]) {
  if (testCase.workspaceProjectKey === workspace.key) enroll(service, workspace);
  return testCase.targetRegistered ? enroll(service, target).projectId : undefined;
}

function expectRejection(call: () => unknown, snapshot: () => unknown, code: string) {
  const before = snapshot();
  expect(call).toThrow(expect.objectContaining({ code }));
  expect(snapshot()).toEqual(before);
}

describe('direct save project admission', () => {
  it.each(cases)('$state with $intentLabel intent: $expected', (testCase) => withLedger((service, snapshot) => {
    const registeredId = registerProjects(service, testCase);
    const save = () => service.save(saveInput, testCase.policy);
    if (testCase.expected !== 'admit') {
      expectRejection(save, snapshot, testCase.expected);
      return;
    }
    const saved = save();
    expect(saved).toMatchObject({ duplicate: false, memory: { title: memory.title } });
    expect(service.listProjects()).toContainEqual(expect.objectContaining({ key: target.key, id: saved.projectId }));
    if (registeredId !== undefined) expect(saved.projectId).toBe(registeredId);
    expect(service.recall({ projectKey: target.key, query: memory.title }).items[0]?.id).toBe(saved.memory!.id);
  }));

  it('rejects alias adoption with create intent without renaming or writing into the path project', () => withLedger((service, snapshot) => {
    enroll(service, workspace);
    enroll(service, target);
    const projects = service.listProjects();

    expectRejection(() => service.save({ ...saveInput, project: adoptionInput }, createPolicy), snapshot, 'invalid_request');
    expect(service.listProjects()).toEqual(projects);
  }));

  it.each([
    { field: 'fingerprints', extra: { fingerprints: { remote: 'host.test/owner/repo', rootCommits: ['origin-root'] } } },
    { field: 'rootHint', extra: { rootHint: '/target' } },
  ])('rejects $field in a guarded save even without a workspace pin', ({ extra }) => withLedger((service, snapshot) => {
    const project = { ...unregisteredGit, ...extra };
    expectRejection(() => service.save({ ...saveInput, project }, { intent: 'create' }), snapshot, 'invalid_request');
  }));

  it('still creates a project when called without a policy', () => withLedger((service) => {
    const saved = service.save(saveInput);
    expect(service.listProjects()).toContainEqual(expect.objectContaining({ key: target.key, id: saved.projectId }));
  }));
});

describe('canonical project admission', () => {
  function expectSameProject(service: MemoryService, { key, name }: ProjectIdentityInput, canonicalId: string, equivalentKey: string) {
    for (const [project, workspaceProjectKey] of [
      [{ key: equivalentKey, name }, key],
      [{ key, name }, equivalentKey],
    ] as const) {
      expect(service.save({ project, evidence }, { workspaceProjectKey }).projectId).toBe(canonicalId);
    }
  }

  it('matches path aliases and fingerprint-bound clone keys in both directions', () => withLedger((service) => {
    const fingerprints = { remote: 'host.test/owner/repo', rootCommits: ['origin-root'] };
    const canonical = { key: 'git:canonical', name: 'Canonical', aliases: ['path:/canonical'], fingerprints };
    const clone = { key: 'git:clone', name: 'Clone', aliases: ['path:/clone'] };
    const { projectId } = enroll(service, canonical);
    // The clone alias initially belongs to its own empty row, then follows the fingerprint binding.
    expect(enroll(service, clone).projectId).not.toBe(projectId);
    expect(enroll(service, { ...clone, fingerprints }).projectId).toBe(projectId);
    for (const key of [canonical.aliases[0]!, clone.key, clone.aliases[0]!]) {
      expectSameProject(service, canonical, projectId, key);
    }
  }));

  it('matches a merged project and the final canonical project in both directions', () => withLedger((service) => {
    const intermediate = { key: 'path:/intermediate', name: 'Intermediate' };
    enroll(service, target);
    enroll(service, intermediate);
    const { projectId } = enroll(service, workspace);
    service.mergeProjects({ from: target.key, into: intermediate.key });
    service.mergeProjects({ from: intermediate.key, into: workspace.key });
    expectSameProject(service, workspace, projectId, target.key);
  }));
});

function candidateInput(supportId: string): SubmitObservationInput {
  return {
    project: target, session, eventKey: 'candidate',
    observation: {
      kind: 'decision', scope: 'project', title: memory.title, claim: memory.content, proposedMemory: memory,
      supportIds: [supportId], generator: { kind: 'root_agent', name: 'pi' },
    },
  };
}

function reviewInput(observationId: string, supportId: string): ReviewObservationInput {
  return {
    project: target, session, eventKey: 'review',
    review: {
      observationId, supportIds: [supportId], verdict: 'accepted', basis: 'root_user_confirmed',
      policy: { id: 'root', version: '1' }, reason: 'The user confirmed the project decision.',
    },
  };
}

function saveSupport(service: MemoryService) {
  return service.save({ project: target, session, evidence: { kind: 'root_prompt', content: 'Save this project decision.' } }).evidence.id;
}

const rejects = cases.filter(({ expected }) => expected !== 'admit');

describe.each(['submitObservation', 'reviewObservation', 'promoteObservation'] as const)('%s project admission', (operation) => {
  it('rejects alias adoption with create intent without renaming or writing into the path project', () => withLedger((service, snapshot) => {
    enroll(service, workspace);
    const supportId = saveSupport(service);
    const candidate = candidateInput(supportId);
    function prepareWrite() {
      if (operation === 'submitObservation') return () => service.submitObservation({ ...candidate, project: adoptionInput }, createPolicy);
      const { observation } = service.submitObservation(candidate);
      const review = reviewInput(observation.id, supportId);
      if (operation === 'reviewObservation') return () => service.reviewObservation({ ...review, project: adoptionInput }, createPolicy);
      service.reviewObservation(review);
      return () => service.promoteObservation({ project: adoptionInput, session, eventKey: 'promote', observationId: observation.id }, createPolicy);
    }
    const attempt = prepareWrite();
    const projects = service.listProjects();

    expectRejection(attempt, snapshot, 'invalid_request');
    expect(service.listProjects()).toEqual(projects);
  }));

  it.each(rejects)('rejects $state with $intentLabel intent: $expected', (testCase) => withLedger((service, snapshot) => {
    registerProjects(service, testCase);
    // For a registered project the operation could otherwise succeed. Unregistered projects cannot have same-project support.
    const supportId = testCase.targetRegistered ? saveSupport(service) : 'missing-support';
    const candidate = candidateInput(supportId);
    const { policy } = testCase;
    if (operation === 'submitObservation') {
      expectRejection(() => service.submitObservation(candidate, policy), snapshot, testCase.expected);
      return;
    }
    const observationId = testCase.targetRegistered ? service.submitObservation(candidate).observation.id : 'missing-candidate';
    const review = reviewInput(observationId, supportId);
    if (operation === 'reviewObservation') {
      expectRejection(() => service.reviewObservation(review, policy), snapshot, testCase.expected);
      return;
    }
    if (testCase.targetRegistered) service.reviewObservation(review);
    expectRejection(() => service.promoteObservation({ project: target, session, eventKey: 'promote', observationId }, policy), snapshot, testCase.expected);
  }));
});

it.each([
  { label: 'foreign intent', policy: { intent: 'foreign', workspaceProjectKey: workspace.key } },
  { label: 'no policy', policy: undefined },
] as const)('admits a complete observation pipeline with $label', ({ policy }) => withLedger((service) => {
  enroll(service, workspace);
  const supportId = saveSupport(service);
  const { observation, projectId } = service.submitObservation(candidateInput(supportId), policy);
  expect(service.reviewObservation(reviewInput(observation.id, supportId), policy).observation.state).toBe('accepted');
  expect(service.promoteObservation({ project: target, session, eventKey: 'promote', observationId: observation.id }, policy))
    .toMatchObject({ projectId, observation: { state: 'promoted' }, memory });
}));
