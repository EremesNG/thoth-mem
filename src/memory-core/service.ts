import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import {
  EVIDENCE_KIND_VALUES,
  HARNESS_VALUES,
  LIFECYCLE_OPERATION_VALUES,
  MEMORY_KIND_VALUES,
  MEMORY_OUTCOME_VALUES,
  MEMORY_STATUS_VALUES,
  requireObservationSupportMetadata,
  requireCanonicalValue,
  type BudgetMeasurement,
  type ContextResult,
  type EvidenceRecord,
  type LifecycleInput,
  type LifecycleResult,
  type MemoryRecord,
  type ListObservationsInput,
  type ListObservationsResult,
  type ObservationRecord,
  type ObservationSupportMetadata,
  type ProjectAdmissionPolicy,
  type PromoteObservationInput,
  type PromoteObservationResult,
  type RecallItem,
  type RecallResult,
  type RecallScope,
  type ReviewObservationInput,
  type ReviewObservationResult,
  type SaveMemoryInput,
  type SaveMemoryResult,
  type SubmitObservationInput,
  type SubmitObservationResult,
  type SessionEventInput,
  type SessionIdentityInput,
  type SessionSummaryInput,
  type SessionSummaryRecord,
  type SummaryContextItem,
  type TimelineInput,
  type TimelineItem,
  type TimelineResult,
} from './contracts.js';
import { renderContinuation } from './continuation.js';
import { canonicalizeObservation, canonicalizeObservationReview, insertObservationProjection, insertObservationReviewProjection, listObservationRecords, observationFromId } from './observations.js';
import { sanitizePrivateContent } from './privacy.js';
import { canonicalizeSessionSummary, insertSessionSummaryProjection, sessionSummaryFromId } from './session-summaries.js';
import { buildDerivedSessionSummary, deriveSessionSummary, parseHostCompactionClaims } from './session-summary-derivation.js';
import { DEFAULT_LEXICAL_QUERY_STRATEGY, STABLE_LEXICAL_QUERY_STRATEGY, buildFtsQueryPlan, surgicalSnippet, surgicalSnippetWithMetrics, type LexicalQueryPlan, type LexicalQueryStrategyId } from './sqlite/fts.js';
import { appendSessionEvent, canonicalProjectId, ensureProject, ensureSession, eventForEvidence, evidenceFromRow, hashContent, hydrateMemoryRows, listProjectMergeCandidates, memoryFromRow, now, previousSessionByActivity, projectGroupIds, projectIdReadScope, projectIdentityFromId, projectReadScope, projectSessionFilter, requireProjectAdmission, resolveProjectIdentityKey, resolveProjectMergeSelector, resolveSession, sessionActivityWatermark, stableUuid, type ProjectMergeCandidate, type StoredProjectIdentity } from './sqlite/ledger.js';
import { ensureBackup, migrateCurrentSchema, MigrationError, SQLITE_SCHEMA_REVISION, type MigrationBackup, type MigrationReport } from './sqlite/migrations.js';
import { fuseLexicalRanks } from './retrieval/rank-fusion.js';
import { ProjectionRegistry } from './retrieval/projections.js';
import { createStableLexicalRanker } from './retrieval/stable-lexical-rank.js';

export type RecallDiagnosticStageKind = 'exact' | 'strict' | 'relaxed' | 'post_query';
export type RecallDiagnosticSkipReason = 'not_planned' | 'limit_satisfied' | 'empty_query' | 'project_not_found';
export interface RecallDiagnosticStage {
  kind: RecallDiagnosticStageKind;
  executed: boolean;
  elapsedMs: number;
  rows: number;
  reason?: RecallDiagnosticSkipReason;
}
export interface RecallDiagnostic {
  strategyId: LexicalQueryStrategyId;
  configHash: string | null;
  planHash: string | null;
  totalElapsedMs: number;
  stages: RecallDiagnosticStage[];
  work: {
    rankedFtsRows: number;
    fusedLexicalRows: number;
    hydratedMemoryRows: number;
    hydratedEvidenceLinks: number;
    memoryHydrationStatements: number;
    evidenceHydrationStatements: number;
    snippetTokenChecks: number;
    returnedRows: number;
    sourceChars: number;
    evidenceChars: number;
    returnedChars: number;
  };
  result: {
    requestedLimit: number;
    maxLexicalResults: number | null;
    returnedCount: number;
    budget: BudgetMeasurement;
  };
}
interface ServiceOptions { databasePath: string; readonly?: boolean; requireExisting?: boolean; requireCurrent?: boolean; recallObserver?: (observation: RecallDiagnostic) => void }
interface RecallInput { projectKey: string; query: string; mode?: 'compact' | 'context'; history?: boolean; budgetChars?: number; limit?: number; correlationId?: string; lexicalStrategy?: LexicalQueryStrategyId; scope?: RecallScope }
interface ContextInput { projectKey: string; rootSessionKey?: string; harness?: LifecycleInput['harness']; budgetChars?: number; correlationId?: string }
type ContextSelection = 'explicit' | 'recovery';
export interface RetrievalTelemetry { stage: 'compact' | 'context' | 'full_fetch'; finalized: boolean; escalated: boolean; avoided: boolean; full_fetches: 0 | 1; avoided_full_fetches: 0 | 1 }
export interface ProjectRenameInput { selector: string; name: string }
export interface ProjectMergeInput { from: string; into: string; dryRun?: boolean }
type ProjectMergeSide = StoredProjectIdentity & { counts: Record<'memories' | 'evidence' | 'sessions' | 'summaries' | 'observations', number> };
interface ProjectMergePlan { from: ProjectMergeSide; into: ProjectMergeSide; collisions: Array<{ topicKey: string; winnerId: string; supersededIds: string[] }> }
type ProjectMergeResult = ProjectMergePlan & { derivedSummaries: number } & ({ dryRun: true } | { dryRun: false; mergedAt: string; backup: MigrationBackup });
export interface ProjectListing { id: string; key: string; name: string; aliases: string[]; aliasCount: number; aliasesTruncated: boolean; shadowed: boolean }
export type { ProjectMergeCandidate };

const MAX_CORRELATION_STATES = 1_024;
export const PROJECT_ALIAS_INSPECTION_LIMIT = 256;
const PROHIBITED_PROJECT_IDENTITY_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const TIMELINE_CURSOR_VERSION = 1;
const TIMELINE_CURSOR_ERROR = 'cursor must be an unchanged nextCursor from mem_project action="timeline"';
const TIMELINE_CURSOR_SCOPE_ERROR = 'cursor belongs to another project_key or since/until range; keep project_key, since, and until unchanged when continuing mem_project action="timeline"';
const TIMELINE_MIN_BUDGET_CHARS = 1_024;
const TIMELINE_MAX_BUDGET_CHARS = 20_000;
const TIMELINE_TITLE_CODE_POINTS = 64;
const TIMELINE_TOPIC_CODE_POINTS = 64;
const TIMELINE_SNIPPET_CODE_POINTS = 160;
const ISO_INSTANT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

interface TimelineCursorPayload {
  v: 1;
  projectId: string;
  since: string | null;
  until: string | null;
  lastValidFrom: string;
  lastId: string;
}

function normalizeInstant(value: string, label: string): string {
  const message = `${label} must be an ISO-8601 instant for action="timeline"; send e.g. "2026-01-01T00:00:00Z"`;
  const match = ISO_INSTANT_PATTERN.exec(value);
  if (!match) throw new Error(message);
  const [, year, month, day, hour, minute, second] = match;
  const numericYear = Number(year);
  const numericMonth = Number(month);
  const numericDay = Number(day);
  const leapYear = numericYear % 4 === 0 && (numericYear % 100 !== 0 || numericYear % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][numericMonth - 1] ?? 0;
  if (numericMonth < 1 || numericMonth > 12 || numericDay < 1 || numericDay > daysInMonth || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) {
    throw new Error(message);
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) throw new Error(message);
  return new Date(milliseconds).toISOString();
}

function normalizeTimelineLimit(value: number | undefined): number {
  const limit = value ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('limit must be an integer from 1 to 100 for action="timeline"');
  return limit;
}

function normalizeTimelineBudget(value: number | undefined): number {
  const requested = value ?? 4_000;
  if (!Number.isSafeInteger(requested) || requested < 1) throw new Error('budget_chars must be a positive integer for action="timeline"');
  return Math.max(TIMELINE_MIN_BUDGET_CHARS, Math.min(requested, TIMELINE_MAX_BUDGET_CHARS));
}

function clipCodePoints(value: string, maximum: number): string {
  const points = Array.from(value.normalize('NFC'));
  return points.length <= maximum ? points.join('') : `${points.slice(0, Math.max(0, maximum - 1)).join('')}…`;
}

function decodeTimelineCursor(value: string): TimelineCursorPayload {
  if (!value || value.length > 4_096 || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error(TIMELINE_CURSOR_ERROR);
  let parsed: unknown;
  try {
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) throw new Error(TIMELINE_CURSOR_ERROR);
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(TIMELINE_CURSOR_ERROR);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(TIMELINE_CURSOR_ERROR);
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(',') !== 'lastId,lastValidFrom,projectId,since,until,v'
    || record.v !== TIMELINE_CURSOR_VERSION
    || typeof record.projectId !== 'string' || !record.projectId.trim()
    || typeof record.lastId !== 'string' || !record.lastId.trim()
    || typeof record.lastValidFrom !== 'string'
    || (record.since !== null && typeof record.since !== 'string')
    || (record.until !== null && typeof record.until !== 'string')) throw new Error(TIMELINE_CURSOR_ERROR);
  try {
    const since = record.since === null ? null : normalizeInstant(record.since, 'cursor.since');
    const until = record.until === null ? null : normalizeInstant(record.until, 'cursor.until');
    return {
      v: 1,
      projectId: record.projectId,
      since,
      until,
      lastValidFrom: normalizeInstant(record.lastValidFrom, 'cursor'),
      lastId: record.lastId,
    };
  } catch {
    throw new Error(TIMELINE_CURSOR_ERROR);
  }
}

