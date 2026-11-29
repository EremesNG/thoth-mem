import { createHash } from 'node:crypto';
import { basename } from 'node:path';

import { MEMORY_KIND_VALUES, type ContextItem, type Harness, type LifecycleResult, type ProjectIdentityInput, type SummaryContextItem } from '../memory-core/contracts.js';
import { EMPTY_RECOVERY_NOTICE, MAX_HOST_OUTPUT_CODE_POINTS, RECOVERY_TAG_END, RECOVERY_TAG_START, UNAVAILABLE_RECOVERY_NOTICE, renderContinuation } from '../memory-core/continuation.js';
import { resolveLocalProjectIdentity } from './project-identity.js';

const MAX_IDENTITY_CODE_POINTS = 128;
const UNSAFE_IDENTITY_HEADER_CHARACTERS = /[;=\p{Cc}\p{Zl}\p{Zp}]/u;

function stableSessionId(projectId: string, harness: Harness, rootSessionKey: string): string {
  const hex = createHash('sha256').update(`session:${projectId}:${harness}:${rootSessionKey}`.normalize('NFC'), 'utf8').digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function boundedIdentifier(value: unknown): value is string {
  return typeof value === 'string' && Array.from(value).length > 0 && Array.from(value).length <= MAX_IDENTITY_CODE_POINTS && /^[a-z0-9][a-z0-9._-]*$/iu.test(value);
}

function safeProjectName(value: string): boolean {
  return Boolean(value && value === value.trim() && Array.from(value).length <= MAX_IDENTITY_CODE_POINTS && !UNSAFE_IDENTITY_HEADER_CHARACTERS.test(value));
}

function isSummaryItem(item: ContextItem): item is SummaryContextItem {
  return 'recordType' in item && item.recordType === 'summary';
}

export function isOwnedRecoveryBlock(value: string): boolean {
  return value.startsWith(`${RECOVERY_TAG_START}\n`) && value.endsWith(`\n${RECOVERY_TAG_END}`);
}

type RecoveryProject = Pick<ProjectIdentityInput, 'key' | 'name'>;

function resolveRecoveryProject(directory: string): RecoveryProject {
  const project = resolveLocalProjectIdentity(directory);
  return { key: project.key, name: project.name || basename(directory) };
}

function renderIdentityOnly(rootSessionKey: string, project: RecoveryProject): string {
  return renderContinuation({ rootSessionKey, projectKey: project.key, projectName: project.name, items: [] }).context
    .replace(`\n${EMPTY_RECOVERY_NOTICE}\n`, `\n${UNAVAILABLE_RECOVERY_NOTICE}\n`);
}

export function identityOnlyRecovery(rootSessionKey: string, directory: string): string | undefined {
  if (!boundedIdentifier(rootSessionKey)) return undefined;
  try { return renderIdentityOnly(rootSessionKey, resolveRecoveryProject(directory)); }
  catch { return undefined; }
}

export interface RecoveryBlock {
  block: string;
  source: 'verified' | 'fallback';
}

export function verifiedRecovery(result: LifecycleResult | undefined, rootSessionKey: string, directory: string, harness?: Harness): string | undefined {
  return recoveryWithProvenance(result, rootSessionKey, directory, harness)?.block;
}

export function recoveryWithProvenance(result: LifecycleResult | undefined, rootSessionKey: string, dispatch: string | RecoveryProject, harness?: Harness): RecoveryBlock | undefined {
  if (!boundedIdentifier(rootSessionKey)) return undefined;
  let project: RecoveryProject;
  let fallback: RecoveryBlock;
  try {
    project = typeof dispatch === 'string' ? resolveRecoveryProject(dispatch) : dispatch;
    fallback = { block: renderIdentityOnly(rootSessionKey, project), source: 'fallback' };
  } catch { return undefined; }
  const recovery = result?.recovery;
  if (!recovery || result.projectKey !== project.key || !safeProjectName(result.projectName)) return fallback;
  // The returned key is the local dispatch key, but the returned project ID owns the session.
  if (harness && result.sessionId !== stableSessionId(result.projectId, harness, rootSessionKey)) return fallback;
  const context = recovery.context;
  const codePointLength = Array.from(context).length;
  const selectedIds = recovery.items.map((item) => item.id);
  const selectedSummaryIds = recovery.items.filter(isSummaryItem).map((item) => item.id);
  const selectedMemoryIds = recovery.items.filter((item) => !isSummaryItem(item)).map((item) => item.id);
  const identity = `thoth-mem verified identity: root_session_id=${rootSessionKey}; project_key=${result.projectKey}; project_name=${result.projectName}`;
  if (!isOwnedRecoveryBlock(context)
    || context.split(RECOVERY_TAG_START).length !== 2
    || context.split(RECOVERY_TAG_END).length !== 2
    || context.split('\n')[1] !== identity
    || codePointLength > MAX_HOST_OUTPUT_CODE_POINTS
    || recovery.rendering.maxCodePoints !== MAX_HOST_OUTPUT_CODE_POINTS
    || recovery.rendering.totalCodePoints !== codePointLength
    || selectedIds.length > 3
    || JSON.stringify(selectedIds) !== JSON.stringify(recovery.selectedRecordIds)
    || JSON.stringify(selectedSummaryIds) !== JSON.stringify(recovery.selectedSummaryIds)
    || JSON.stringify(selectedMemoryIds) !== JSON.stringify(recovery.selectedMemoryIds)
    || result.capability.contextDelivered !== (selectedIds.length > 0)
    || recovery.items.some((item) => !isSummaryItem(item) && !(MEMORY_KIND_VALUES as readonly string[]).includes(item.kind))
    || recovery.items.some((item) => !context.includes(`(${isSummaryItem(item) ? 'summary' : 'memory'}:${item.id})`))
    || recovery.items.some((item) => isSummaryItem(item) ? context.includes(item.submissionEvidenceId) : item.evidenceIds.some((id) => context.includes(id)))) return fallback;
  return { block: context, source: 'verified' };
}
