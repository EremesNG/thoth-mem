import type Database from 'better-sqlite3';

import type { ProjectMapping } from './contracts.js';

export class MergedImportTargetError extends Error {
  readonly code = 'PLAN_INVALID';
  constructor() {
    super('Legacy import cannot target a merged project; import before merging.');
  }
}

function hasTable(database: Database.Database, table: string): boolean {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

export function mergedProjectIds(database: Database.Database): Set<string> {
  if (!hasTable(database, 'project_merges')) return new Set();
  return new Set(database.prepare(`
    SELECT source_project_id FROM project_merges
    UNION SELECT target_project_id FROM project_merges
  `).pluck().all() as string[]);
}

export function importTargetGuard(database: Database.Database) {
  const merged = mergedProjectIds(database);
  // A merge binding can be the only match, or can shadow an alias owner's key.
  const bindings = hasTable(database, 'project_key_bindings')
    ? database.prepare<[string, string], { project_id: string; binding_kind: string }>(`
      SELECT project_id,binding_kind FROM project_key_bindings
      WHERE binding_key=? OR binding_key IN (
        SELECT p.identity_key FROM project_aliases a JOIN projects p ON p.id=a.project_id WHERE a.alias_key=?
      )
    `)
    : null;
  const resolvesToMerge = (selector: string | null) => selector !== null
    && bindings?.all(selector, selector).some(({ project_id, binding_kind }) => binding_kind === 'merge' || merged.has(project_id));
  return (projectIds: readonly (string | null)[], selectors: readonly (string | null)[]): void => {
    if (projectIds.some((id) => id !== null && merged.has(id)) || selectors.some(resolvesToMerge)) throw new MergedImportTargetError();
  };
}

export function assertUnmergedImportTargets(database: Database.Database, mappings: readonly ProjectMapping[]): void {
  const guard = importTargetGuard(database);
  for (const mapping of mappings) {
    guard([mapping.resolvedProjectId], mapping.disposition === 'isolated'
      ? [mapping.destinationSelector, mapping.sourceProject]
      : [mapping.destinationSelector]);
  }
}
