import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { recoveryWithProvenance } from '../../src/integration/recovery.js';
import { MemoryService } from '../../src/memory-core/service.js';

const from = { key: 'git:merge-source', name: 'Merge Source', aliases: ['path:/source'] };
const into = { key: 'git:merge-target', name: 'Merge Target' };
const control = { key: 'path:/unrelated', name: 'Unrelated' };
const session = { harness: 'pi' as const, rootSessionKey: 'root' };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'thoth-merge-ledger-'));
  roots.push(root);
  const databasePath = join(root, 'memory.sqlite');
  const service = new MemoryService({ databasePath });
  const merge = () => service.mergeProjects({ from: from.key, into: into.key });
  const inspect = (check: (database: Database.Database) => void) => {
    const database = new Database(databasePath, { readonly: true });
    try { check(database); } finally { database.close(); }
  };
  // Include the WAL (committed bytes may still be there), not SQLite's transient shared memory.
  const snapshotFiles = () => readdirSync(root).filter((name) => !name.endsWith('-shm'))
    .map((name) => [name, readFileSync(join(root, name))] as const);
  return { service, merge, inspect, snapshotFiles };
}

const evidence = (content: string) => ({ kind: 'explicit_save' as const, content });
const decision = (content: string) => ({ kind: 'decision' as const, title: content, content, topicKey: 'group-topic' });

