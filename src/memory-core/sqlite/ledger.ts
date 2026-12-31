import { createHash } from 'node:crypto';

import type Database from 'better-sqlite3';

import {
  ProjectAdmissionError,
  type EvidenceRecord,
  type MemoryRecord,
  type ProjectAdmissionPolicy,
  type ProjectIdentityInput,
  type SessionEventInput,
  type SessionEventRecord,
  type SessionIdentityInput,
} from '../contracts.js';

export function hashContent(value: string): string { return createHash('sha256').update(value.normalize('NFC')).digest('hex'); }
export function stableUuid(value: string): string { const hex = hashContent(value); return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`; }
export function now(): string { return new Date().toISOString(); }

export interface StoredProjectIdentity { id: string; key: string; name: string }

const PROHIBITED_PROJECT_IDENTITY_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}]/u;

function projectKeyBinding(database: Database.Database, key: string): { project_id: string; binding_kind: 'fingerprint' | 'merge' } | undefined {
  return database.prepare<[string], { project_id: string; binding_kind: 'fingerprint' | 'merge' }>(
    'SELECT project_id,binding_kind FROM project_key_bindings WHERE binding_key=?',
  ).get(key);
}

function keyBinding(database: Database.Database, key: string): string | undefined {
  return projectKeyBinding(database, key)?.project_id;
}

function projectByAlias(database: Database.Database, key: string): StoredProjectIdentity | undefined {
  return database.prepare(`
    SELECT p.id,p.identity_key AS key,p.display_name AS name
    FROM project_aliases a JOIN projects p ON p.id=a.project_id
    WHERE a.alias_key=?
  `).get(key) as StoredProjectIdentity | undefined;
}

function projectByKey(database: Database.Database, key: string): StoredProjectIdentity | undefined {
  return database.prepare('SELECT id,identity_key AS key,display_name AS name FROM projects WHERE identity_key=?').get(key) as StoredProjectIdentity | undefined;
}

export function canonicalProjectId(database: Database.Database, id: string): string {
  const mergeTarget = database.prepare('SELECT target_project_id FROM project_merges WHERE source_project_id=?');
  const seen = new Set<string>();
  while (!seen.has(id)) {
    seen.add(id);
    const merge = mergeTarget.get(id) as { target_project_id: string } | undefined;
    if (!merge) return id;
    id = merge.target_project_id;
  }
  throw new Error('Project merge cycle detected');
}

function canonicalAliasOwner(database: Database.Database, project: StoredProjectIdentity): string {
  // An alias may still belong to the empty row shadowed by an exact Git binding.
  return canonicalProjectId(database, keyBinding(database, project.key) ?? project.id);
}

export function resolveProjectIdentityKey(database: Database.Database, key: string): StoredProjectIdentity | undefined {
  const binding = keyBinding(database, key);
  if (binding) return projectIdentityFromId(database, canonicalProjectId(database, binding));
  const alias = projectByAlias(database, key);
  const project = alias ?? projectByKey(database, key);
  if (!project) return undefined;
  const id = alias ? canonicalAliasOwner(database, alias) : canonicalProjectId(database, project.id);
  return id === project.id ? project : projectIdentityFromId(database, id);
}

function requireProjectAdmission(database: Database.Database, key: string, { intent, workspaceProjectKey }: ProjectAdmissionPolicy): void {
  const target = resolveProjectIdentityKey(database, key);
  if (!target) {
    if (intent !== 'create') throw new ProjectAdmissionError('project_not_found');
    return;
  }
  if (workspaceProjectKey === undefined || intent === 'foreign') return;
  if (resolveProjectIdentityKey(database, workspaceProjectKey)?.id !== target.id) {
    throw new ProjectAdmissionError('project_mismatch');
  }
}

/** Call inside the save's immediate transaction so admission and destination share a write lock. */
export function ensureSaveProject(database: Database.Database, input: ProjectIdentityInput, policy?: ProjectAdmissionPolicy): string {
  if (policy === undefined) return ensureProject(database, input);
  if ('aliases' in input || 'fingerprints' in input || 'rootHint' in input) {
    throw new ProjectAdmissionError('invalid_request');
  }
  // Use only the checked key and display name, never adoption metadata, to resolve the write destination.
  const project = { key: input.key, name: input.name };
  requireProjectAdmission(database, project.key, policy);
  return ensureProject(database, project);
}

/** Unlike a dispatch key, a merge selector cannot name an already merged member. */
export function resolveProjectMergeSelector(database: Database.Database, selector: string): StoredProjectIdentity {
  let binding = projectKeyBinding(database, selector);
  const alias = binding ? undefined : projectByAlias(database, selector);
  if (alias) binding = projectKeyBinding(database, alias.key);
  const id = binding?.project_id ?? alias?.id ?? projectByKey(database, selector)?.id;
  if (!id) throw new Error('Project selector did not match a project');
  const canonicalId = canonicalProjectId(database, id);
  if (binding?.binding_kind === 'merge' || id !== canonicalId || (alias && canonicalProjectId(database, alias.id) !== alias.id)) {
    throw new Error('Project selector names an already-merged project');
  }
  return projectIdentityFromId(database, id);
}

export function projectIdentityFromId(database: Database.Database, id: string): StoredProjectIdentity {
  const project = database.prepare('SELECT id,identity_key AS key,display_name AS name FROM projects WHERE id=?').get(id) as StoredProjectIdentity | undefined;
  if (!project) throw new Error('project_key must identify an existing project; send the exact verified project_key');
  return project;
}

function canonicalAliases(input: ProjectIdentityInput): string[] {
  const aliases = [...new Set(input.aliases ?? [])];
  if (aliases.some((alias) => !alias.startsWith('path:') || !alias.trim() || Array.from(alias).length > 4096 || PROHIBITED_PROJECT_IDENTITY_CHARACTERS.test(alias))) {
    throw new Error('Project path alias is invalid');
  }
  return aliases;
}

function bindAliases(database: Database.Database, projectId: string, aliases: string[], at: string): void {
  for (const alias of aliases) {
    const existing = projectByAlias(database, alias);
    if (existing && existing.id !== projectId && canonicalAliasOwner(database, existing) !== projectId) throw new Error('Project alias is already bound to another project');
    if (existing) database.prepare('UPDATE project_aliases SET last_seen_at=? WHERE alias_key=?').run(at, alias);
    else database.prepare("INSERT INTO project_aliases(alias_key,project_id,alias_kind,first_seen_at,last_seen_at) VALUES(?,?,'path',?,?)").run(alias, projectId, at, at);
  }
}

/** Check both namespaces: ordinary dispatch resolution can hide the exact path-key owner. */
function assertPathSelectorOwners(database: Database.Database, projectId: string, aliases: string[]): void {
  for (const alias of aliases) {
    const bound = projectByAlias(database, alias);
    const exact = projectByKey(database, alias);
    if ((bound && canonicalAliasOwner(database, bound) !== projectId)
      || (exact && canonicalProjectId(database, exact.id) !== projectId)) {
      throw new Error('Project alias is already bound to another project');
    }
  }
}

/** A null result defers a path alias owned by a different Git key to fingerprint matching. */
function legacyPathProject(database: Database.Database, key: string, aliases: string[]): StoredProjectIdentity | null | undefined {
  let project: StoredProjectIdentity | undefined;
  for (const alias of aliases) {
    const bound = projectByAlias(database, alias);
    if (bound?.key.startsWith('git:') && bound.key !== key) return null;
    project ??= bound ?? projectByKey(database, alias);
  }
  return project;
}

function canBindExistingProject(database: Database.Database, id: string): boolean {
  // Explicit merges already establish identity. Never shadow their canonical owner.
  return !database.prepare(`
    SELECT 1 FROM project_merges WHERE target_project_id=?
    UNION ALL SELECT 1 FROM memories WHERE project_id=?
    UNION ALL SELECT 1 FROM evidence WHERE project_id=?
    LIMIT 1
  `).get(id, id, id);
}

export function projectGroupIds(database: Database.Database, projectId: string): string[] {
  return database.prepare(`
    WITH RECURSIVE project_group(id) AS (
      VALUES(?) UNION
      SELECT m.source_project_id FROM project_merges m JOIN project_group g ON m.target_project_id=g.id
    ) SELECT id FROM project_group
  `).pluck().all(projectId) as string[];
}

export interface ProjectMergeCandidate {
  remote: string;
  reason: 'ambiguous_remote' | 'data_holding' | 'disjoint_roots';
  projectCount: number;
  projects: Array<StoredProjectIdentity & { hasData: boolean }>;
}

const CANDIDATE_REMOTE_LIMIT = 100;
const CANDIDATE_PROJECT_LIMIT = 100;

/** Advisory only: observations in this listing never authorize a binding. */
export function listProjectMergeCandidates(database: Database.Database): ProjectMergeCandidate[] {
  type CandidateRow = StoredProjectIdentity & { remote: string; projectCount: number; hasData: 0 | 1; disjointRoots: 0 | 1 };
  const rows = database.prepare<[number, number], CandidateRow>(`
    WITH RECURSIVE project_owners(id, canonical_id) AS (
      SELECT id,id FROM projects p
      WHERE NOT EXISTS (SELECT 1 FROM project_merges m WHERE m.source_project_id=p.id)
        -- Bound keys can shadow empty project rows with stale observations.
        AND NOT EXISTS (SELECT 1 FROM project_key_bindings b WHERE b.binding_key=p.identity_key AND b.project_id<>p.id)
      UNION ALL
      SELECT m.source_project_id,o.canonical_id
      FROM project_merges m JOIN project_owners o ON m.target_project_id=o.id
    ), remote_projects AS (
      SELECT DISTINCT f.fingerprint_value AS remote, o.canonical_id
      FROM project_fingerprints f JOIN project_owners o ON o.id=f.project_id
      WHERE f.fingerprint_kind='remote'
    ), candidate_remotes AS (
      SELECT remote, count(*) AS project_count FROM remote_projects
      GROUP BY remote HAVING count(*)>1 ORDER BY remote LIMIT ?
    ), ranked_projects AS (
      SELECT c.remote,c.project_count,p.id,p.identity_key,p.display_name,
        row_number() OVER (PARTITION BY c.remote ORDER BY p.identity_key) AS rank
      FROM candidate_remotes c JOIN remote_projects r USING(remote) JOIN projects p ON p.id=r.canonical_id
    ), pair_roots AS (
      SELECT DISTINCT p.remote,p.id,f.fingerprint_value AS root
      FROM ranked_projects p JOIN project_owners o ON o.canonical_id=p.id
      JOIN project_fingerprints f ON f.project_id=o.id AND f.fingerprint_kind='root_commit'
      WHERE p.project_count=2
    ), disjoint_remotes AS (
      -- A pair contradicts only when both have roots and none are shared.
      SELECT remote FROM pair_roots GROUP BY remote HAVING count(DISTINCT id)=2
      EXCEPT
      SELECT remote FROM pair_roots GROUP BY remote,root HAVING count(*)>1
    ), data_projects AS (
      SELECT project_id FROM memories UNION SELECT project_id FROM evidence
    ), data_owners AS (
      SELECT DISTINCT o.canonical_id FROM data_projects d JOIN project_owners o ON o.id=d.project_id
    )
    SELECT p.remote,p.project_count AS projectCount,p.id,p.identity_key AS key,p.display_name AS name,
      d.canonical_id IS NOT NULL AS hasData,r.remote IS NOT NULL AS disjointRoots
    FROM ranked_projects p LEFT JOIN data_owners d ON d.canonical_id=p.id
    LEFT JOIN disjoint_remotes r ON r.remote=p.remote
    WHERE p.rank<=? ORDER BY p.remote,p.rank
  `).all(CANDIDATE_REMOTE_LIMIT, CANDIDATE_PROJECT_LIMIT);

  const groups = new Map<string, ProjectMergeCandidate>();
  for (const { remote, projectCount, key, name, id, hasData, disjointRoots } of rows) {
    let group = groups.get(remote);
    if (!group) {
      group = { remote, projectCount, reason: disjointRoots ? 'disjoint_roots' : 'ambiguous_remote', projects: [] };
      groups.set(remote, group);
    }
    group.projects.push({ key, name, id, hasData: Boolean(hasData) });
    // In larger groups there is a remote tie even after excluding the caller.
    if (projectCount === 2 && !disjointRoots && hasData) group.reason = 'data_holding';
  }
  return [...groups.values()];
}

type ProjectReadScope = { where: (column: string) => string; parameter: string };

export function projectReadScope(database: Database.Database, projectId: string): ProjectReadScope {
  return projectIdReadScope(projectGroupIds(database, projectId));
}

export function projectIdReadScope(ids: string[], exclude = false): ProjectReadScope {
  if (ids.length === 1) return { where: (column) => `${column}${exclude ? '<>' : '='}?`, parameter: ids[0]! };
  return { where: (column) => `${column} ${exclude ? 'NOT IN' : 'IN'} (SELECT value FROM json_each(?))`, parameter: JSON.stringify(ids) };
}

export function projectSessionFilter(scope: ProjectReadScope, session: Partial<SessionIdentityInput>, column = 'session_id'): { sql: string; parameters: string[] } {
  if (!session.rootSessionKey || !session.harness) return { sql: '', parameters: [] };
  return {
    sql: `AND ${column} IN (SELECT id FROM sessions WHERE ${scope.where('project_id')} AND root_session_key=? AND harness=?)`,
    parameters: [scope.parameter, session.rootSessionKey, session.harness],
  };
}

function fingerprintMatch(database: Database.Database, remote: string, roots: string[], ownId: string | undefined): string | undefined {
  // Count matching canonical projects before checking roots. Roots can veto, never break a remote tie.
  const matches = database.prepare(`
    SELECT f.project_id FROM project_fingerprints f JOIN projects p ON p.id=f.project_id
    WHERE f.fingerprint_kind='remote' AND f.fingerprint_value=?
      AND NOT EXISTS (SELECT 1 FROM project_key_bindings b WHERE b.binding_key=p.identity_key AND b.binding_kind='fingerprint' AND b.project_id<>p.id)
  `);
  let candidate: string | undefined;
  for (const observedId of matches.pluck().iterate(remote) as Iterable<string>) {
    const canonicalId = canonicalProjectId(database, observedId);
    if (canonicalId === ownId) continue;
    if (candidate && candidate !== canonicalId) return undefined;
    candidate = canonicalId;
  }
  if (!candidate || !roots.length) return candidate;

  const rootValues = database.prepare("SELECT fingerprint_value FROM project_fingerprints WHERE project_id=? AND fingerprint_kind='root_commit'").pluck();
  const requestedRoots = new Set(roots);
  let hasRoots = false;
  for (const id of projectGroupIds(database, candidate)) {
    for (const value of rootValues.iterate(id) as Iterable<string>) {
      if (requestedRoots.has(value)) return candidate;
      hasRoots = true;
    }
  }
  return hasRoots ? undefined : candidate;
}

function observeFingerprints(database: Database.Database, id: string, fingerprints: NonNullable<ProjectIdentityInput['fingerprints']>, at: string): void {
  const upsert = database.prepare(`
    INSERT INTO project_fingerprints VALUES(?,?,?,?,?)
    ON CONFLICT(project_id,fingerprint_kind,fingerprint_value) DO UPDATE SET last_seen_at=excluded.last_seen_at
  `);
  if (fingerprints.remote) upsert.run(id, 'remote', fingerprints.remote, at, at);
  for (const root of new Set(fingerprints.rootCommits)) upsert.run(id, 'root_commit', root, at, at);
}

/** An admitting caller with an open transaction must acquire its write lock before any reads. */
export function ensureProject(database: Database.Database, input: ProjectIdentityInput, fingerprintsAdmitted = false): string {
  if (!database.inTransaction) return database.transaction(() => ensureProject(database, input, fingerprintsAdmitted)).immediate();
  const key = input.key;
  if (!key.trim()) throw new Error('project_key is required; send the exact verified project_key');
  if (Array.from(key).length > 4096 || PROHIBITED_PROJECT_IDENTITY_CHARACTERS.test(key)) throw new Error('project_key must contain at most 4096 code points and no control or line-separator characters; send the exact verified project_key');
  if (!input.name.trim()) throw new Error('project_name is required; send creation/display metadata for project_key');
  const aliases = canonicalAliases(input);
  const at = now();
  const gitKey = key.startsWith('git:');
  const fingerprints = gitKey && key.length > 4 && fingerprintsAdmitted ? input.fingerprints : undefined;
  const finish = (id: string): string => {
    bindAliases(database, id, aliases, at);
    if (fingerprints) observeFingerprints(database, id, fingerprints, at);
    return id;
  };

  const binding = keyBinding(database, key);
  if (binding) return finish(canonicalProjectId(database, binding));
  const alias = projectByAlias(database, key);
  if (alias) return finish(canonicalAliasOwner(database, alias));
  const found = projectByKey(database, key);
  const canonicalId = found && canonicalProjectId(database, found.id);
  const pathProject = gitKey && !found ? legacyPathProject(database, key, aliases) : undefined;
  if (pathProject) {
    const owner = canonicalProjectId(database, pathProject.id);
    if (owner !== pathProject.id) {
      database.prepare("INSERT INTO project_key_bindings VALUES(?,?,'merge',?)").run(key, owner, at);
      return finish(owner);
    }
    database.prepare('UPDATE projects SET identity_key=?,updated_at=? WHERE id=?').run(key, at, pathProject.id);
    return finish(owner);
  }

  if (fingerprints?.remote && (!found || canonicalId === found.id)) {
    const candidate = fingerprintMatch(database, fingerprints.remote, fingerprints.rootCommits ?? [], canonicalId);
    if (candidate && (!found || canBindExistingProject(database, found.id))) {
      if (pathProject === null) assertPathSelectorOwners(database, candidate, aliases);
      database.prepare("INSERT INTO project_key_bindings VALUES(?,?,'fingerprint',?)").run(key, candidate, at);
      return finish(candidate);
    }
  }
  if (pathProject === null) throw new Error('Project alias is already bound to another project');
  if (canonicalId) return finish(canonicalId);

  const id = stableUuid(`project:${key}`);
  database.prepare('INSERT INTO projects VALUES(?,?,?,?,?,?)').run(id, key, input.name.trim(), input.rootHint ?? null, at, at);
  return finish(id);
}

export function resolveSession(database: Database.Database, projectId: string, input: SessionIdentityInput): { id: string; exists: boolean } {
  if (!input.rootSessionKey.trim()) throw new Error('root_session_key is required; send the stable verified root session key with harness');
  const found = database.prepare('SELECT id FROM sessions WHERE project_id=? AND root_session_key=? AND harness=?').get(projectId, input.rootSessionKey, input.harness) as { id: string } | undefined;
  return { id: found?.id ?? stableUuid(`session:${projectId}:${input.harness}:${input.rootSessionKey}`), exists: Boolean(found) };
}

export function ensureSession(database: Database.Database, projectId: string, input: SessionIdentityInput): string {
  const session = resolveSession(database, projectId, input);
  if (!session.exists) database.prepare('INSERT INTO sessions(id,project_id,root_session_key,harness,started_at) VALUES(?,?,?,?,?)').run(session.id, projectId, input.rootSessionKey, input.harness, now());
  return session.id;
}

export function sessionEventFromRow(row: Record<string, unknown>): SessionEventRecord {
  return {
    evidenceId: String(row.evidence_id),
    sessionId: String(row.session_id),
    sequence: Number(row.sequence),
    actor: row.actor as SessionEventRecord['actor'],
    authority: row.authority as SessionEventRecord['authority'],
    retentionClass: row.retention_class as SessionEventRecord['retentionClass'],
    privacyClass: row.privacy_class as SessionEventRecord['privacyClass'],
  };
}

export function eventForEvidence(database: Database.Database, evidenceId: string): SessionEventRecord | null {
  const row = database.prepare('SELECT * FROM session_events WHERE evidence_id=?').get(evidenceId) as Record<string, unknown> | undefined;
  return row ? sessionEventFromRow(row) : null;
}

export function sessionActivityWatermark(database: Database.Database, sessionId: string): number {
  return (database.prepare("SELECT coalesce(max(se.sequence),0) AS watermark FROM session_events se JOIN evidence e ON e.id=se.evidence_id WHERE se.session_id=? AND e.kind<>'session_summary'").get(sessionId) as { watermark: number }).watermark;
}

/**
 * Orders sessions by their last event, since events are appended in time order; summary writes never
 * count as activity. Reading captured_at walks past the evidence content, so aggregating it over
 * every event reads the whole project's evidence from disk.
 */
export function previousSessionByActivity(database: Database.Database, scope: ProjectReadScope, currentSessionId: string | null): { id: string; watermark: number } | undefined {
  return database.prepare(`
    SELECT last.id,last.watermark
    FROM (
      SELECT s.id,(
        SELECT se.sequence FROM session_events se JOIN evidence e ON e.id=se.evidence_id
        WHERE se.session_id=s.id AND e.kind<>'session_summary'
        ORDER BY se.sequence DESC LIMIT 1
      ) AS watermark
      FROM sessions s WHERE ${scope.where('s.project_id')} AND s.id<>?
    ) last
    JOIN session_events se ON se.session_id=last.id AND se.sequence=last.watermark
    JOIN evidence e ON e.id=se.evidence_id
    ORDER BY julianday(e.captured_at) DESC,last.id ASC
    LIMIT 1
  `).get(scope.parameter, currentSessionId ?? '') as { id: string; watermark: number } | undefined;
}

export function sessionEvidence(database: Database.Database, sessionId: string, watermark: number): Array<EvidenceRecord & { event: SessionEventRecord }> {
  const rows = database.prepare("SELECT e.*,se.evidence_id,se.sequence,se.actor,se.authority,se.retention_class,se.privacy_class FROM evidence e JOIN session_events se ON se.evidence_id=e.id AND se.session_id=e.session_id WHERE e.session_id=? AND se.sequence<=? AND e.kind<>'session_summary' ORDER BY se.sequence").all(sessionId, watermark) as Array<Record<string, unknown>>;
  return rows.map((row) => ({ ...evidenceFromRow(row), event: sessionEventFromRow(row) }));
}

export function appendSessionEvent(database: Database.Database, sessionId: string, evidenceId: string, input: SessionEventInput): SessionEventRecord {
  const allocated = database.prepare('UPDATE sessions SET next_event_sequence=next_event_sequence+1 WHERE id=? RETURNING next_event_sequence').get(sessionId) as { next_event_sequence: number } | undefined;
  if (!allocated) throw new Error('root_session_key and harness must identify an existing session in project_key before recording an event; send the verified session pair');
  database.prepare('INSERT INTO session_events(evidence_id,session_id,sequence,actor,authority,retention_class,privacy_class) VALUES(?,?,?,?,?,?,?)').run(
    evidenceId, sessionId, allocated.next_event_sequence, input.actor, input.authority, input.retentionClass, input.privacyClass,
  );
  return { evidenceId, sessionId, sequence: allocated.next_event_sequence, ...input };
}

export function evidenceFromRow(row: Record<string, unknown>): EvidenceRecord {
  return { id: String(row.id), projectId: String(row.project_id), sessionId: row.session_id === null ? null : String(row.session_id), kind: row.kind as EvidenceRecord['kind'], content: String(row.content), contentHash: String(row.content_hash), sourceRef: row.source_ref === null ? null : String(row.source_ref), capturedAt: String(row.captured_at), metadata: JSON.parse(String(row.metadata_json)) as Record<string, unknown> };
}

function memoryRecordFromRow(row: Record<string, unknown>, evidenceIds: string[]): MemoryRecord {
  return { id: String(row.id), projectId: String(row.project_id), topicKey: row.topic_key === null ? null : String(row.topic_key), kind: row.kind as MemoryRecord['kind'], title: String(row.title), content: String(row.content), outcome: row.outcome as MemoryRecord['outcome'], status: row.status as MemoryRecord['status'], validFrom: String(row.valid_from), invalidAt: row.invalid_at === null ? null : String(row.invalid_at), supersedesId: row.supersedes_id === null ? null : String(row.supersedes_id), createdAt: String(row.created_at), evidenceIds };
}

export interface HydratedMemories {
  records: Map<string, MemoryRecord>;
  evidenceChars: number;
  evidenceLinks: number;
}

export function hydrateMemoryRows(database: Database.Database, rows: Array<Record<string, unknown>>): HydratedMemories {
  const ids = [...new Set(rows.map((row) => String(row.id)))];
  if (ids.length === 0) return { records: new Map(), evidenceChars: 0, evidenceLinks: 0 };
  const placeholders = ids.map(() => '?').join(',');
  const evidenceRows = database.prepare(`SELECT me.memory_id,me.evidence_id,length(e.content) AS evidence_chars FROM memory_evidence me JOIN evidence e ON e.id=me.evidence_id WHERE me.memory_id IN (${placeholders}) ORDER BY me.memory_id,me.evidence_id`).all(...ids) as Array<{ memory_id: string; evidence_id: string; evidence_chars: number }>;
  const evidenceByMemory = new Map(ids.map((id) => [id, [] as string[]]));
  let evidenceChars = 0;
  for (const evidence of evidenceRows) {
    evidenceByMemory.get(evidence.memory_id)?.push(evidence.evidence_id);
    evidenceChars += Number(evidence.evidence_chars);
  }
  return {
    records: new Map(rows.map((row) => [String(row.id), memoryRecordFromRow(row, evidenceByMemory.get(String(row.id)) ?? [])])),
    evidenceChars,
    evidenceLinks: evidenceRows.length,
  };
}

export function memoryFromRow(database: Database.Database, row: Record<string, unknown>): MemoryRecord {
  const record = hydrateMemoryRows(database, [row]).records.get(String(row.id));
  if (!record) throw new Error('Memory row hydration failed');
  return record;
}
