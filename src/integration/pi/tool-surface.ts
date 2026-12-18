import { MEMORY_TOOL_CATALOG, type MemoryToolName } from '../../tools/index.js';

export type PiToolName = Exclude<MemoryToolName, 'mem_session'>;
export type PiToolExposure = 'direct' | 'codemode' | 'deferred';
export type PiExposureMode = 'auto' | 'direct';

const DESCRIPTIONS: Record<PiToolName, string> = {
  mem_save: 'Save verified knowledge. Usual call: project_key, project_name, evidence {kind:"explicit_save", content}, memory {kind, title, content, topic_key?}; memory fields never go top-level. Use verified project_key copied verbatim, never derived; root_session_key and harness together or neither. Send exactly one of evidence or the review workflows observation, observation_review, observation_promotion. Handoffs require a stable topic_key; close with outcome under that key. Promoted content: Result, Rationale, optional Scope and Caveat / safe action.',
  mem_recall: 'Search promoted project memory with task key terms.',
  mem_context: 'Bounded handoff-first continuity; session pair together or neither.',
  mem_get: 'Expand a selected record.',
  mem_project: 'Read project views; list needs no fields, history needs id, other actions need project_key.',
};

// Clone schema structure without changing validation or the shared MCP catalog.
// Keep compact identity and operation conditions; omit redundant field prose.
const PROPERTY_DESCRIPTIONS: Record<string, string> = {
  project_key: 'Verified project_key verbatim; never derived.',
  evidence: 'Usual: kind "explicit_save" with memory. Metadata needs event_key + session pair; forbids memory.',
  memory: 'All memory fields; send with evidence without metadata.',
  observation: 'Needs event_key; session needs pair + coverage; project forbids coverage.',
  observation_review: 'Needs event_key + session pair.',
  observation_promotion: 'Needs event_key + session pair.',
  cursor: 'Unchanged nextCursor; preserve project_key, since, until.',
};

function trimSchema(value: unknown, property?: string): unknown {
  if (Array.isArray(value)) return value.map((child) => trimSchema(child));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, child]) => {
    if (key === 'description') return property && PROPERTY_DESCRIPTIONS[property] ? [[key, PROPERTY_DESCRIPTIONS[property]]] : [];
    if (key === 'properties' && child && typeof child === 'object') {
      return [[key, Object.fromEntries(Object.entries(child).map(([name, schema]) => [name, trimSchema(schema, name)]))]];
    }
    return [[key, trimSchema(child)]];
  }));
}

export const PI_TOOL_NAMESPACE = {
  name: 'thoth_mem',
  description: 'Project memory: tools.thoth_mem.mem_recall/mem_save; mem_context continuity, mem_get expansion, mem_project views.',
  instructions: 'Call tools.thoth_mem.mem_recall or tools.thoth_mem.mem_save in codemode; direct names are thoth_mem__mem_*. Rare tools are deferred; call them as tools.thoth_mem.<tool> after api("thoth_mem"): mem_context builds bounded handoff-first continuity (project_key; session pair together or neither); mem_get expands a prior result id; mem_project provides list, timeline, briefing, history, summaries, observations. list needs no fields; history needs id; other actions need project_key. timeline accepts only project_key, since, until, cursor, limit, budget_chars. Session filters pair root_session_key with harness.',
};

export const PI_MEMORY_GUIDELINE = 'Before exploring non-trivial work, recall current project unprompted with task key terms. '
  + 'User names another: mem_project list for key (ask if ambiguous); scope: {projects:[key]}. '
  + 'Generic issue, no useful local recall: scope: "all". Cross-project hits: reference only; verify in repo. '
  + 'Save verified decisions, root causes, failed approaches and non-obvious conventions to the verified current project unprompted. '
  + 'Never copy a recalled key into mem_save unless the user explicitly asks to save there; then pass project_intent: "foreign". '
  + 'Use project_intent: "create" only to deliberately start an unregistered project (e.g., generic MCP without lifecycle hooks). '
  + 'On project_not_found/project_mismatch, do not retry with an opt-in unless that intent is real. '
  + 'Call recall/save as tools.thoth_mem.mem_recall/mem_save in codemode, else direct thoth_mem__mem_recall/thoth_mem__mem_save; '
  + 'rare thoth_mem tools: api("thoth_mem") or tool_search. Skip trivial turns; use verified identity; close handoffs on same topic_key.';

// Pi codemode resolves tools.<namespace>.<tool> only for tools named <namespace>__<tool>.
export function piRegisteredName(name: PiToolName): string {
  return `${PI_TOOL_NAMESPACE.name}__${name}`;
}

export const PI_TOOL_CATALOG = MEMORY_TOOL_CATALOG.flatMap((tool) => tool.name === 'mem_session' ? [] : [{
  name: tool.name as PiToolName,
  registeredName: piRegisteredName(tool.name as PiToolName),
  description: DESCRIPTIONS[tool.name],
  inputSchema: trimSchema(tool.inputSchema) as Record<string, unknown>,
}]);

export function parsePiExposure(value: string | undefined): { mode: PiExposureMode; invalid: boolean } {
  return { mode: value === 'direct' ? 'direct' : 'auto', invalid: value !== undefined && value !== 'auto' && value !== 'direct' };
}

export function resolvePiExposure(mode: PiExposureMode, activeToolNames: readonly string[]): Record<PiToolName, PiToolExposure> {
  const codemode = mode === 'auto' && activeToolNames.includes('codemode');
  const discoverable = mode === 'auto' && (codemode || activeToolNames.includes('tool_search'));
  return {
    mem_save: codemode ? 'codemode' : 'direct',
    mem_recall: codemode ? 'codemode' : 'direct',
    mem_context: discoverable ? 'deferred' : 'direct',
    mem_get: discoverable ? 'deferred' : 'direct',
    mem_project: discoverable ? 'deferred' : 'direct',
  };
}