describe('merged project writes and replays', () => {
  it.each(['missing', 'stale'] as const)('preserves interrupted recovery with a %s source summary', (summaryState) => {
    const baseline = fixture();
    const merged = fixture();
    const prompt = 'Verify that native recovery preserves the interrupted session objective after a project merge.';
    const capture = { ...session, project: from, operation: 'capture_root' as const, eventKey: 'latest-prompt', content: prompt };
    const recover = { harness: session.harness, rootSessionKey: 'next-root', operation: 'recover' as const, eventKey: 'recover' };
    const seed = (service: MemoryService) => {
      service.lifecycle({ ...session, project: into, operation: 'enroll', eventKey: 'enroll' });
      service.lifecycle({ ...capture, project: control, content: 'The unrelated project has its own recoverable session objective.' });
      let prior: string | null = null;
      if (summaryState === 'stale') {
        service.lifecycle({ ...capture, eventKey: 'first-prompt', content: 'Begin work on the interrupted session before capturing its updated objective.' });
        prior = service.lifecycle({ ...session, project: from, operation: 'finalize', eventKey: 'finalize' }).summaryId;
        expect(prior).not.toBeNull();
      }
      return { prior, captured: service.lifecycle(capture) };
    };
    try {
      seed(baseline.service);
      const withoutMerge = baseline.service.lifecycle({ ...recover, project: from }).recovery!;
      expect(withoutMerge.selectedSummaryIds).toHaveLength(1);
      expect(withoutMerge.context).toContain(prompt);

      const { prior, captured } = seed(merged.service);
      const before = merged.snapshotFiles();
      const preview = merged.service.mergeProjects({ from: from.key, into: into.key, dryRun: true });
      expect(merged.snapshotFiles()).toEqual(before);
      const report = merged.merge();
      const [current] = merged.service.projectSummaries({ projectKey: into.key }).items;
      const result = merged.service.lifecycle({ ...recover, project: into });
      expect(result.recovery!.selectedRecordIds).toHaveLength(withoutMerge.selectedRecordIds.length);
      expect(result.recovery!.context).toContain(prompt);
      expect(recoveryWithProvenance(result, recover.rootSessionKey, into, recover.harness)).toMatchObject({ source: 'verified' });

      expect(preview).toMatchObject({ derivedSummaries: 1 });
      expect(report).toMatchObject({ derivedSummaries: 1 });
      expect(current).toMatchObject({
        id: result.recovery!.selectedSummaryIds[0], projectId: captured.projectId, sessionId: captured.sessionId,
        coverage: { toSequence: captured.event!.sequence }, status: 'current', supersedesId: prior,
      });
      expect(current!.claims).toContainEqual(expect.objectContaining({ kind: 'objective', content: prompt, supportIds: [captured.evidenceId] }));
      expect(merged.service.projectSummaries({ projectKey: control.key, history: true }).items).toEqual([]);
    } finally { baseline.service.close(); merged.service.close(); }
  });

  it('retargets bound keys and preserves alias ownership through a subsequent group merge', () => {
    const { service, merge, inspect } = fixture();
    const clone = { key: 'git:bound-clone', name: 'Bound Clone', aliases: ['path:/bound-clone'] };
    const fingerprints = { remote: 'host.test/owner/repo', rootCommits: ['root'] };
    const enroll = (project: typeof from & { fingerprints?: typeof fingerprints }) =>
      service.lifecycle({ ...session, operation: 'enroll', eventKey: 'enroll', project }, true);
    try {
      enroll(clone); // Its path alias is attached to the empty identity before fingerprint binding.
      const source = service.save({ project: from, evidence: evidence('source'), memory: decision('source') });
      enroll({ ...from, fingerprints });
      expect(enroll({ ...clone, fingerprints }).projectId).toBe(source.projectId);
      const target = service.save({ project: into, evidence: evidence('target') });
      merge();
      expect(() => service.mergeProjects({ from: into.key, into: clone.aliases[0]!, dryRun: true })).toThrow(/already-merged/i);
      inspect((database) => {
        expect(database.prepare('SELECT project_id,binding_kind FROM project_key_bindings WHERE binding_key=?').get(clone.key))
          .toEqual({ project_id: target.projectId, binding_kind: 'merge' });
      });
      const final = service.save({ project: control, evidence: evidence('final') });
      const report = service.mergeProjects({ from: into.key, into: control.key });
      expect(report.from.counts).toMatchObject({ memories: 1, evidence: 2 });
      expect(enroll(clone).projectId).toBe(final.projectId);
      for (const projectKey of [from.key, from.aliases[0]!, clone.key, clone.aliases[0]!, into.key, control.key]) {
        expect(service.recall({ projectKey, query: 'group-topic' }).items.map(({ id }) => id)).toEqual([source.memory!.id]);
      }
    } finally { service.close(); }
  });
  it('replays lifecycle receipts by the full identity and opens a canonical session when the root resumes', () => {
    const { service, merge, inspect } = fixture();
    const capture = { ...session, project: from, eventKey: 'prompt', operation: 'capture_root' as const, content: 'Start from a verified root prompt.' };
    const ambiguous = { ...capture, eventKey: 'ambiguous', rootSessionKey: 'other-root' };
    try {
      const prior = service.lifecycle(capture);
      service.lifecycle(ambiguous);
      const target = service.lifecycle({ ...ambiguous, project: into });
      const sourceMemory = service.save({ project: from, evidence: evidence('source memory'), memory: decision('source memory') }).memory!;
      merge();
      inspect((database) => {
        const version = () => database.pragma('data_version', { simple: true });
        expect(service.lifecycle({ ...capture, project: into })).toMatchObject({
          duplicate: true, projectId: prior.projectId, sessionId: prior.sessionId, evidenceId: prior.evidenceId,
        });
        const before = version();
        expect(() => service.lifecycle({ ...ambiguous, project: into })).toThrow(/ambiguous/i);
        expect(() => service.lifecycle({ ...capture, project: into, content: 'A different payload.' })).toThrow(/different content/i);
        expect(version()).toBe(before);
      });
      const resumed = service.lifecycle({ ...capture, operation: 'recover', eventKey: 'resumed', content: '' });
      expect(resumed).toMatchObject({ projectId: target.projectId, projectKey: from.key, recovery: { selectedMemoryIds: [sourceMemory.id] } });
      expect(resumed.sessionId).not.toBe(prior.sessionId);
      expect(recoveryWithProvenance(resumed, session.rootSessionKey, from, session.harness)).toMatchObject({ source: 'verified' });
      inspect((database) => expect(database.prepare('SELECT project_id FROM sessions WHERE id=?').pluck().get(resumed.sessionId)).toBe(target.projectId));
      const checkpoint = service.lifecycle({ ...capture, operation: 'checkpoint_pre_compact', content: 'A new operation with the same key.' });
      expect(checkpoint).toMatchObject({ duplicate: false, projectId: target.projectId, sessionId: resumed.sessionId, event: { sequence: 1 } });
      expect(checkpoint.evidenceId).not.toBe(prior.evidenceId);
    } finally { service.close(); }
  });

  it('returns original observation receipt IDs while a new target promotion supersedes the group winner', () => {
    const { service, merge, inspect } = fixture();
    function accept(project: typeof into, key: string) {
      const confirmation = service.save({ project, session, evidence: { kind: 'root_prompt', content: 'Persist this decision.' } });
      const submission = {
        project, session, eventKey: key, observation: {
          kind: 'decision' as const, scope: 'project' as const, title: project.name, claim: project.name,
          proposedMemory: decision(project.name), supportIds: [confirmation.evidence.id],
          generator: { kind: 'root_agent' as const, name: 'pi' },
        },
      };
      const candidate = service.submitObservation(submission);
      const reviewInput = {
        project, session, eventKey: key, review: {
          observationId: candidate.observation.id, verdict: 'accepted' as const, basis: 'root_user_confirmed' as const,
          policy: { id: 'root', version: '1' }, reason: 'Explicitly confirmed.', supportIds: [confirmation.evidence.id],
        },
      };
      const review = service.reviewObservation(reviewInput);
      return { submission, candidate, reviewInput, review, promotionInput: { project, session, eventKey: key, observationId: candidate.observation.id } };
    }
    try {
      const original = accept(from, 'source-event');
      const target = accept(into, 'target-event');
      const unrelated = accept(control, 'source-event');
      const promoted = service.promoteObservation(original.promotionInput);
      merge();
      const queued = service.listObservations({ projectKey: into.key }).items.map(({ id }) => id);
      expect(queued).toHaveLength(2);
      expect(queued).toEqual(expect.arrayContaining([original.candidate.observation.id, target.candidate.observation.id]));
      expect(queued).not.toContain(unrelated.candidate.observation.id);
      expect(service.submitObservation({ ...original.submission, project: into })).toMatchObject({
        duplicate: true, sessionId: original.candidate.sessionId, observation: { id: original.candidate.observation.id },
      });
      expect(service.reviewObservation({ ...original.reviewInput, project: into })).toMatchObject({
        duplicate: true, evidence: { id: original.review.evidence.id }, sessionId: original.review.sessionId,
      });
      expect(service.promoteObservation({ ...original.promotionInput, project: into })).toMatchObject({
        duplicate: true, memory: { id: promoted.memory.id }, sessionId: promoted.sessionId,
      });
      inspect((database) => {
        const before = database.pragma('data_version', { simple: true });
        expect(() => service.promoteObservation({ ...original.promotionInput, project: into, session: { ...session, rootSessionKey: 'wrong' } })).toThrow(/session identity/i);
        expect(database.pragma('data_version', { simple: true })).toBe(before);
      });
      const next = service.promoteObservation(target.promotionInput);
      expect(next.memory).toMatchObject({ projectId: target.candidate.projectId, supersedesId: promoted.memory.id });
      expect(service.recall({ projectKey: into.key, query: 'group-topic' }).items.map(({ id }) => id)).toEqual([next.memory.id]);
      expect(service.get({ id: promoted.memory.id }).record).toMatchObject({ projectId: original.candidate.projectId, status: 'superseded' });
    } finally { service.close(); }
  });
  it('identifies the source-owned topic winner without exposing an unrelated project ID or persisting rejected evidence', () => {
    const { service, merge, inspect } = fixture();
    try {
      const source = service.save({ project: from, evidence: evidence('source'), memory: decision('source') });
      const target = service.save({ project: into, evidence: evidence('target') });
      const other = service.save({ project: control, evidence: evidence('unrelated'), memory: decision('unrelated') });
      merge();
      const rejected = { project: into, evidence: evidence('rejected'), memory: { ...decision('rejected'), supersedesId: other.memory!.id } };
      expect(() => service.save(rejected)).toThrow(new Error(
        `Supersedes ID must name the current project-group topic winner ${source.memory!.id}; read it with mem_get before superseding.`,
      ));
      inspect((database) => {
        expect(database.prepare('SELECT id FROM evidence WHERE content=?').get(rejected.evidence.content)).toBeUndefined();
      });
      const next = service.save({ project: into, evidence: evidence('canonical'), memory: decision('canonical') });
      expect(next.memory).toMatchObject({ projectId: target.projectId, supersedesId: source.memory!.id });
      expect(service.get({ id: source.memory!.id }).record).toMatchObject({ projectId: source.projectId, status: 'superseded' });
      expect(service.get({ id: other.memory!.id }).record).toMatchObject({ status: 'current' });
      expect(service.recall({ projectKey: from.key, query: 'group-topic' }).items.map(({ id }) => id)).toEqual([next.memory!.id]);
    } finally { service.close(); }
  });

  it('keeps the supersession error generic when the project group has no current topic winner', () => {
    const { service, merge } = fixture();
    try {
      const prior = service.save({ project: from, evidence: evidence('source'), memory: decision('source') });
      service.retract({ id: prior.memory!.id, evidence: evidence('retraction') });
      service.save({ project: into, evidence: evidence('target') });
      const other = service.save({ project: control, evidence: evidence('unrelated'), memory: decision('unrelated') });
      merge();
      for (const supersedesId of ['missing', prior.memory!.id, other.memory!.id]) {
        expect(() => service.save({ project: into, evidence: evidence('rejected'), memory: { ...decision('rejected'), supersedesId } }))
          .toThrow(new Error('Superseded memory is not current in this project group'));
      }
    } finally { service.close(); }
  });

  it('replays the single original save and rolls back ambiguous, wrong-session, and changed-payload retries', () => {
    const { service, merge, inspect } = fixture();
    const unique = { project: from, session: { ...session, rootSessionKey: 'root-é' }, eventKey: 'unique', evidence: evidence('original'), memory: decision('original') };
    const repeated = { project: from, session, eventKey: 'same-event', evidence: evidence('same payload') };
    try {
      const first = service.save(unique);
      service.save(repeated);
      service.save({ ...repeated, project: into });
      service.save({ ...unique, project: control });
      merge();
      inspect((database) => {
        const version = () => database.pragma('data_version', { simple: true });
        const sessions = () => database.prepare('SELECT * FROM sessions ORDER BY id').all();
        const before = sessions();
        expect(service.save({ ...unique, project: into })).toMatchObject({
          duplicate: true, projectId: first.projectId, sessionId: first.sessionId, evidence: { id: first.evidence.id },
          memory: { id: first.memory!.id }, event: { sequence: first.event!.sequence, sessionId: first.sessionId },
        });
        expect(sessions()).toEqual(before);
        const afterReplay = version();
        expect(() => service.save({ ...repeated, project: into })).toThrow(/ambiguous/i);
        expect(() => service.save({ ...unique, project: into, session: { ...session, rootSessionKey: 'wrong' } })).toThrow(/session identity/i);
        expect(() => service.save({ ...unique, project: into, session: { ...session, rootSessionKey: 'root-e\u0301' } })).toThrow(/session identity/i);
        expect(() => service.save({ ...unique, project: into, evidence: evidence('changed') })).toThrow(/different payload/i);
        expect(version()).toBe(afterReplay);
      });
    } finally { service.close(); }
  });
});
