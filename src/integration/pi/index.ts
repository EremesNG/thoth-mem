import type { LifecycleResult } from '../../memory-core/contracts.js';
import { TOOL_OUTPUT_MAX_CHARS } from '../../tools/bounded-json.js';
import type { MemoryToolName } from '../../tools/index.js';
import { parsePiExposure, resolvePiExposure, PI_MEMORY_GUIDELINE, PI_TOOL_CATALOG, PI_TOOL_NAMESPACE, type PiToolName, type PiToolExposure } from './tool-surface.js';
import { createWorkspaceMcpClient, mcpToolErrorEnvelope, safeErrorMessage, type WorkspaceMcpClient } from '../mcp-child-client.js';
import { resolveLocalProjectIdentityAsync } from '../project-identity.js';
import { recoveryWithProvenance, type RecoveryBlock } from '../recovery.js';
import { createPiMcpClient, PI_MCP_ERROR_PREFIX, PiMcpStartupTimeoutError, type PiMcpClient, type PiMcpClientOptions } from './mcp-client.js';
import { createToolRenderers } from './render.js';
import {
  createPiLifecycleState,
  piInputCapture,
  piPostCompactInput,
  piPreCompactInput,
  piRecoveryInput,
  piSessionStartInput,
  piShutdownInput,
  type PiLifecycleContext,
  type PiLifecycleState,
} from './lifecycle.js';

interface PiToolResult {
  content: Array<{ type: 'text'; text: string }>;
  details?: Record<string, unknown>;
}

interface PiExtensionApi {
  getActiveTools?(): string[];
  setActiveTools?(names: string[]): void;
  registerTool(definition: {
    name: string;
    label: string;
    description: string;
    exposure?: PiToolExposure;
    namespace?: typeof PI_TOOL_NAMESPACE;
    defaultActive?: boolean;
    promptGuidelines?: string[];
    promptSnippet?: string;
    parameters: Record<string, unknown>;
    execute(toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal, onUpdate?: unknown, context?: PiExtensionContext): Promise<PiToolResult>;
  } & Partial<ReturnType<typeof createToolRenderers>>): void;
  on(event: string, handler: (event: Record<string, unknown>, context: PiExtensionContext) => Promise<unknown> | unknown): void;
}

interface PiExtensionContext extends PiLifecycleContext {
  sessionManager: PiLifecycleContext['sessionManager'] & {
    getBranch(): Array<{ type: string; customType?: string }>;
  };
  ui?: { notify(message: string, level?: 'warning' | 'error' | 'info'): void };
}

export interface PiExtensionOptions extends PiMcpClientOptions {
  client?: PiMcpClient;
  createRunNonce?: () => string;
  onDiagnostic?: (code: string) => void;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function textContent(value: Record<string, unknown>, tool: MemoryToolName): Array<{ type: 'text'; text: string }> {
  const content = Array.isArray(value.content) ? value.content : [{ type: 'text', text: JSON.stringify(value.structuredContent ?? {}) }];
  return content.flatMap((item) => {
    const record = asRecord(item);
    if (!record || record.type !== 'text' || typeof record.text !== 'string') return [];
    const text = record.text.length <= TOOL_OUTPUT_MAX_CHARS ? record.text : JSON.stringify({
      schema: 'thoth-mem.pi.output_truncated',
      tool,
      original_chars: record.text.length,
      cap_chars: TOOL_OUTPUT_MAX_CHARS,
      guidance: 'Narrow the request with a smaller budget_chars or a selective mem_get.',
    });
    return [{ type: 'text' as const, text }];
  });
}

function lifecycleResult(value: Record<string, unknown>): LifecycleResult | undefined {
  const structured = asRecord(value.structuredContent);
  return asRecord(structured?.data) as unknown as LifecycleResult | undefined;
}

function lifecycleArguments(input: ReturnType<typeof piSessionStartInput>): Record<string, unknown> {
  return {
    operation: input.operation,
    harness: 'pi',
    project_key: input.project.key,
    project_name: input.project.name,
    ...((input.operation === 'enroll' || input.operation === 'recover') && input.project.fingerprints ? { fingerprints: input.project.fingerprints } : {}),
    root_session_key: input.rootSessionKey,
    event_key: input.eventKey,
    ...(input.content ? { content: input.content } : {}),
  };
}

// A stalled machine can delay a child that sat idle, and timing out discards its work.
// Compaction already takes minutes, so it can wait longer than prompts and tools.
const COMPACTION_TIMEOUT_MS = 30_000;

function lifecycleFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const prefix = `${PI_MCP_ERROR_PREFIX}: `;
  return safeErrorMessage(message.startsWith(prefix) ? message.slice(prefix.length) : message, 200) || 'unknown error';
}