function encodeTimelineCursor(payload: TimelineCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function timelineItemFromRow(row: Record<string, unknown>, allowance: number): { item: TimelineItem; chars: number } {
  const kind = requireCanonicalValue('timeline.kind', MEMORY_KIND_VALUES, row.kind);
  const outcome = requireCanonicalValue('timeline.outcome', MEMORY_OUTCOME_VALUES, row.outcome);
  const status = requireCanonicalValue('timeline.status', MEMORY_STATUS_VALUES, row.status);
  const titlePoints = Array.from(clipCodePoints(String(row.title), TIMELINE_TITLE_CODE_POINTS));
  const topicPoints = row.topic_key === null ? null : Array.from(clipCodePoints(String(row.topic_key), TIMELINE_TOPIC_CODE_POINTS));
  const snippetPoints = Array.from(clipCodePoints(String(row.content), TIMELINE_SNIPPET_CODE_POINTS));
  const build = (): TimelineItem => ({
    id: String(row.id),
    title: titlePoints.join(''),
    snippet: snippetPoints.join(''),
    kind,
    topicKey: topicPoints?.join('') ?? null,
    outcome,
    status,
    validFrom: normalizeInstant(String(row.valid_from), 'Timeline memory validFrom'),
    invalidAt: row.invalid_at === null ? null : normalizeInstant(String(row.invalid_at), 'Timeline memory invalidAt'),
    supersedesId: row.supersedes_id === null ? null : String(row.supersedes_id),
  });
  let item = build();
  let chars = JSON.stringify(item).length;
  while (chars > allowance && (snippetPoints.length > 1 || titlePoints.length > 1 || (topicPoints?.length ?? 0) > 1)) {
    if (snippetPoints.length > 1) snippetPoints.splice(-2, 1);
    else if (titlePoints.length > 1) titlePoints.splice(-2, 1);
    else topicPoints!.splice(-2, 1);
    item = build();
    chars = JSON.stringify(item).length;
  }
  if (chars > allowance) throw new Error('budget_chars cannot fit one compact timeline item; send a larger budget_chars');
  return { item, chars };
}

function measure(requested: number, source: number, evidence: number, returned: number): BudgetMeasurement {
  return { requestedChars: requested, returnedChars: returned, truncatedChars: Math.max(0, source - returned), sourceChars: source, evidenceChars: evidence, fullChars: source, compressionRatio: source === 0 ? 1 : returned / source, tokenBasis: 'estimated_chars_div_4' };
}
function validateEvidenceKind(value: unknown): void { requireCanonicalValue('evidence.kind', EVIDENCE_KIND_VALUES, value); }
function validateSaveTaxonomy(input: SaveMemoryInput): void {
  validateEvidenceKind(input.evidence.kind);
  if (input.session) requireCanonicalValue('session.harness', HARNESS_VALUES, input.session.harness);
  if (input.memory) {
    requireCanonicalValue('memory.kind', MEMORY_KIND_VALUES, input.memory.kind);
    if (input.memory.outcome !== undefined) requireCanonicalValue('memory.outcome', MEMORY_OUTCOME_VALUES, input.memory.outcome);
  }
}

export function validateProjectSelector(selector: string): string {
  if (!selector.trim() || Array.from(selector).length > 4096 || PROHIBITED_PROJECT_IDENTITY_CHARACTERS.test(selector)) throw new Error('Exact project selector is required');
  return selector;
}

export function validateProjectRenameInput(input: ProjectRenameInput): ProjectRenameInput {
  const selector = validateProjectSelector(input.selector);
  const name = input.name.normalize('NFC');
  if (!name || name !== name.trim() || Array.from(name).length > 128 || /[;=\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) throw new Error('Project display name is invalid');
  return { selector, name };
}

function uniqueReceipt<T>(matches: T[], operation: string): T | undefined {
  if (matches.length > 1) throw new Error(`${operation} event key is ambiguous across the merged project group`);
  return matches[0];
}

function requireReceiptSession(database: Database.Database, ownerId: string, actualSessionId: string | null, input: SessionIdentityInput | undefined, label: string): void {
  const requested = input ? resolveSession(database, ownerId, input) : null;
  // A derived ID alone cannot prove that the exact harness/root pair exists.
  if ((requested && !requested.exists) || actualSessionId !== (requested?.id ?? null)) {
    throw new Error(`${label} event key was reused with a different session identity`);
  }
}

interface ObservationReceipt {
  project_id: string;
  payload_hash: string;
  operation_evidence_id: string;
  observation_id: string;
  review_id: string | null;
  memory_id: string | null;
}

function findObservationReceipt(database: Database.Database, projectId: string, operation: 'candidate' | 'review' | 'promotion', eventKey: string): ObservationReceipt | undefined {
  const scope = projectReadScope(database, projectId);
  return uniqueReceipt(database.prepare<[string, string, string], ObservationReceipt>(`
    SELECT project_id,payload_hash,operation_evidence_id,observation_id,review_id,memory_id
    FROM observation_receipts WHERE ${scope.where('project_id')} AND operation=? AND event_key=? LIMIT 2
  `).all(scope.parameter, operation, eventKey), `Observation ${operation}`);
}

function supersedeCurrentTopic(
  database: Database.Database, projectId: string, topicKey: string | null, at: string, requestedId: string | null = null,
): string | null {
  if (topicKey === null && !requestedId) return null;
  const scope = projectReadScope(database, projectId);
  const winner = topicKey === null ? undefined : database.prepare<[string, string], { id: string }>(`
    SELECT id FROM memories WHERE ${scope.where('project_id')} AND topic_key=? AND status='current'
  `).get(scope.parameter, topicKey);
  if (winner && requestedId && winner.id !== requestedId) throw new Error('Supersedes ID must name the current project-group topic winner');
  const id = winner?.id ?? requestedId;
  if (!id) return null;
  const changed = database.prepare(`
    UPDATE memories SET status='superseded',invalid_at=? WHERE id=? AND ${scope.where('project_id')} AND status='current'
  `).run(at, id, scope.parameter);
  if (changed.changes !== 1) throw new Error('Superseded memory is not current in this project group');
  return id;
}

function requireCurrentSchema(database: Database.Database): void {
  const hasVersions = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
  if (!hasVersions || database.prepare('SELECT max(version) FROM schema_migrations').pluck().get() !== SQLITE_SCHEMA_REVISION) {
    throw new Error('Current memory SQLite schema required; run thoth-mem migrate first');
  }
}

function verifyMergeBackup(path: string): void {
  const backup = new Database(path, { readonly: true, fileMustExist: true });
  try {
    requireCurrentSchema(backup);
    const integrity = backup.pragma('integrity_check') as Array<{ integrity_check: string }>;
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') throw new Error('SQLite project merge backup failed integrity verification');
    if ((backup.pragma('foreign_key_check') as unknown[]).length) throw new Error('SQLite project merge backup failed foreign-key verification');
  } finally { backup.close(); }
}

function planProjectMerge(database: Database.Database, fromSelector: string, intoSelector: string): ProjectMergePlan {
  const from = resolveProjectMergeSelector(database, fromSelector);
  const into = resolveProjectMergeSelector(database, intoSelector);
  if (from.id === into.id) throw new Error('Cannot merge a project into itself');
  const fromScope = projectReadScope(database, from.id);
  const intoScope = projectReadScope(database, into.id);
  function count(project: StoredProjectIdentity, scope: ReturnType<typeof projectReadScope>): ProjectMergeSide {
    const counts = database.prepare<[string, string, string, string, string], ProjectMergeSide['counts']>(`
      SELECT (SELECT count(*) FROM memories WHERE ${scope.where('project_id')}) AS memories,
        (SELECT count(*) FROM evidence WHERE ${scope.where('project_id')}) AS evidence,
        (SELECT count(*) FROM sessions WHERE ${scope.where('project_id')}) AS sessions,
        (SELECT count(*) FROM session_summaries WHERE ${scope.where('project_id')}) AS summaries,
        (SELECT count(*) FROM observations WHERE ${scope.where('project_id')}) AS observations
    `).get(scope.parameter, scope.parameter, scope.parameter, scope.parameter, scope.parameter)!;
    return { ...project, counts };
  }
  const rows = database.prepare<[string, string], { id: string; topicKey: string }>(`
    WITH current_topics AS (
      SELECT id,topic_key,valid_from FROM memories WHERE ${fromScope.where('project_id')} AND status='current' AND topic_key IS NOT NULL
      UNION ALL
      SELECT id,topic_key,valid_from FROM memories WHERE ${intoScope.where('project_id')} AND status='current' AND topic_key IS NOT NULL
    )
    SELECT id,topic_key AS topicKey FROM current_topics
    WHERE topic_key IN (SELECT topic_key FROM current_topics GROUP BY topic_key HAVING count(*)>1)
    ORDER BY topic_key, julianday(valid_from) DESC, id
  `).all(fromScope.parameter, intoScope.parameter);
  const collisions: ProjectMergePlan['collisions'] = [];
  for (const { topicKey, id } of rows) {
    const prior = collisions.at(-1);
    if (prior?.topicKey === topicKey) prior.supersededIds.push(id);
    else collisions.push({ topicKey, winnerId: id, supersededIds: [] });
  }
  return { from: count(from, fromScope), into: count(into, intoScope), collisions };
}

export function projectSelectorExists(databasePath: string, selector: string): boolean {
  const snapshotRoot = mkdtempSync(join(tmpdir(), 'thoth-project-selector-'));
  const snapshotPath = join(snapshotRoot, 'memory.sqlite');
  try {
    copyFileSync(databasePath, snapshotPath);
    const sourceWalPath = `${databasePath}-wal`;
    if (existsSync(sourceWalPath)) copyFileSync(sourceWalPath, `${snapshotPath}-wal`);
    const database = new Database(snapshotPath, { readonly: true, fileMustExist: true });
    try {
      const projectTable = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects'").get();
      if (!projectTable) return false;
      const project = database.prepare('SELECT 1 FROM projects WHERE identity_key=?').get(selector);
      if (project) return true;
      const aliasTable = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_aliases'").get();
      return Boolean(aliasTable && database.prepare('SELECT 1 FROM project_aliases WHERE alias_key=?').get(selector));
    } finally {
      database.close();
    }
  } finally {
    rmSync(snapshotRoot, { recursive: true, force: true });
  }
}

function canonicalizeObservationSupportMetadata(kind: SaveMemoryInput['evidence']['kind'], metadata: Record<string, unknown>): ObservationSupportMetadata {
  const parsed = requireObservationSupportMetadata(kind, metadata);
  const sanitizeMetadataText = (value: string, label: string): string => {
    const sanitized = sanitizePrivateContent(value).normalize('NFC').trim();
    if (!sanitized) throw new Error(`${label} is required after privacy filtering`);
    return sanitized;
  };
  if ('observation_validation' in parsed) {
    const validation = parsed.observation_validation;
    return requireObservationSupportMetadata(kind, { observation_validation: {
      ...validation,
      method: sanitizeMetadataText(validation.method, 'evidence.metadata.observation_validation.method'),
    } });
  }
  const attestation = parsed.observation_review_attestation;
  return requireObservationSupportMetadata(kind, { observation_review_attestation: {
    ...attestation,
    reviewer: sanitizeMetadataText(attestation.reviewer, 'evidence.metadata.observation_review_attestation.reviewer'),
    method: sanitizeMetadataText(attestation.method, 'evidence.metadata.observation_review_attestation.method'),
  } });
}

function sessionEventDefaults(input: SaveMemoryInput): SessionEventInput | null {
  if (!input.session || input.session.harness === 'import' || input.evidence.kind === 'legacy_prompt' || input.evidence.kind === 'legacy_observation') return null;
  if (input.evidence.kind === 'root_prompt') return { actor: 'user', authority: 'root_user', retentionClass: 'session', privacyClass: 'standard' };
  if (input.evidence.kind === 'explicit_save') return { actor: 'agent', authority: 'root_user', retentionClass: 'project', privacyClass: 'standard' };
  if (input.evidence.kind === 'handoff') return { actor: 'agent', authority: 'harness', retentionClass: 'session', privacyClass: 'standard' };
  return { actor: 'agent', authority: 'root_user', retentionClass: 'session', privacyClass: 'standard' };
}
function isSummaryContextItem(item: ContextResult['items'][number]): item is SummaryContextItem {
  return 'recordType' in item && item.recordType === 'summary';
}

export class MemoryService {
  readonly projections: ProjectionRegistry;
  /** Startup migration work, or null when opened read-only (no migration attempted). */
  readonly migrationReport: MigrationReport | null = null;
  private readonly database: Database.Database;
  private readonly recallObserver?: (observation: RecallDiagnostic) => void;
  private readonly correlationStates = new Map<string, { finalized: boolean; fullFetches: 0 | 1 }>();
  private readonly stableLexicalRanker = createStableLexicalRanker();

  constructor(options: ServiceOptions) {
    this.recallObserver = options.recallObserver;
    this.database = new Database(options.databasePath, { readonly: options.readonly ?? false, fileMustExist: options.readonly || options.requireExisting || options.requireCurrent || false });
    try {
      if (options.requireCurrent) requireCurrentSchema(this.database);
      else if (!options.readonly) {
        this.database.pragma('journal_mode = WAL');
        this.migrationReport = migrateCurrentSchema(this.database);
      }
    } catch (error) {
      // Switching a pending DELETE-mode database to WAL can fail before a step starts.
      if (error instanceof Database.SqliteError && /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/u.test(error.code)) {
        try {
          const revision = (this.database.prepare('SELECT max(version) AS version FROM schema_migrations').get() as { version: number | null }).version;
          if (revision !== null && Number.isInteger(revision) && revision >= 2 && revision < SQLITE_SCHEMA_REVISION) error = new MigrationError(revision, revision + 1, error);
        } catch { /* Preserve the original error if the revision cannot be observed. */ }
      }
      this.database.close();
      throw error;
    }
    this.database.pragma('foreign_keys = ON');
    this.database.function('thoth_stable_rank', { deterministic: true }, this.stableLexicalRanker.rank);
    this.projections = new ProjectionRegistry(this.database);
  }

  close(): void { this.correlationStates.clear(); this.database.close(); }

  retrievalTelemetry(correlationId: string, stage: RetrievalTelemetry['stage'], finalizeAnswer = false): RetrievalTelemetry {
    const previous = this.correlationStates.get(correlationId) ?? { finalized: false, fullFetches: 0 as const };
    const fullFetches = stage === 'full_fetch' ? 1 : previous.fullFetches;
    const finalized = stage === 'full_fetch' || finalizeAnswer || previous.finalized;
    this.correlationStates.delete(correlationId);
    if (this.correlationStates.size >= MAX_CORRELATION_STATES) this.correlationStates.delete(this.correlationStates.keys().next().value!);
    this.correlationStates.set(correlationId, { finalized, fullFetches });
    const avoided = finalized && fullFetches === 0;
    return { stage, finalized, escalated: fullFetches === 1, avoided, full_fetches: fullFetches, avoided_full_fetches: avoided ? 1 : 0 };
  }

  listProjects(): ProjectListing[] {
    return (this.database.prepare('SELECT id,identity_key,display_name FROM projects ORDER BY display_name,identity_key').all() as Array<{ id: string; identity_key: string; display_name: string }>).map((row) => {
      const aliases = (this.database.prepare('SELECT alias_key FROM project_aliases WHERE project_id=? ORDER BY first_seen_at,alias_key LIMIT ?').all(row.id, PROJECT_ALIAS_INSPECTION_LIMIT) as Array<{ alias_key: string }>).map((alias) => alias.alias_key);
      const aliasCount = Number((this.database.prepare('SELECT count(*) AS value FROM project_aliases WHERE project_id=?').get(row.id) as { value: number }).value);
      const shadowing = this.database.prepare('SELECT project_id FROM project_aliases WHERE alias_key=? AND project_id<>?').get(row.identity_key, row.id) as { project_id: string } | undefined;
      return { id: row.id, key: row.identity_key, name: row.display_name, aliases, aliasCount, aliasesTruncated: aliasCount > aliases.length, shadowed: Boolean(shadowing) };
    });
  }

  /** Read-only, ordered by remote and then project key; at most 100 of each. */
  projectMergeCandidates(): ProjectMergeCandidate[] {
    return listProjectMergeCandidates(this.database);
  }

  mergeProjects(input: ProjectMergeInput): ProjectMergeResult {
    const from = validateProjectSelector(input.from);
    const into = validateProjectSelector(input.into);
    if (input.dryRun) return this.database.transaction(() => {
      const plan = planProjectMerge(this.database, from, into);
      return { ...plan, dryRun: true as const, derivedSummaries: this.summarizeMergeSource(plan.from, 'preview') };
    })();
    if (this.database.readonly || this.database.inTransaction || this.database.name === ':memory:') {
      throw new Error('Project merge apply requires a writable file-backed database and its own transaction');
    }
    return this.database.transaction((): ProjectMergeResult => {
      const plan = planProjectMerge(this.database, from, into);
      // VACUUM cannot run on the connection holding the write reservation. A second
      // connection sees the same committed state while other writers are blocked.
      const source = new Database(this.database.name, { readonly: true, fileMustExist: true });
      let backup: MigrationBackup | null;
      try { backup = ensureBackup(source, `${this.database.name}.pre-merge-${randomUUID()}.bak`, verifyMergeBackup); }
      finally { source.close(); }
      if (!backup) throw new Error('Project merge requires a verified backup');

      // A historical owner cannot accept normal summary writes after the link.
      const derivedSummaries = this.summarizeMergeSource(plan.from, 'apply');
      const mergedAt = now();
      const sourceId = plan.from.id;
      const targetId = plan.into.id;
      this.database.prepare('INSERT INTO project_merges VALUES(?,?,?)').run(sourceId, targetId, mergedAt);
      this.database.prepare("UPDATE project_key_bindings SET project_id=?,binding_kind='merge' WHERE project_id=?").run(targetId, sourceId);
      // Path keys and path aliases retain their original owner and follow project_merges.
      if (plan.from.key.startsWith('git:') && plan.from.key.length > 4) {
        this.database.prepare("INSERT INTO project_key_bindings VALUES(?,?,'merge',?)").run(plan.from.key, targetId, mergedAt);
      }
      // The merge edge and the losers' invalidation time record the transition;
      // neither the winner's existing lineage nor anyone's ownership is rewritten.
      const supersede = this.database.prepare("UPDATE memories SET status='superseded',invalid_at=? WHERE id=? AND status='current'");
      for (const collision of plan.collisions) {
        for (const loser of collision.supersededIds) supersede.run(mergedAt, loser);
      }
      return { ...plan, dryRun: false, derivedSummaries, mergedAt, backup };
    }).immediate();
  }

  private summarizeMergeSource(project: StoredProjectIdentity, mode: 'preview' | 'apply'): number {
    // Existing historical members were materialized on their own merge. Only
    // the still-canonical source can gain new evidence and needs to be checked.
    const pending = this.database.prepare<[string], SessionIdentityInput & { id: string; watermark: number }>(`
      SELECT s.id,s.root_session_key AS rootSessionKey,s.harness,max(se.sequence) AS watermark
      FROM sessions s JOIN session_events se ON se.session_id=s.id
      JOIN evidence e ON e.id=se.evidence_id
      LEFT JOIN session_summaries ss ON ss.session_id=s.id AND ss.status='current'
      WHERE s.project_id=? AND e.kind<>'session_summary' AND se.sequence>coalesce(ss.source_sequence_to,0)
      GROUP BY s.id ORDER BY s.id
    `).all(project.id);
    let derived = 0;
    for (const session of pending) {
      const summary = deriveSessionSummary(this.database, session.id, session.watermark);
      if (!summary) continue;
      if (mode === 'apply') this.persistDerivedSessionSummary(project, session, summary);
      derived += 1;
    }
    return derived;
  }

  adoption(selector: string, asOf = new Date()) {
    const project = resolveProjectIdentityKey(this.database, selector);
    if (!project) throw new Error('Project selector did not match a project');
    const handoffs = this.database.prepare(`
      SELECT h.id,h.topic_key,h.created_at,h.status,
        successor.kind AS successor_kind
      FROM memories h LEFT JOIN memories successor
        ON successor.supersedes_id=h.id AND successor.project_id=h.project_id
        AND (successor.kind='handoff' OR successor.topic_key=h.topic_key)
      WHERE h.project_id=? AND h.kind='handoff'
      ORDER BY h.created_at,h.id
    `).all(project.id) as Array<{ id: string; topic_key: string | null; created_at: string; status: string; successor_kind: string | null }>;
    const openAges = handoffs.filter((row) => row.status === 'current').map((row) => ({
      memoryId: row.id, topicKey: row.topic_key, createdAt: row.created_at,
      ageSeconds: Math.max(0, Math.floor((asOf.getTime() - Date.parse(row.created_at)) / 1000)),
    }));
    const perSession = this.database.prepare(`
      SELECT s.id AS sessionId,s.root_session_key AS rootSessionKey,s.harness,
        count(DISTINCT e.id) AS saves
      FROM sessions s LEFT JOIN evidence e
        ON e.session_id=s.id AND e.project_id=s.project_id AND e.kind IN ('explicit_save','handoff')
        AND EXISTS (SELECT 1 FROM session_events se WHERE se.evidence_id=e.id AND se.session_id=s.id AND se.actor='agent')
      WHERE s.project_id=? GROUP BY s.id ORDER BY s.started_at,s.id
    `).all(project.id) as Array<{ sessionId: string; rootSessionKey: string; harness: string; saves: number }>;
    return {
      project, asOf: asOf.toISOString(), recallUsage: 'not measured' as const,
      handoffs: {
        open: openAges.length,
        replaced: handoffs.filter((row) => row.status === 'superseded' && row.successor_kind === 'handoff').length,
        closed: handoffs.filter((row) => row.status === 'superseded' && row.successor_kind !== null && row.successor_kind !== 'handoff').length,
        openAges,
      },
      sessions: {
        count: perSession.length,
        zeroSaves: perSession.filter((row) => row.saves === 0).length,
        totalSaves: perSession.reduce((total, row) => total + row.saves, 0),
        perSession,
      },
    };
  }

  renameProject(input: ProjectRenameInput): { projectId: string; key: string; oldName: string; newName: string; changed: boolean } {
    const { selector, name } = validateProjectRenameInput(input);
    return this.database.transaction(() => {
      const project = resolveProjectIdentityKey(this.database, selector);
      if (!project) throw new Error('Project selector did not match a project');
      const changed = project.name !== name;
      if (changed) this.database.prepare('UPDATE projects SET display_name=?,updated_at=? WHERE id=?').run(name, now(), project.id);
      return { projectId: project.id, key: project.key, oldName: project.name, newName: name, changed };
    })();
  }

  save(input: SaveMemoryInput, policy?: ProjectAdmissionPolicy): SaveMemoryResult {
    validateSaveTaxonomy(input);
    const hasStructuredSupport = input.evidence.metadata !== undefined
      && (Object.hasOwn(input.evidence.metadata, 'observation_validation') || Object.hasOwn(input.evidence.metadata, 'observation_review_attestation'));
    const structuredSupport: ObservationSupportMetadata | null = hasStructuredSupport
      ? canonicalizeObservationSupportMetadata(input.evidence.kind, input.evidence.metadata!)
      : null;
    const persistedMetadata = structuredSupport ?? input.evidence.metadata ?? {};
    if (structuredSupport && (!input.session || !input.eventKey || input.memory || input.session.harness === 'import')) {
      throw new Error('Structured observation support requires verified session identity, event key, and evidence without memory');
    }
    return this.database.transaction((): SaveMemoryResult => {
      requireProjectAdmission(this.database, input.project.key, policy);
      const projectId = ensureProject(this.database, input.project);
      const evidenceContent = sanitizePrivateContent(input.evidence.content);
      const filteredMemory = input.memory ? {
        ...input.memory,
        title: sanitizePrivateContent(input.memory.title),
        content: sanitizePrivateContent(input.memory.content),
      } : null;
      const payloadHash = hashContent(JSON.stringify({
        evidence: { ...input.evidence, content: evidenceContent, ...(Object.keys(persistedMetadata).length ? { metadata: persistedMetadata } : {}) },
        memory: filteredMemory,
      }));
      if (input.eventKey) {
        const scope = projectReadScope(this.database, projectId);
        const receipt = uniqueReceipt(this.database.prepare<[string, string], { project_id: string; payload_hash: string; evidence_id: string; memory_id: string | null }>(`
          SELECT project_id,payload_hash,evidence_id,memory_id FROM save_receipts WHERE ${scope.where('project_id')} AND event_key=? LIMIT 2
        `).all(scope.parameter, input.eventKey), 'Save');
        if (receipt) {
          const evidence = evidenceFromRow(this.database.prepare('SELECT * FROM evidence WHERE id=?').get(receipt.evidence_id) as Record<string, unknown>);
          requireReceiptSession(this.database, receipt.project_id, evidence.sessionId, input.session, 'Save');
          if (receipt.payload_hash !== payloadHash) throw new Error('Save event key was reused with a different payload');
          const memory = receipt.memory_id ? memoryFromRow(this.database, this.database.prepare('SELECT * FROM memories WHERE id=?').get(receipt.memory_id) as Record<string, unknown>) : null;
          return { evidence, memory, event: eventForEvidence(this.database, evidence.id), projectId: receipt.project_id, sessionId: evidence.sessionId, duplicate: true };
        }
      }
      if (structuredSupport) {
        const observationId = 'observation_validation' in structuredSupport
          ? structuredSupport.observation_validation.observation_id
          : structuredSupport.observation_review_attestation.observation_id;
        const observation = observationFromId(this.database, observationId);
        if (!observation || observation.projectId !== projectId) throw new Error('Structured support requires an existing same-project observation');
      }
      const sessionId = input.session ? ensureSession(this.database, projectId, input.session) : null;
      const at = input.evidence.capturedAt ?? now();
      if (!evidenceContent.trim()) throw new Error('Evidence content is required after privacy filtering');
      const evidenceId = input.eventKey ? stableUuid(`evidence:${projectId}:${input.eventKey}`) : randomUUID();
      this.database.prepare('INSERT INTO evidence VALUES(?,?,?,?,?,?,?,?,?)').run(evidenceId, projectId, sessionId, input.evidence.kind, evidenceContent, hashContent(evidenceContent), input.evidence.sourceRef ?? null, at, JSON.stringify(persistedMetadata));
      const evidence = evidenceFromRow(this.database.prepare('SELECT * FROM evidence WHERE id=?').get(evidenceId) as Record<string, unknown>);
      const eventDefaults = sessionEventDefaults(input);
      const event = sessionId && eventDefaults ? appendSessionEvent(this.database, sessionId, evidenceId, eventDefaults) : null;
      if (!filteredMemory) { if (input.eventKey) this.database.prepare('INSERT INTO save_receipts VALUES(?,?,?,?,NULL)').run(projectId, input.eventKey, payloadHash, evidenceId); return { evidence, memory: null, event, projectId, sessionId, duplicate: false }; }
      if (!filteredMemory.title.trim() || !filteredMemory.content.trim()) throw new Error('Promoted memory title and content are required');
      // A stable workstream topic lets a later handoff or closure memory supersede this one.
      if (filteredMemory.kind === 'handoff' && !filteredMemory.topicKey?.trim()) throw new Error('A handoff memory requires topic_key so it can be closed or replaced');
      const supersedesId = supersedeCurrentTopic(this.database, projectId, filteredMemory.topicKey ?? null, at, filteredMemory.supersedesId);
      const memoryId = input.eventKey ? stableUuid(`memory:${projectId}:${input.eventKey}`) : randomUUID();
      this.database.prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(memoryId, projectId, filteredMemory.topicKey ?? null, filteredMemory.kind, filteredMemory.title, filteredMemory.content, filteredMemory.outcome ?? 'unknown', 'current', at, null, supersedesId, at);
      this.database.prepare("INSERT INTO memory_evidence VALUES(?,?,'supports')").run(memoryId, evidenceId);
      if (input.eventKey) this.database.prepare('INSERT INTO save_receipts VALUES(?,?,?,?,?)').run(projectId, input.eventKey, payloadHash, evidenceId, memoryId);
      const memory = memoryFromRow(this.database, this.database.prepare('SELECT * FROM memories WHERE id=?').get(memoryId) as Record<string, unknown>);
      return { evidence, memory, event, projectId, sessionId, duplicate: false };
    }).immediate();
  }

  submitObservation(input: SubmitObservationInput, policy?: ProjectAdmissionPolicy): SubmitObservationResult {
    const canonical = canonicalizeObservation(input.observation);
    if (!input.eventKey.trim()) throw new Error('Observation event key is required');
    if (canonical.input.scope === 'session' && !input.session) throw new Error('Session-scoped observation requires verified session identity');
    if (input.session?.harness === 'import') throw new Error('Import sessions cannot submit observations');
    return this.database.transaction((): SubmitObservationResult => {
      requireProjectAdmission(this.database, input.project.key, policy);
      const projectId = ensureProject(this.database, input.project);
      const payloadHash = hashContent(canonical.canonicalJson);
      const receipt = findObservationReceipt(this.database, projectId, 'candidate', input.eventKey);
      if (receipt) {
        const observation = observationFromId(this.database, receipt.observation_id);
        if (!observation) throw new Error('Observation receipt points to missing state');
        const sessionId = observation.sessionId;
        requireReceiptSession(this.database, receipt.project_id, sessionId, input.session, 'Observation');
        if (receipt.payload_hash !== payloadHash) throw new Error('Observation event key was reused with a different payload');
        const evidence = evidenceFromRow(this.database.prepare('SELECT * FROM evidence WHERE id=?').get(receipt.operation_evidence_id) as Record<string, unknown>);
        return { operation: 'candidate', observation, evidence, event: eventForEvidence(this.database, evidence.id), projectId: receipt.project_id, sessionId, duplicate: true };
      }
      const sessionId = input.session ? ensureSession(this.database, projectId, input.session) : null;
      const at = now();
      const evidenceId = stableUuid(`observation-evidence:${projectId}:${input.eventKey}`);
      this.database.prepare('INSERT INTO evidence VALUES(?,?,?,?,?,?,?,?,?)').run(
        evidenceId, projectId, sessionId, 'observation', canonical.canonicalJson, hashContent(canonical.canonicalJson), null, at,
        JSON.stringify({ schema: 'thoth-mem.observation.v1' }),
      );
      const event = sessionId ? appendSessionEvent(this.database, sessionId, evidenceId, {
        actor: 'agent', authority: 'root_user', retentionClass: canonical.input.scope === 'session' ? 'session' : 'project', privacyClass: 'standard',
      }) : null;
      const observation = insertObservationProjection(this.database, {
        projectId, sessionId, submissionEvidenceId: evidenceId, observation: canonical.input, createdAt: at,
      });
      this.database.prepare("INSERT INTO observation_receipts(project_id,operation,event_key,payload_hash,operation_evidence_id,observation_id,review_id,memory_id) VALUES(?,'candidate',?,?,?,?,NULL,NULL)").run(
        projectId, input.eventKey, payloadHash, evidenceId, observation.id,
      );
      const evidence = evidenceFromRow(this.database.prepare('SELECT * FROM evidence WHERE id=?').get(evidenceId) as Record<string, unknown>);
      return { operation: 'candidate', observation, evidence, event, projectId, sessionId, duplicate: false };
    }).immediate();
  }

  listObservations(input: ListObservationsInput): ListObservationsResult {
    return listObservationRecords(this.database, input);
  }

  timeline(input: TimelineInput, envelopeChars?: (page: TimelineResult) => number): TimelineResult {
    const limit = normalizeTimelineLimit(input.limit);
    const requestedChars = normalizeTimelineBudget(input.budgetChars);
    const since = input.since === undefined ? null : normalizeInstant(input.since, 'since');
    const until = input.until === undefined ? null : normalizeInstant(input.until, 'until');
    if (since && until && since > until) throw new Error('since must be earlier than or equal to until for action="timeline"; send an ordered inclusive range');
    const cursor = input.cursor === undefined ? null : decodeTimelineCursor(input.cursor);
    const project = resolveProjectIdentityKey(this.database, input.projectKey);
    if (!project) {
      if (cursor) throw new Error(TIMELINE_CURSOR_SCOPE_ERROR);
      return { items: [], nextCursor: null, hasMore: false, requestedChars, returnedChars: 0 };
    }
    if (cursor && (cursor.projectId !== project.id || cursor.since !== since || cursor.until !== until)) throw new Error(TIMELINE_CURSOR_SCOPE_ERROR);
    const scope = projectReadScope(this.database, project.id);
    const clauses = [scope.where('project_id')];
    const parameters: unknown[] = [scope.parameter];
    if (since) { clauses.push('julianday(valid_from)>=julianday(?)'); parameters.push(since); }
    if (until) { clauses.push('julianday(valid_from)<=julianday(?)'); parameters.push(until); }
    if (cursor) {
      clauses.push('(julianday(valid_from)<julianday(?) OR (julianday(valid_from)=julianday(?) AND id>?))');
      parameters.push(cursor.lastValidFrom, cursor.lastValidFrom, cursor.lastId);
    }
    parameters.push(limit + 1);
    const rows = this.database.prepare(`SELECT * FROM memories WHERE ${clauses.join(' AND ')} ORDER BY julianday(valid_from) DESC,id ASC LIMIT ?`).all(...parameters) as Array<Record<string, unknown>>;
    const items: TimelineItem[] = [];
    let returnedChars = 0;
    const page = (): TimelineResult => {
      const hasMore = items.length < rows.length;
      const last = items.at(-1);
      const nextCursor = hasMore && last ? encodeTimelineCursor({ v: 1, projectId: project.id, since, until, lastValidFrom: last.validFrom, lastId: last.id }) : null;
      return { items, nextCursor, hasMore, requestedChars, returnedChars };
    };
    for (const row of rows.slice(0, limit)) {
      const compact = timelineItemFromRow(row, requestedChars);
      if (returnedChars + compact.chars > requestedChars) break;
      items.push(compact.item);
      returnedChars += compact.chars;
      // Measure the candidate with its actual continuation and all MCP framing.
      // Only accepted items contribute to the final cursor position.
      if (envelopeChars && envelopeChars(page()) > TIMELINE_MAX_BUDGET_CHARS) {
        items.pop();
        returnedChars -= compact.chars;
        break;
      }
    }
    return page();
  }

  reviewObservation(input: ReviewObservationInput, policy?: ProjectAdmissionPolicy): ReviewObservationResult {
    const canonical = canonicalizeObservationReview(input.review);
    if (!input.eventKey.trim()) throw new Error('Observation review event key is required');
    if (input.session.harness === 'import') throw new Error('Import sessions cannot review observations');
    return this.database.transaction((): ReviewObservationResult => {
      requireProjectAdmission(this.database, input.project.key, policy);
      const projectId = ensureProject(this.database, input.project);
      const payloadHash = hashContent(canonical.canonicalJson);
      const receipt = findObservationReceipt(this.database, projectId, 'review', input.eventKey);
      if (receipt) {
        if (receipt.payload_hash !== payloadHash) throw new Error('Observation review event key was reused with a different payload');
        const observation = observationFromId(this.database, receipt.observation_id);
        if (!observation?.review || observation.review.id !== receipt.review_id) throw new Error('Observation review receipt identity is inconsistent');
        const sessionId = observation.review.reviewerSessionId;
        requireReceiptSession(this.database, receipt.project_id, sessionId, input.session, 'Observation review');
        const evidence = evidenceFromRow(this.database.prepare('SELECT * FROM evidence WHERE id=?').get(receipt.operation_evidence_id) as Record<string, unknown>);
        const event = eventForEvidence(this.database, evidence.id);
        if (!event) throw new Error('Observation review receipt is missing its ordered event');
        return { operation: 'review', observation, evidence, event, projectId: receipt.project_id, sessionId, duplicate: true };
      }
      const sessionId = ensureSession(this.database, projectId, input.session);
      const at = now();
      const evidenceId = stableUuid(`observation-review-evidence:${projectId}:${input.eventKey}`);
      this.database.prepare('INSERT INTO evidence VALUES(?,?,?,?,?,?,?,?,?)').run(
        evidenceId, projectId, sessionId, 'observation_review', canonical.canonicalJson, hashContent(canonical.canonicalJson), null, at,
        JSON.stringify({ schema: 'thoth-mem.observation-review.v1' }),
      );
      const event = appendSessionEvent(this.database, sessionId, evidenceId, { actor: 'agent', authority: 'root_user', retentionClass: 'project', privacyClass: 'standard' });
      const observation = insertObservationReviewProjection(this.database, {
        projectId, reviewerSessionId: sessionId, reviewEvidenceId: evidenceId, review: canonical.input, createdAt: at,
      });
      this.database.prepare("INSERT INTO observation_receipts(project_id,operation,event_key,payload_hash,operation_evidence_id,observation_id,review_id,memory_id) VALUES(?,'review',?,?,?,?,?,NULL)").run(
        projectId, input.eventKey, payloadHash, evidenceId, observation.id, observation.review!.id,
      );
      const evidence = evidenceFromRow(this.database.prepare('SELECT * FROM evidence WHERE id=?').get(evidenceId) as Record<string, unknown>);
      return { operation: 'review', observation, evidence, event, projectId, sessionId, duplicate: false };
    }).immediate();
  }

  promoteObservation(input: PromoteObservationInput, policy?: ProjectAdmissionPolicy): PromoteObservationResult {
    if (!input.eventKey.trim() || !input.observationId.trim()) throw new Error('Observation promotion requires event and observation IDs');
    if (input.session.harness === 'import') throw new Error('Import sessions cannot promote observations');
    return this.database.transaction((): PromoteObservationResult => {
      requireProjectAdmission(this.database, input.project.key, policy);
      const projectId = ensureProject(this.database, input.project);
      const payloadHash = hashContent(JSON.stringify({ observationId: input.observationId }));
      const receipt = findObservationReceipt(this.database, projectId, 'promotion', input.eventKey);
      if (receipt) {
        if (receipt.payload_hash !== payloadHash) throw new Error('Observation promotion event key was reused with a different payload');
        const observation = observationFromId(this.database, receipt.observation_id);
        if (!observation?.review || observation.promotedMemoryId !== receipt.memory_id) throw new Error('Observation promotion receipt is inconsistent');
        const memoryRow = this.database.prepare('SELECT * FROM memories WHERE id=?').get(receipt.memory_id) as Record<string, unknown> | undefined;
        if (!memoryRow) throw new Error('Observation promotion receipt points to missing memory');
        const evidence = evidenceFromRow(this.database.prepare('SELECT * FROM evidence WHERE id=?').get(receipt.operation_evidence_id) as Record<string, unknown>);
        const event = eventForEvidence(this.database, evidence.id);
        if (!event) throw new Error('Observation promotion receipt is missing its ordered event');
        const sessionId = event.sessionId;
        requireReceiptSession(this.database, receipt.project_id, sessionId, input.session, 'Observation promotion');
        return { operation: 'promotion', observation, review: observation.review, memory: memoryFromRow(this.database, memoryRow), evidence, event, projectId: receipt.project_id, sessionId, duplicate: true };
      }
      const sessionId = ensureSession(this.database, projectId, input.session);
      const observation = observationFromId(this.database, input.observationId);
      if (!observation || observation.projectId !== projectId) throw new Error('Observation promotion requires an existing same-project candidate');
      if (!observation.review || observation.review.verdict !== 'accepted') throw new Error('Only a terminally accepted observation can be promoted');
      if (observation.promotedMemoryId) throw new Error('Observation is already promoted under a different event key');
      const at = now();
      const canonicalPromotion = JSON.stringify({ schema: 'thoth-mem.observation-promotion.v1', promotion: { observationId: observation.id } });
      const evidenceId = stableUuid(`observation-promotion-evidence:${projectId}:${input.eventKey}`);
      this.database.prepare('INSERT INTO evidence VALUES(?,?,?,?,?,?,?,?,?)').run(
        evidenceId, projectId, sessionId, 'observation_promotion', canonicalPromotion, hashContent(canonicalPromotion), null, at,
        JSON.stringify({ schema: 'thoth-mem.observation-promotion.v1' }),
      );
      const event = appendSessionEvent(this.database, sessionId, evidenceId, { actor: 'agent', authority: 'root_user', retentionClass: 'project', privacyClass: 'standard' });
      const proposed = observation.proposedMemory;
      const supersedesId = supersedeCurrentTopic(this.database, projectId, proposed.topicKey ?? null, at);
      const memoryId = stableUuid(`observation-memory:${observation.id}`);
      this.database.prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(
        memoryId, projectId, proposed.topicKey ?? null, proposed.kind, proposed.title, proposed.content, proposed.outcome ?? 'unknown', 'current', at, null, supersedesId, at,
      );
      for (const supportId of [...observation.supportIds, ...observation.review.supportIds]) {
        this.database.prepare("INSERT OR IGNORE INTO memory_evidence VALUES(?,?,'supports')").run(memoryId, supportId);
      }
      for (const sourceId of [observation.submissionEvidenceId, observation.review.evidenceId, evidenceId]) {
        this.database.prepare("INSERT OR IGNORE INTO memory_evidence VALUES(?,?,'derived_from')").run(memoryId, sourceId);
      }
      this.database.prepare('INSERT INTO observation_promotions VALUES(?,?,?,?)').run(observation.id, evidenceId, memoryId, at);
      this.database.prepare("INSERT INTO observation_receipts(project_id,operation,event_key,payload_hash,operation_evidence_id,observation_id,review_id,memory_id) VALUES(?,'promotion',?,?,?,?,?,?)").run(
        projectId, input.eventKey, payloadHash, evidenceId, observation.id, observation.review.id, memoryId,
      );
      const promoted = observationFromId(this.database, observation.id)!;
      const evidence = evidenceFromRow(this.database.prepare('SELECT * FROM evidence WHERE id=?').get(evidenceId) as Record<string, unknown>);
      const memory = memoryFromRow(this.database, this.database.prepare('SELECT * FROM memories WHERE id=?').get(memoryId) as Record<string, unknown>);
      return { operation: 'promotion', observation: promoted, review: promoted.review!, memory, evidence, event, projectId, sessionId, duplicate: false };
    }).immediate();
  }

  retract(input: { id: string; evidence: SaveMemoryInput['evidence'] }): MemoryRecord {
    validateEvidenceKind(input.evidence.kind);
    return this.database.transaction(() => {
      const row = this.database.prepare('SELECT * FROM memories WHERE id=?').get(input.id) as Record<string, unknown> | undefined;
      if (!row || row.status !== 'current') throw new Error('Memory is not current');
      const at = input.evidence.capturedAt ?? now(); const content = sanitizePrivateContent(input.evidence.content); if (!content.trim()) throw new Error('Evidence content is required after privacy filtering'); const evidenceId = randomUUID();
      this.database.prepare('INSERT INTO evidence VALUES(?,?,?,?,?,?,?,?,?)').run(evidenceId, row.project_id, null, input.evidence.kind, content, hashContent(content), input.evidence.sourceRef ?? null, at, JSON.stringify(input.evidence.metadata ?? {}));
      this.database.prepare("INSERT INTO memory_evidence VALUES(?,?,'contradicts')").run(input.id, evidenceId);
      this.database.prepare("UPDATE memories SET status='retracted',invalid_at=? WHERE id=?").run(at, input.id);
      return memoryFromRow(this.database, this.database.prepare('SELECT * FROM memories WHERE id=?').get(input.id) as Record<string, unknown>);
    })();
  }

  recall(input: RecallInput): RecallResult {
    // Resolve, rank, and label against one snapshot even if another process merges projects.
    return input.scope === undefined ? this.recallInScope(input) : this.database.transaction(() => this.recallInScope(input))();
  }

  private recallInScope(input: RecallInput): RecallResult {
    const totalStart = performance.now();
    const strategyId = input.lexicalStrategy ?? DEFAULT_LEXICAL_QUERY_STRATEGY;
    const limit = input.limit ?? 10;
    const plan = buildFtsQueryPlan(input.query, strategyId);
    const exactStart = performance.now();
    const project = resolveProjectIdentityKey(this.database, input.projectKey);
    const scoped = input.scope !== undefined;
    const budget = Math.min(input.budgetChars ?? (input.mode === 'context' ? 4000 : 1200), 20_000);
    const requested = scoped ? Math.max(0, Math.floor(budget)) : Math.max(64, budget);
    const correlationId = input.correlationId ?? randomUUID();
    if (!project && !scoped) {
      const stages: RecallDiagnosticStage[] = [
        { kind: 'exact', executed: true, elapsedMs: performance.now() - exactStart, rows: 0 },
        { kind: 'strict', executed: false, elapsedMs: 0, rows: 0, reason: 'project_not_found' },
        { kind: 'relaxed', executed: false, elapsedMs: 0, rows: 0, reason: 'project_not_found' },
        { kind: 'post_query', executed: false, elapsedMs: 0, rows: 0, reason: 'project_not_found' },
      ];
      const result = { items: [], budget: measure(requested, 0, 0, 0), lanes: { lexical: 'ready' as const, ...this.projections.effectiveStates() }, warnings: [], correlationId };
      this.recallObserver?.({ strategyId, configHash: plan?.configHash ?? null, planHash: plan?.planHash ?? null, totalElapsedMs: performance.now() - totalStart, stages, work: { rankedFtsRows: 0, fusedLexicalRows: 0, hydratedMemoryRows: 0, hydratedEvidenceLinks: 0, memoryHydrationStatements: 0, evidenceHydrationStatements: 0, snippetTokenChecks: 0, returnedRows: 0, sourceChars: 0, evidenceChars: 0, returnedChars: 0 }, result: { requestedLimit: limit, maxLexicalResults: plan?.maxLexicalResults ?? null, returnedCount: 0, budget: result.budget } });
      return result;
    }
    const currentIds = project ? projectGroupIds(this.database, project.id) : [];
    const warnings: string[] = [];
    const foreignScope = input.scope === 'all'
      ? projectIdReadScope(currentIds, true)
      : input.scope === undefined ? undefined : this.namedRecallScope(input.scope.projects, project?.id, warnings);
    const current = project ? this.rankRecallPool(input, plan, limit, projectIdReadScope(currentIds), exactStart) : undefined;
    const foreign = foreignScope ? this.rankRecallPool(input, plan, limit, foreignScope, performance.now()) : undefined;
    const stages = current?.stages ?? foreign?.stages ?? [];
    if (current && foreign) {
      for (const [index, stage] of stages.entries()) {
        const other = foreign.stages[index]!;
        stage.elapsedMs += other.elapsedMs;
        stage.rows += other.rows;
        stage.executed ||= other.executed;
        if (stage.executed) delete stage.reason;
      }
    }

    const postStart = performance.now();
    const currentRows = current?.rows ?? [];
    const foreignRows = foreign?.rows ?? [];
    const rankedRows = [...currentRows, ...foreignRows];
    const rankedFtsRows = (current?.rankedFtsRows ?? 0) + (foreign?.rankedFtsRows ?? 0);
    const fusedLexicalRows = rankedRows.filter((row) => row.lane === 'lexical').length;
    const selectedIds = rankedRows.map((row) => String(row.id));
    const selectedRows = selectedIds.length === 0
      ? []
      : this.database.prepare(`SELECT * FROM memories WHERE id IN (${selectedIds.map(() => '?').join(',')})`).all(...selectedIds) as Array<Record<string, unknown>>;
    const hydration = hydrateMemoryRows(this.database, selectedRows);
    const sourceChars = selectedRows.reduce((sum, row) => sum + String(row.content).length, 0);
    const evidenceChars = hydration.evidenceChars;
    const currentItems: RecallItem[] = [];
    const foreignItems: RecallItem[] = [];
    const labels = new Map<string, NonNullable<RecallItem['project']>>();
    let snippetTokenChecks = 0;

    const labelFor = (id: string): NonNullable<RecallItem['project']> => {
      const cached = labels.get(id);
      if (cached) return cached;
      const { key, name } = projectIdentityFromId(this.database, canonicalProjectId(this.database, id));
      const label = { key, name };
      labels.set(id, label);
      return label;
    };
    const deliver = (rows: typeof rankedRows, items: RecallItem[], quota: number, remaining: number): number => {
      while (items.length < quota && items.length < rows.length) {
        if (remaining < 32) break;
        const row = rows[items.length]!;
        const record = hydration.records.get(String(row.id));
        if (!record) throw new Error('Ranked memory disappeared during hydration');
        const allowance = Math.min(remaining, input.mode === 'context' ? 1000 : 240);
        const { snippet, tokenChecks } = surgicalSnippetWithMetrics(record.content, input.query, allowance);
        snippetTokenChecks += tokenChecks;
        remaining -= snippet.length;
        items.push({ id: record.id, title: record.title, kind: record.kind, topicKey: record.topicKey, outcome: record.outcome, status: record.status, snippet, ...(input.mode === 'context' ? { content: snippet } : {}), score: Number(row.raw_score) + (record.status === 'current' ? 1 : 0) + (record.outcome === 'failed' ? -0.25 : 0), scoreComponents: { exact: row.lane === 'structured' ? 1 : 0, lexical: Number(row.raw_score), temporal: record.status === 'current' ? 1 : 0 }, lane: row.lane as RecallItem['lane'], evidenceIds: record.evidenceIds, ...(scoped ? { project: labelFor(record.projectId) } : {}) });
      }
      return remaining;
    };
    if (!scoped || foreignRows.length === 0 || (limit === 1 && currentRows.length > 0)) {
      deliver(currentRows, currentItems, currentRows.length, requested);
    } else if (currentRows.length === 0) {
      deliver(foreignRows, foreignItems, limit, requested);
    } else {
      const currentQuota = Math.ceil(limit / 2);
      const foreignQuota = limit - currentQuota;
      const currentBudget = Math.ceil(requested / 2);
      const currentSpare = deliver(currentRows, currentItems, currentQuota, currentBudget);
      const foreignSpare = deliver(foreignRows, foreignItems, foreignQuota, requested - currentBudget);

      // Share spare characters without lending either pool's reserved slots yet.
      let spare = deliver(currentRows, currentItems, currentQuota, currentSpare + foreignSpare);
      spare = deliver(foreignRows, foreignItems, foreignQuota, spare);

      // Now lend any unused item slots with the remaining characters.
      spare = deliver(currentRows, currentItems, limit - foreignItems.length, spare);
      deliver(foreignRows, foreignItems, limit - currentItems.length, spare);
    }
    const items = [...currentItems, ...foreignItems];
    const returned = items.reduce((sum, item) => sum + item.snippet.length, 0);
    if (scoped && items.length === 0) warnings.unshift('budget_exhausted');
    if (returned < sourceChars) warnings.unshift('payload_truncated');
    const result = { items, budget: measure(requested, sourceChars, evidenceChars, returned), lanes: { lexical: 'ready' as const, ...this.projections.effectiveStates() }, warnings, correlationId };
    stages.push({ kind: 'post_query', executed: true, elapsedMs: performance.now() - postStart, rows: rankedRows.length });
    this.recallObserver?.({
      strategyId,
      configHash: plan?.configHash ?? null,
      planHash: plan?.planHash ?? null,
      totalElapsedMs: performance.now() - totalStart,
      stages,
      work: { rankedFtsRows, fusedLexicalRows, hydratedMemoryRows: selectedRows.length, hydratedEvidenceLinks: hydration.evidenceLinks, memoryHydrationStatements: selectedRows.length > 0 ? 1 : 0, evidenceHydrationStatements: selectedRows.length > 0 ? 1 : 0, snippetTokenChecks, returnedRows: items.length, sourceChars, evidenceChars, returnedChars: returned },
      result: { requestedLimit: limit, maxLexicalResults: plan?.maxLexicalResults ?? null, returnedCount: items.length, budget: result.budget },
    });
    return result;
  }

  private namedRecallScope(keys: string[], currentId: string | undefined, warnings: string[]) {
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > 10 || keys.some((key) => typeof key !== 'string')) {
      throw new Error('scope.projects must contain 1 to 10 project keys');
    }
    const canonicalIds = new Set<string>();
    for (const key of new Set(keys)) {
      const project = resolveProjectIdentityKey(this.database, key);
      if (!project) warnings.push(`project_not_found:${key}`);
      else if (project.id !== currentId) canonicalIds.add(project.id);
    }
    if (canonicalIds.size === 0) return undefined;
    return projectIdReadScope([...canonicalIds].flatMap((id) => projectGroupIds(this.database, id)));
  }

  private rankRecallPool(input: RecallInput, plan: LexicalQueryPlan | null, limit: number, scope: ReturnType<typeof projectReadScope>, exactStart: number) {
    const stages: RecallDiagnosticStage[] = [];
    const projectFilter = scope.where('m.project_id');
    const exact = this.database.prepare(`SELECT m.id,m.created_at,1000 AS raw_score,'structured' AS lane FROM memories m WHERE ${projectFilter} AND (m.id=? OR m.topic_key=?) ${input.history ? '' : "AND m.status='current'"} ORDER BY m.created_at DESC,m.id ASC LIMIT ?`).all(scope.parameter, input.query, input.query, limit) as Array<Record<string, unknown>>;
    stages.push({ kind: 'exact', executed: true, elapsedMs: performance.now() - exactStart, rows: exact.length });
    const unique = new Map<string, Record<string, unknown>>();
    for (const row of exact) {
      if (unique.size === limit) break;
      unique.set(String(row.id), row);
    }
    let rankedFtsRows = 0;
    if (plan?.fusion && plan.strategyId === STABLE_LEXICAL_QUERY_STRATEGY) {
      this.stableLexicalRanker.beginQuery(input.query);
      const exactIds = [...unique.keys()];
      const lexicalLimit = Math.min(limit - unique.size, plan.maxLexicalResults ?? limit);
      const cohortRows: Array<{ cohort_sequence: number }> = [{ cohort_sequence: 0 }];
      const lexicalRows: Array<Record<string, unknown>> = [];
      const stageMetrics = new Map<'strict' | 'relaxed', { elapsedMs: number; rows: number; executed: boolean }>();
      for (const kind of ['strict', 'relaxed'] as const) stageMetrics.set(kind, { elapsedMs: 0, rows: 0, executed: false });

      for (const { cohort_sequence: cohortSequence } of cohortRows) {
        if (lexicalRows.length >= lexicalLimit) break;
        const lexicalLists = new Map<'strict' | 'relaxed', Array<Record<string, unknown>>>();
        for (const kind of ['strict', 'relaxed'] as const) {
          const stage = plan.stages.find((candidate) => candidate.kind === kind);
          if (!stage) continue;
          const stageStart = performance.now();
          const exclusionSql = exactIds.length > 0 ? `AND m.id NOT IN (${exactIds.map(() => '?').join(',')})` : '';
          const stageLimit = Math.min(lexicalLimit - lexicalRows.length, plan.maxStageResults ?? lexicalLimit);
          const lexical = this.database.prepare(`
            WITH imported_cohorts AS (
              SELECT lir.memory_id,min(lic.cohort_sequence) AS cohort_sequence
              FROM legacy_import_rows lir
              JOIN legacy_import_cohorts lic ON lic.import_id=lir.import_id
              WHERE lir.disposition='imported' AND lir.memory_id IS NOT NULL
              GROUP BY lir.memory_id
            )
            SELECT m.id,m.created_at,thoth_stable_rank(?,m.id,m.title,m.content,coalesce(m.topic_key,'')) AS raw_score,'lexical' AS lane
            FROM memory_fts
            JOIN memories m ON m.id=memory_fts.memory_id
            LEFT JOIN imported_cohorts ic ON ic.memory_id=m.id
            WHERE memory_fts MATCH ? AND ${projectFilter} ${input.history ? '' : "AND m.status='current'"}
              AND coalesce(ic.cohort_sequence,0)=? ${exclusionSql}
            ORDER BY raw_score DESC,m.created_at DESC,m.id ASC
            LIMIT ?
          `).all(input.query, stage.query, scope.parameter, cohortSequence, ...exactIds, stageLimit) as Array<Record<string, unknown>>;
          const metrics = stageMetrics.get(kind)!;
          metrics.elapsedMs += performance.now() - stageStart;
          metrics.rows += lexical.length;
          metrics.executed = true;
          rankedFtsRows += lexical.length;
          lexicalLists.set(kind, lexical);
        }
        lexicalRows.push(...fuseLexicalRanks(lexicalLists, plan.fusion, lexicalLimit - lexicalRows.length));
        if (cohortSequence === 0 && lexicalRows.length < lexicalLimit) {
          cohortRows.push(...this.database.prepare(`
            SELECT DISTINCT lic.cohort_sequence
            FROM legacy_import_cohorts lic
            JOIN legacy_import_rows lir ON lir.import_id=lic.import_id AND lir.disposition='imported' AND lir.memory_id IS NOT NULL
            JOIN memories m ON m.id=lir.memory_id
            WHERE ${projectFilter}
            ORDER BY lic.cohort_sequence
          `).all(scope.parameter) as Array<{ cohort_sequence: number }>);
        }
      }

      for (const kind of ['strict', 'relaxed'] as const) {
        const stage = plan.stages.find((candidate) => candidate.kind === kind);
        const metrics = stageMetrics.get(kind)!;
        if (!stage) stages.push({ kind, executed: false, elapsedMs: 0, rows: 0, reason: 'not_planned' });
        else if (lexicalLimit === 0) stages.push({ kind, executed: false, elapsedMs: 0, rows: 0, reason: 'limit_satisfied' });
        else stages.push({ kind, executed: metrics.executed, elapsedMs: metrics.elapsedMs, rows: metrics.rows, ...(!metrics.executed ? { reason: 'limit_satisfied' as const } : {}) });
      }
      for (const row of lexicalRows) unique.set(String(row.id), row);
    } else if (plan?.fusion) {
      const exactIds = [...unique.keys()];
      const lexicalLists = new Map<'strict' | 'relaxed', Array<Record<string, unknown>>>();
      for (const kind of ['strict', 'relaxed'] as const) {
        const stage = plan.stages.find((candidate) => candidate.kind === kind);
        if (!stage) {
          stages.push({ kind, executed: false, elapsedMs: 0, rows: 0, reason: 'not_planned' });
          continue;
        }
        if (unique.size === limit) {
          stages.push({ kind, executed: false, elapsedMs: 0, rows: 0, reason: 'limit_satisfied' });
          continue;
        }
        const stageStart = performance.now();
        const exclusionSql = exactIds.length > 0 ? `AND m.id NOT IN (${exactIds.map(() => '?').join(',')})` : '';
        const stageLimit = Math.min(limit - unique.size, plan.maxStageResults ?? limit);
        const lexical = this.database.prepare(`SELECT m.id,m.created_at,-bm25(memory_fts) AS raw_score,'lexical' AS lane FROM memory_fts JOIN memories m ON m.id=memory_fts.memory_id WHERE memory_fts MATCH ? AND ${projectFilter} ${input.history ? '' : "AND m.status='current'"} ${exclusionSql} ORDER BY raw_score DESC,m.created_at DESC,m.id ASC LIMIT ?`).all(stage.query, scope.parameter, ...exactIds, stageLimit) as Array<Record<string, unknown>>;
        rankedFtsRows += lexical.length;
        lexicalLists.set(kind, lexical);
        stages.push({ kind, executed: true, elapsedMs: performance.now() - stageStart, rows: lexical.length });
      }

      const lexicalLimit = Math.min(limit - unique.size, plan.maxLexicalResults ?? limit);
      for (const row of fuseLexicalRanks(lexicalLists, plan.fusion, lexicalLimit)) unique.set(String(row.id), row);
    } else {
      for (const kind of ['strict', 'relaxed'] as const) {
        const stage = plan?.stages.find((candidate) => candidate.kind === kind);
        if (!stage) {
          stages.push({ kind, executed: false, elapsedMs: 0, rows: 0, reason: plan ? 'not_planned' : 'empty_query' });
          continue;
        }
        if (unique.size === limit) {
          stages.push({ kind, executed: false, elapsedMs: 0, rows: 0, reason: 'limit_satisfied' });
          continue;
        }
        const stageStart = performance.now();
        const excludedIds = [...unique.keys()];
        const exclusionSql = excludedIds.length > 0 ? `AND m.id NOT IN (${excludedIds.map(() => '?').join(',')})` : '';
        const stageLimit = Math.min(limit - unique.size, plan?.maxLexicalResults ?? limit);
        const lexical = this.database.prepare(`SELECT m.id,m.created_at,-bm25(memory_fts) AS raw_score,'lexical' AS lane FROM memory_fts JOIN memories m ON m.id=memory_fts.memory_id WHERE memory_fts MATCH ? AND ${projectFilter} ${input.history ? '' : "AND m.status='current'"} ${exclusionSql} ORDER BY raw_score DESC,m.created_at DESC,m.id ASC LIMIT ?`).all(stage.query, scope.parameter, ...excludedIds, stageLimit) as Array<Record<string, unknown>>;
        rankedFtsRows += lexical.length;
        stages.push({ kind, executed: true, elapsedMs: performance.now() - stageStart, rows: lexical.length });
        for (const row of lexical) {
          if (unique.size === limit) break;
          if (!unique.has(String(row.id))) unique.set(String(row.id), row);
        }
      }
    }
    return { rows: [...unique.values()], rankedFtsRows, stages };
  }

  get(input: { id: string; history?: boolean }): { record: MemoryRecord | EvidenceRecord | SessionSummaryRecord | ObservationRecord; lineage: Array<MemoryRecord | SessionSummaryRecord | ObservationRecord> } {
    const observation = observationFromId(this.database, input.id);
    if (observation) {
      const lineage: ObservationRecord[] = [observation];
      if (input.history) {
        let id = observation.predecessorId;
        while (id) {
          const item = observationFromId(this.database, id);
          if (!item) break;
          lineage.push(item);
          id = item.predecessorId;
        }
      }
      return { record: observation, lineage };
    }
    const summary = sessionSummaryFromId(this.database, input.id);
    if (summary) {
      const lineage: SessionSummaryRecord[] = [summary];
      if (input.history) {
        let id = summary.supersedesId;
        while (id) {
          const item = sessionSummaryFromId(this.database, id);
          if (!item) break;
          lineage.push(item);
          id = item.supersedesId;
        }
      }
      return { record: summary, lineage };
    }
    const memoryRow = this.database.prepare('SELECT * FROM memories WHERE id=?').get(input.id) as Record<string, unknown> | undefined;
    if (memoryRow) {
      const record = memoryFromRow(this.database, memoryRow); const lineage: MemoryRecord[] = [record];
      if (input.history) { let id = record.supersedesId; while (id) { const row = this.database.prepare('SELECT * FROM memories WHERE id=?').get(id) as Record<string, unknown> | undefined; if (!row) break; const item = memoryFromRow(this.database, row); lineage.push(item); id = item.supersedesId; } }
      return { record, lineage };
    }
    const evidenceRow = this.database.prepare('SELECT * FROM evidence WHERE id=?').get(input.id) as Record<string, unknown> | undefined;
    if (!evidenceRow) throw new Error(`id: no memory, summary, observation, or evidence record exists for ${JSON.stringify(input.id)}; send an id returned by a prior tool result`);
    return { record: evidenceFromRow(evidenceRow), lineage: [] };
  }

  projectSummaries(input: { projectKey: string; rootSessionKey?: string; harness?: LifecycleInput['harness']; history?: boolean; budgetChars?: number }): { items: Array<SessionSummaryRecord & { truncated?: true }>; requestedChars: number; returnedChars: number; truncated: boolean } {
    if ((input.rootSessionKey && !input.harness) || (!input.rootSessionKey && input.harness)) throw new Error(input.rootSessionKey ? 'root_session_key supplied without harness' : 'harness supplied without root_session_key');
    const requestedChars = Math.max(64, Math.min(input.budgetChars ?? 4_000, 20_000));
    const project = resolveProjectIdentityKey(this.database, input.projectKey);
    if (!project) return { items: [], requestedChars, returnedChars: 0, truncated: false };
    const scope = projectReadScope(this.database, project.id);
    const filter = projectSessionFilter(scope, input);
    const rows = this.database.prepare(`SELECT id FROM session_summaries WHERE ${scope.where('project_id')} ${filter.sql} ${input.history ? '' : "AND status='current'"} ORDER BY source_sequence_to DESC,created_at DESC,id`).all(scope.parameter, ...filter.parameters) as Array<{ id: string }>;
    const items: Array<SessionSummaryRecord & { truncated?: true }> = [];
    let returnedChars = 0;
    for (const row of rows) {
      const record = sessionSummaryFromId(this.database, row.id)!;
      const size = JSON.stringify(record).length;
      const remaining = requestedChars - returnedChars;
      if (size <= remaining) {
        items.push(record);
        returnedChars += size;
        continue;
      }
      const bounded: SessionSummaryRecord & { truncated: true } = { ...record, claims: [], truncated: true };
      if (JSON.stringify(bounded).length > remaining) break;
      for (const claim of record.claims) {
        const lastClaim = { ...claim };
        bounded.claims.push(lastClaim);
        if (JSON.stringify(bounded).length <= remaining) continue;
        // Search code-point prefixes against serialized size, including JSON escapes.
        const points = Array.from(claim.content);
        let low = 0;
        let high = points.length;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          lastClaim.content = points.slice(0, middle).join('');
          if (JSON.stringify(bounded).length <= remaining) low = middle;
          else high = middle - 1;
        }
        if (low === 0) bounded.claims.pop();
        else lastClaim.content = points.slice(0, low).join('');
        break;
      }
      items.push(bounded);
      returnedChars += JSON.stringify(bounded).length;
      return { items, requestedChars, returnedChars, truncated: true };
    }
    return { items, requestedChars, returnedChars, truncated: items.length < rows.length };
  }

  context(input: ContextInput, selection: ContextSelection = 'explicit'): ContextResult {
    if ((input.rootSessionKey && !input.harness) || (!input.rootSessionKey && input.harness)) throw new Error(`Supply both root_session_key and harness for session context, or omit both for project context; ${input.rootSessionKey ? 'root_session_key supplied without harness' : 'harness supplied without root_session_key'}`);
    const requested = Math.max(64, Math.min(input.budgetChars ?? 4000, 20_000));
    const correlationId = input.correlationId ?? randomUUID();
    const lanes = { lexical: 'ready' as const, ...this.projections.effectiveStates() };
    const project = resolveProjectIdentityKey(this.database, input.projectKey);
    if (!project) return { items: [], selectedSummaryIds: [], selectedMemoryIds: [], selectedRecordIds: [], budget: measure(requested, 0, 0, 0), lanes, warnings: [], correlationId };

    const scope = projectReadScope(this.database, project.id);
    const items: ContextResult['items'] = [];
    let remaining = requested;
    let sourceChars = 0;
    let evidenceChars = 0;
    const explicitSession = selection === 'explicit' && Boolean(input.rootSessionKey);
    // Recovery excludes only the current canonical session. The same pair on a merged owner is historical.
    const currentSessionId = !explicitSession && input.rootSessionKey && input.harness
      ? (this.database.prepare('SELECT id FROM sessions WHERE project_id=? AND root_session_key=? AND harness=?').pluck().get(project.id, input.rootSessionKey, input.harness) as string | undefined) ?? null
      : null;
    const previous = explicitSession ? undefined : previousSessionByActivity(this.database, scope, currentSessionId);
    let selected: { id: string } | undefined;
    if (explicitSession) {
      const filter = projectSessionFilter(scope, input);
      selected = this.database.prepare(`SELECT id FROM session_summaries WHERE ${scope.where('project_id')} ${filter.sql} AND status='current' ORDER BY source_sequence_to DESC,created_at DESC,id LIMIT 1`).get(scope.parameter, ...filter.parameters) as { id: string } | undefined;
    } else if (previous) {
      selected = this.database.prepare("SELECT id FROM session_summaries WHERE session_id=? AND status='current' ORDER BY source_sequence_to DESC,created_at DESC,id LIMIT 1").get(previous.id) as { id: string } | undefined;
    }
    let summary = selected ? sessionSummaryFromId(this.database, selected.id)! : null;
    if (previous && (!summary || summary.coverage.toSequence < previous.watermark)) {
      summary = this.deriveAndPersistSessionSummary(previous.id) ?? summary;
    }
    const appendSummary = (): void => {
      const record = summary;
      if (!record) return;
      const claimOrder = ['objective', 'completed', 'decision', 'verification', 'changed_surface', 'pending', 'blocker', 'next_action'] as const;
      const orderedClaims = record.claims.slice().sort((left, right) => claimOrder.indexOf(left.kind) - claimOrder.indexOf(right.kind));
      const nextActions = orderedClaims.filter((claim) => claim.kind === 'next_action');
      const selectedClaims: SummaryContextItem['claims'] = [];
      let claimChars = nextActions.reduce((sum, claim) => sum + [...claim.content].length, 0);
      if (claimChars <= Math.min(remaining, 700)) {
        for (const claim of orderedClaims) {
          if (claim.kind === 'next_action') continue;
          const size = [...claim.content].length;
          if (claimChars + size > Math.min(remaining, 700)) continue;
          selectedClaims.push({ kind: claim.kind, content: claim.content, ...(claim.outcome ? { outcome: claim.outcome } : {}) });
          claimChars += size;
        }
        selectedClaims.push(...nextActions.map((claim) => ({ kind: claim.kind, content: claim.content, ...(claim.outcome ? { outcome: claim.outcome } : {}) })));
      }
      const fullSummaryChars = record.claims.reduce((sum, claim) => sum + claim.content.length, 0);
      sourceChars += fullSummaryChars;
      evidenceChars += Number((this.database.prepare('SELECT length(content) AS value FROM evidence WHERE id=?').get(record.submissionEvidenceId) as { value: number }).value);
      const snippet = selectedClaims.map((claim) => `${claim.kind.replace('_', ' ')}: ${claim.content}`).join(' ');
      if (snippet && snippet.length <= remaining) {
        items.push({ recordType: 'summary', id: record.id, version: record.version, coverage: record.coverage, snippet, status: 'current', score: 200, submissionEvidenceId: record.submissionEvidenceId, claims: selectedClaims });
        remaining -= snippet.length;
      }
    };

    const rows = this.database.prepare(`
      SELECT m.*,
        CASE
          WHEN kind='handoff' AND handoff_rank=1 THEN 0
          WHEN kind IN ('decision','convention') THEN 1
          WHEN kind='failure' AND outcome IN ('failed','mixed') THEN 2
          WHEN kind='failure' THEN 3
          WHEN kind='project_structure' THEN 4
          WHEN kind='handoff' THEN 6
          ELSE 5
        END AS continuation_priority
      FROM (
        -- Only the newest open handoff leads; older unclosed handoffs must not crowd it.
        SELECT *, CASE WHEN kind='handoff' THEN ROW_NUMBER() OVER (PARTITION BY kind='handoff' ORDER BY created_at DESC,id ASC) END AS handoff_rank
        FROM memories c
        WHERE ${scope.where('c.project_id')} AND status='current'
          -- A non-handoff memory that supersedes a handoff only records its closure; keep it out of continuation.
          AND NOT (kind<>'handoff' AND EXISTS (SELECT 1 FROM memories h WHERE h.id=c.supersedes_id AND h.kind='handoff'))
      ) m
      ORDER BY continuation_priority,created_at DESC,id ASC
      LIMIT 20
    `).all(scope.parameter) as Array<Record<string, unknown>>;
    sourceChars += rows.reduce((sum, row) => sum + String(row.content).length, 0);
    const appendMemory = (row: Record<string, unknown>): void => {
      if (remaining < 32) return;
      const record = memoryFromRow(this.database, row);
      const perItemLimit = record.kind === 'handoff'
        ? 1_200
        : record.kind === 'decision' || record.kind === 'convention' || record.kind === 'failure'
          ? 700
          : record.kind === 'project_structure' ? 500 : 400;
      const snippet = surgicalSnippet(record.content, '', Math.min(perItemLimit, remaining));
      remaining -= snippet.length;
      const priority = Number(row.continuation_priority);
      items.push({
        id: record.id,
        title: record.title,
        kind: record.kind,
        topicKey: record.topicKey,
        outcome: record.outcome,
        status: record.status,
        snippet,
        content: snippet,
        score: 100 - priority,
        scoreComponents: { exact: 0, lexical: 0, temporal: 1 },
        lane: 'structured',
        evidenceIds: record.evidenceIds,
      });
    };
    // Explicit session reads retain summary-first selection; recovery leads with the newest open handoff.
    if (!explicitSession && Number(rows[0]?.continuation_priority) === 0) appendMemory(rows.shift()!);
    appendSummary();
    for (const row of rows) appendMemory(row);
    const returned = items.reduce((sum, item) => sum + item.snippet.length, 0);
    evidenceChars += items.reduce((sum, item) => sum + (isSummaryContextItem(item) ? 0 : Number((this.database.prepare('SELECT coalesce(sum(length(content)),0) AS value FROM evidence WHERE id IN (SELECT evidence_id FROM memory_evidence WHERE memory_id=?)').get(item.id) as { value: number }).value)), 0);
    const selectedSummaryIds = items.filter(isSummaryContextItem).map((item) => item.id);
    const selectedMemoryIds = items.filter((item): item is RecallItem => !isSummaryContextItem(item)).map((item) => item.id);
    return { items, selectedSummaryIds, selectedMemoryIds, selectedRecordIds: items.map((item) => item.id), budget: measure(requested, sourceChars, evidenceChars, returned), lanes, warnings: returned < sourceChars ? ['payload_truncated'] : [], correlationId };
  }

  /** Internal lifecycle/recovery seam; accepts an existing session, never root authority. */
  deriveAndPersistSessionSummary(sessionId: string): SessionSummaryRecord | null {
    return this.database.transaction(() => {
      const session = this.database.prepare('SELECT project_id,root_session_key,harness FROM sessions WHERE id=?').get(sessionId) as { project_id: string; root_session_key: string; harness: LifecycleInput['harness'] } | undefined;
      if (!session) return null;
      const watermark = sessionActivityWatermark(this.database, sessionId);
      const current = this.database.prepare("SELECT id,source_sequence_to FROM session_summaries WHERE session_id=? AND status='current'").get(sessionId) as { id: string; source_sequence_to: number } | undefined;
      if (current && current.source_sequence_to >= watermark) return sessionSummaryFromId(this.database, current.id);
      const project = projectIdentityFromId(this.database, session.project_id);
      // A merged source session is historical. New writes would open a different canonical session,
      // whose summary cannot cite this source session's evidence.
      if (resolveProjectIdentityKey(this.database, project.key)?.id !== project.id) return current ? sessionSummaryFromId(this.database, current.id) : null;
      const summary = deriveSessionSummary(this.database, sessionId, watermark);
      if (!summary) return null;
      return this.persistDerivedSessionSummary(project, { id: sessionId, rootSessionKey: session.root_session_key, harness: session.harness }, summary);
    })();
  }

  private persistDerivedSessionSummary(project: LifecycleInput['project'], session: SessionIdentityInput & { id: string }, summary: SessionSummaryInput): SessionSummaryRecord {
    return this.persistSessionSummary(project, session, `derived-summary:${session.id}:${summary.coverage.toSequence}`, summary);
  }

  private persistSessionSummary(project: LifecycleInput['project'], session: SessionIdentityInput, eventKey: string, summary: SessionSummaryInput): SessionSummaryRecord {
    const canonical = canonicalizeSessionSummary(summary);
    const submitted = this.save({ project, session, eventKey, evidence: { kind: 'session_summary', content: canonical.canonicalJson } });
    return insertSessionSummaryProjection(this.database, {
      projectId: submitted.projectId, sessionId: submitted.sessionId!, submissionEvidenceId: submitted.evidence.id,
      summary: canonical.input, createdAt: submitted.evidence.capturedAt,
    });
  }

  /** Only an internal caller that has verified native admission may pass true. */
  lifecycle(input: LifecycleInput, fingerprintsAdmitted = false): LifecycleResult {
    requireCanonicalValue('operation', LIFECYCLE_OPERATION_VALUES, input.operation);
    requireCanonicalValue('harness', HARNESS_VALUES, input.harness);
    const canonicalSummary = input.summary ? canonicalizeSessionSummary(input.summary) : null;
    if (canonicalSummary && input.operation !== 'checkpoint_pre_compact' && input.operation !== 'finalize') throw new Error(`summary is only valid for operation="checkpoint_pre_compact" or operation="finalize"; received operation="${input.operation}"`);
    if (canonicalSummary && input.identityConfidence === 'degraded') throw new Error('A verified root identity is required to submit a summary');
    const admitFingerprints = fingerprintsAdmitted && input.identityConfidence !== 'degraded' && input.project.fingerprints !== undefined;
    const apply = this.database.transaction(() => {
      const projectId = ensureProject(this.database, input.project, admitFingerprints);
      const scope = projectReadScope(this.database, projectId);
      const session = resolveSession(this.database, projectId, input);
      const sessionId = session.id;
      const storedProject = projectIdentityFromId(this.database, projectId);
      const lifecycleContent = sanitizePrivateContent(input.content ?? '');
      const payloadHash = canonicalSummary ? hashContent(JSON.stringify({ content: lifecycleContent, summary: canonicalSummary.canonicalJson })) : hashContent(lifecycleContent);
      const receipt = uniqueReceipt(this.database.prepare<[string, string, string, string, string], {
        project_id: string; payload_hash: string; outcome: LifecycleResult['outcome']; evidence_id: string | null; summary_id: string | null;
      }>(`
        SELECT project_id,payload_hash,outcome,evidence_id,summary_id FROM lifecycle_receipts
        WHERE ${scope.where('project_id')} AND harness=? AND root_session_key=? AND event_key=? AND operation=? LIMIT 2
      `).all(scope.parameter, input.harness, input.rootSessionKey, input.eventKey, input.operation), 'Lifecycle');
      const recovery = (outcome: LifecycleResult['outcome']): NonNullable<LifecycleResult['recovery']> => {
        const contextInput = { projectKey: input.project.key, rootSessionKey: input.rootSessionKey, harness: input.harness };
        const briefing = outcome === 'confirmed' ? this.context(contextInput, 'recovery') : null;
        const rendered = renderContinuation({
          rootSessionKey: input.rootSessionKey,
          projectKey: input.project.key,
          projectName: storedProject.name,
          items: briefing?.items ?? [],
        });
        const items = rendered.selectedItems;
        return {
          context: rendered.context,
          items,
          selectedSummaryIds: rendered.selectedSummaryIds,
          selectedMemoryIds: rendered.selectedMemoryIds,
          selectedRecordIds: rendered.selectedRecordIds,
          sources: [...new Set(items.flatMap((item) => isSummaryContextItem(item) ? [item.id, item.submissionEvidenceId] : [item.id, ...item.evidenceIds]))],
          budget: briefing?.budget ?? measure(4_000, 0, 0, 0),
          rendering: rendered.measurements,
        };
      };
      const result = (outcome: LifecycleResult['outcome'], duplicate: boolean, evidenceId: string | null, summaryId: string | null,
        originalProjectId = projectId, originalSessionId = sessionId): LifecycleResult => {
        const delivered = input.operation === 'recover' || input.operation === 'guide_post_compact' ? recovery(outcome) : undefined;
        return {
          outcome,
          duplicate,
          projectId: originalProjectId,
          projectKey: input.project.key,
          projectName: storedProject.name,
          sessionId: originalSessionId,
          evidenceId,
          event: evidenceId ? eventForEvidence(this.database, evidenceId) : null,
          summaryId,
          ...(delivered ? { recovery: delivered } : {}),
          capability: { hookExecuted: true, memoryConfirmed: outcome === 'confirmed', contextDelivered: Boolean(delivered?.selectedRecordIds.length), modelConsumed: false },
        };
      };
      if (receipt) {
        if (receipt.payload_hash !== payloadHash) throw new Error(`event_key was reused with different content/summary for operation="${input.operation}"; retries with the same event_key must resend identical content/summary`);
        const original = resolveSession(this.database, receipt.project_id, input);
        const evidenceMatches = !receipt.evidence_id || this.database.prepare('SELECT 1 FROM evidence WHERE id=? AND project_id=? AND session_id=?').get(receipt.evidence_id, receipt.project_id, original.id);
        const summaryMatches = !receipt.summary_id || this.database.prepare('SELECT 1 FROM session_summaries WHERE id=? AND project_id=? AND session_id=?').get(receipt.summary_id, receipt.project_id, original.id);
        if (!original.exists || !evidenceMatches || !summaryMatches) throw new Error('Lifecycle receipt has a different session identity');
        return result(receipt.outcome, true, receipt.evidence_id, receipt.summary_id, receipt.project_id, original.id);
      }
      const outcome = input.identityConfidence === 'degraded' ? 'degraded' : 'confirmed';
      const activity = input.operation === 'checkpoint_pre_compact' || input.operation === 'guide_post_compact' || (input.operation === 'capture_root' && Boolean(lifecycleContent.trim()));
      // Keep fresh no-op sessions lazy, but a verified resumed root gets a new
      // canonical session without modifying its historical source session.
      if (!session.exists) {
        const resumesSession = outcome === 'confirmed' && (input.operation === 'enroll' || input.operation === 'recover')
          && this.database.prepare(`SELECT 1 FROM sessions WHERE ${scope.where('project_id')} AND harness=? AND root_session_key=? LIMIT 1`)
            .get(scope.parameter, input.harness, input.rootSessionKey);
        if (!activity && !resumesSession) return result(outcome, false, null, null);
        ensureSession(this.database, projectId, input);
      }
      let evidenceId: string | null = null;
      let summaryId: string | null = null;
      let summaryToPersist = canonicalSummary?.input ?? null;
      const hostCompaction = input.operation === 'guide_post_compact';
      // Internal save keys must not collapse distinct lifecycle operations.
      const activityKey = `lifecycle-v2:${JSON.stringify([input.harness, input.rootSessionKey, input.eventKey, input.operation])}`;
      if (outcome === 'confirmed' && (input.operation === 'capture_root' || input.operation === 'checkpoint_pre_compact' || hostCompaction) && lifecycleContent.trim()) {
        const checkpoint = input.operation !== 'capture_root';
        const saved = this.save({ project: input.project, session: { rootSessionKey: input.rootSessionKey, harness: input.harness }, eventKey: activityKey, evidence: { kind: checkpoint ? 'checkpoint' : 'root_prompt', content: lifecycleContent, ...(hostCompaction ? { metadata: { source: 'host_compaction' } } : {}) } });
        evidenceId = saved.evidence.id;
        if (hostCompaction && saved.event) {
          const parsed = buildDerivedSessionSummary(saved.event.sequence, parseHostCompactionClaims(saved.evidence.content).map((claim) => ({ ...claim, supportIds: [saved.evidence.id] })));
          summaryToPersist = parsed;
        }
      }
      if (summaryToPersist) {
        const record = this.persistSessionSummary(input.project, { rootSessionKey: input.rootSessionKey, harness: input.harness }, `${activityKey}:summary`, summaryToPersist);
        summaryId = record.id;
        evidenceId ??= record.submissionEvidenceId;
      } else if (outcome === 'confirmed' && (input.operation === 'checkpoint_pre_compact' || input.operation === 'finalize')) {
        const derived = this.deriveAndPersistSessionSummary(sessionId);
        summaryId = derived?.id ?? null;
        evidenceId ??= derived?.submissionEvidenceId ?? null;
      }
      this.database.prepare('INSERT INTO lifecycle_receipts(harness,project_id,root_session_key,event_key,operation,payload_hash,outcome,confirmed_at,diagnostic_code,evidence_id,summary_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(input.harness, projectId, input.rootSessionKey, input.eventKey, input.operation, payloadHash, outcome, outcome === 'confirmed' ? now() : null, outcome === 'degraded' ? 'identity_unconfirmed' : null, evidenceId, summaryId);
      return result(outcome, false, evidenceId, summaryId);
    });
    // Serialize admission and receipt lookup with merges and other writers.
    return apply.immediate();
  }
}