function hasRecoverySinceCompaction(context: PiExtensionContext): boolean {
  const branch = context.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index]!;
    if (entry.type === 'compaction') break;
    if (entry.type === 'custom_message' && entry.customType === 'thoth-mem-recovery') return true;
  }
  return false;
}

export function createPiExtension(options: PiExtensionOptions = {}): (pi: PiExtensionApi) => void {
  return (pi) => {
    let startupTimeoutWarned = false;
    const report = (code: string, context?: PiExtensionContext, detail?: string): void => {
      try { options.onDiagnostic?.(code); } catch { /* diagnostics must not affect Pi */ }
      const startupTimeout = code === 'pi_mcp_startup_timeout';
      if (startupTimeout) {
        if (!context?.ui || startupTimeoutWarned) return;
        startupTimeoutWarned = true;
      }
      const message = `thoth-mem degraded: ${code}${startupTimeout ? ' — the memory server did not start in time; if memory stays unavailable, run `thoth-mem migrate`' : ''}${detail ? ` (${detail})` : ''}`;
      try { context?.ui?.notify(message, 'warning'); } catch { /* UI is optional */ }
    };
    const createBridge = (): WorkspaceMcpClient => {
      const client = options.client;
      return client
        ? { callTool: (_projectKey, ...request) => client.callTool(...request), close: () => client.close() }
        : createWorkspaceMcpClient((projectKey) => createPiMcpClient({ ...options, onDiagnostic: (code) => report(code) }, projectKey));
    };
    let bridge = createBridge();
    let state: PiLifecycleState | undefined;
    let delivery: { recovery: RecoveryBlock; fallbackDelivered: boolean } | undefined;
    let retryAttempt = 0;
    let workspaceWarned = false;
    // Waiters belong to the start they observed. If superseded, lifecycle hooks
    // skip memory work (input still continues) and leave the successor untouched.
    let identityReady: Promise<void> = Promise.resolve();
    // Pi awaits session_start before it is usable, so enrollment and recovery finish in the
    // background. Hooks that depend on their order or result await startReady instead.
    let startReady: Promise<void> = Promise.resolve();
    let starts = 0;

    const workspaceDiagnostic = async (run: PiLifecycleState | undefined, context?: PiExtensionContext): Promise<string | undefined> => {
      if (workspaceWarned || options.client) return;
      if (!run) return 'pi_workspace_project_unresolved';
      try {
        if ((await resolveLocalProjectIdentityAsync(context?.cwd ?? run.directory)).key === run.project.key) return;
      } catch { /* Unresolved is also drift. */ }
      return 'pi_workspace_project_drift';
    };

    const dispatch = async (input: ReturnType<typeof piSessionStartInput>, context?: PiExtensionContext, target = bridge, isCurrent = (): boolean => true): Promise<LifecycleResult | undefined> => {
      try {
        const compaction = input.operation === 'checkpoint_pre_compact' || input.operation === 'guide_post_compact';
        const result = await target.callTool(input.project.key, 'mem_session', lifecycleArguments(input), undefined, compaction ? COMPACTION_TIMEOUT_MS : undefined);
        if (result.isError === true) {
          const error = mcpToolErrorEnvelope(result)?.error;
          throw new Error(error ? `${error.code}: ${error.message}` : 'memory tool returned an error');
        }
        return lifecycleResult(result);
      } catch (error) {
        // A shutdown closes the bridge under a pending start; that is not a degradation.
        if (!isCurrent()) return undefined;
        if (error instanceof PiMcpStartupTimeoutError) report('pi_mcp_startup_timeout', context);
        else report('pi_lifecycle_request_failed', context, `${input.operation}: ${lifecycleFailureReason(error)}`);
        return undefined;
      }
    };

    const exposures = new Map<PiToolName, PiToolExposure>();
    const register = (tool: typeof PI_TOOL_CATALOG[number], exposure: PiToolExposure): void => {
      pi.registerTool({
        name: tool.registeredName,
        label: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        namespace: PI_TOOL_NAMESPACE,
        exposure,
        defaultActive: exposure === 'direct',
        ...createToolRenderers(tool.name),
        async execute(_toolCallId, params, signal, _onUpdate, context) {
          const start = starts;
          const target = bridge;
          // Fail closed rather than warning about or routing a stale call to a new workspace.
          const assertCurrent = (): void => {
            if (start !== starts || target !== bridge) throw new Error('Pi session changed before the memory tool could run');
          };
          await identityReady;
          assertCurrent();
          const run = state;
          const diagnostic = await workspaceDiagnostic(run, context);
          assertCurrent();
          if (diagnostic && !workspaceWarned) {
            workspaceWarned = true;
            report(diagnostic, context);
            assertCurrent();
          }
          let result: Record<string, unknown>;
          try {
            result = await target.callTool(run?.project.key, tool.name, params, signal);
          } catch (error) {
            if (error instanceof PiMcpStartupTimeoutError) report('pi_mcp_startup_timeout', context);
            else report('pi_tool_request_failed');
            const message = error instanceof Error ? error.message : 'memory tool failed';
            throw new Error(Array.from(message).slice(0, 500).join(''));
          }
          const envelope = mcpToolErrorEnvelope(result);
          // Pi derives tool-result error status from execute rejection.
          if (envelope) throw new Error(JSON.stringify(envelope));
          return { content: textContent(result, tool.name), details: result.structuredContent as Record<string, unknown> | undefined };
        },
      });
      exposures.set(tool.name, exposure);
    };
    // Action APIs are not bound during extension load.
    for (const tool of PI_TOOL_CATALOG) register(tool, 'direct');

    let exposureWarned = false;
    const reconcileExposure = (context: PiExtensionContext): void => {
      const configuration = parsePiExposure(process.env.THOTH_MEM_PI_EXPOSURE);
      if (configuration.invalid && !exposureWarned && context.ui) {
        exposureWarned = true;
        report('pi_exposure_invalid_using_auto', context);
      }
      let active: string[] | undefined;
      try {
        if (pi.getActiveTools && pi.setActiveTools) active = pi.getActiveTools();
      } catch { /* Unbound runtimes use direct exposure. */ }
      const desired = resolvePiExposure(configuration.mode, active ?? []);
      for (const tool of PI_TOOL_CATALOG) {
        if (exposures.get(tool.name) !== desired[tool.name]) register(tool, desired[tool.name]);
      }
      if (!active) return;
      const nonDirect = new Set<string>(PI_TOOL_CATALOG.filter(({ name }) => desired[name] !== 'direct').map(({ registeredName }) => registeredName));
      const next = new Set(active.filter((name) => !nonDirect.has(name)));
      for (const tool of PI_TOOL_CATALOG) if (desired[tool.name] === 'direct') next.add(tool.registeredName);
      const current = new Set(active);
      if (current.size !== next.size || [...next].some((name) => !current.has(name))) pi.setActiveTools?.([...next]);
    };

    const startSession = async (event: Record<string, unknown>, context: PiExtensionContext, markIdentityReady: () => void): Promise<void> => {
      const previousRun = state;
      const start = ++starts;
      let run: PiLifecycleState | undefined;
      try {
        // Git identity resolves off the event loop; later events await identityReady instead.
        const created = await createPiLifecycleState(context, options.createRunNonce);
        if (start !== starts) return;
        run = created;
        if (run.rootSessionKey !== previousRun?.rootSessionKey) startupTimeoutWarned = false;
        state = run;
        delivery = undefined;
        retryAttempt = 0;
        markIdentityReady();
        const isCurrent = (): boolean => start === starts && state === run;
        const reason = typeof event.reason === 'string' ? event.reason : 'startup';
        await dispatch(piSessionStartInput(run, reason), context, bridge, isCurrent);
        if (!isCurrent()) return;
        // The branch already carries this recovery, so another one would only be discarded.
        if (reason === 'reload' && hasRecoverySinceCompaction(context)) return;
        const recovered = await dispatch(piRecoveryInput(run, 'start'), context, bridge, isCurrent);
        if (!isCurrent()) return;
        const recovery = recoveryWithProvenance(recovered, run.rootSessionKey, run.project, 'pi');
        delivery = recovery ? { recovery, fallbackDelivered: false } : undefined;
      } catch {
        if (start !== starts) return;
        if (state === (run ?? previousRun)) {
          // Once verified, the run owns the workspace pin and shutdown even if recovery fails.
          if (!run) state = undefined;
          delivery = undefined;
        }
        report('pi_session_start_failed', context);
      } finally { markIdentityReady(); }
    };
    pi.on('session_start', async (event, context) => {
      exposureWarned = false;
      workspaceWarned = false;
      reconcileExposure(context);
      let markIdentityReady!: () => void;
      identityReady = new Promise<void>((resolve) => { markIdentityReady = resolve; });
      startReady = startSession(event, context, markIdentityReady);
    });
    pi.on('input', async (event, context) => {
      const start = starts;
      await startReady;
      if (start !== starts || !state) return { action: 'continue' };
      try {
        const mapped = piInputCapture(state, context, {
          text: typeof event.text === 'string' ? event.text : '',
          source: typeof event.source === 'string' ? event.source : '',
          ...(typeof event.streamingBehavior === 'string' ? { streamingBehavior: event.streamingBehavior } : {}),
        });
        if (mapped) await dispatch(mapped, context);
      } catch { report('pi_input_capture_failed', context); }
      return { action: 'continue' };
    });
    pi.on('before_agent_start', async (event, context) => {
      const start = starts;
      reconcileExposure(context);
      await startReady;
      if (start !== starts) return undefined;
      const promptOptions = asRecord(event.systemPromptOptions);
      if (promptOptions) {
        const guidelines = Array.isArray(promptOptions.promptGuidelines) ? promptOptions.promptGuidelines : [];
        if (!guidelines.includes(PI_MEMORY_GUIDELINE)) guidelines.push(PI_MEMORY_GUIDELINE);
        promptOptions.promptGuidelines = guidelines;
      }
      const run = state;
      const pending = delivery;
      if (!run || !pending) return undefined;
      let recovery = pending.recovery;
      if (pending.fallbackDelivered) {
        const recovered = await dispatch(piRecoveryInput(run, 'context', ++retryAttempt), context);
        if (start !== starts || state !== run || delivery !== pending) return undefined;
        const retry = recoveryWithProvenance(recovered, run.rootSessionKey, run.project, 'pi');
        if (!retry) { delivery = undefined; return undefined; }
        if (retry.source === 'fallback') return undefined;
        recovery = retry;
      }
      delivery = recovery.source === 'fallback' ? { recovery, fallbackDelivered: true } : undefined;
      return { message: { customType: 'thoth-mem-recovery', content: recovery.block, display: false } };
    });
    pi.on('session_before_compact', async (event, context) => {
      const start = starts;
      await startReady;
      const run = state;
      if (start !== starts || !run) return;
      try {
        const preparation = asRecord(event.preparation) ?? {};
        // Pi uses no result from the checkpoint, so compaction does not wait for it. The shared
        // child still handles it before the post-compact call.
        void dispatch(piPreCompactInput(run, { firstKeptEntryId: typeof preparation.firstKeptEntryId === 'string' ? preparation.firstKeptEntryId : undefined, reason: typeof event.reason === 'string' ? event.reason : 'manual', isRetry: event.willRetry === true }), context, bridge, () => start === starts && state === run);
      } catch { report('pi_pre_compact_failed', context); }
    });
    pi.on('session_compact', async (event, context) => {
      const start = starts;
      await startReady;
      const run = state;
      if (start !== starts || !run) return;
      delivery = undefined;
      try {
        const entry = asRecord(event.compactionEntry) ?? {};
        const guidance = piPostCompactInput(run, { compactionEntryId: typeof entry.id === 'string' ? entry.id : undefined, summary: typeof entry.summary === 'string' ? entry.summary : undefined, reason: typeof event.reason === 'string' ? event.reason : 'manual', isRetry: event.willRetry === true });
        const result = await dispatch(guidance, context);
        if (start !== starts || state !== run) return;
        const recovery = recoveryWithProvenance(result, run.rootSessionKey, run.project, 'pi');
        delivery = recovery ? { recovery, fallbackDelivered: false } : undefined;
      } catch { report('pi_post_compact_failed', context); }
    });
    pi.on('session_compact_failed', (_event, context) => { report('pi_compact_failed', context); });
    pi.on('agent_settled', () => undefined);
    pi.on('session_shutdown', async (event, context) => {
      const start = starts;
      await identityReady;
      if (start !== starts) return;
      const run = state;
      const stoppingBridge = bridge;
      // Finalization and teardown belong to the stopped run, not a later start.
      state = undefined;
      delivery = undefined;
      bridge = createBridge();
      try {
        if (run) {
          const mapped = piShutdownInput(run, { reason: typeof event.reason === 'string' ? event.reason : 'quit', sessionFile: typeof event.targetSessionFile === 'string' ? event.targetSessionFile : undefined });
          if (mapped) await dispatch(mapped, context, stoppingBridge);
        }
      } catch { report('pi_shutdown_finalize_failed', context); }
      finally { await stoppingBridge.close().catch(() => report('pi_shutdown_close_failed', context)); }
    });
  };
}

export default createPiExtension();
