import { describe, expect, it } from 'vitest';

import { codexLifecycleSkipReason, normalizeAdapterEvent, normalizeNativePayload } from '../../src/integration/adapters/index.js';

describe('native adapters', () => {
  it('maps each host to one host-neutral lifecycle contract and denies delegation', () => {
    for (const harness of ['opencode', 'codex', 'claude'] as const) expect(normalizeAdapterEvent({ version: 3, harness, intent: 'session.enroll', projectKey: 'repo:x', projectName: 'x', rootSessionKey: 'root', eventKey: `${harness}:1`, callerRole: 'root' })).toMatchObject({ operation: 'enroll', harness, project: { key: 'repo:x' } });
    expect(() => normalizeAdapterEvent({ version: 3, harness: 'opencode', intent: 'prompt.capture_root', projectKey: 'repo:x', projectName: 'x', rootSessionKey: 'child', eventKey: 'e', callerRole: 'delegated', content: 'not root intent' })).toThrow(/delegated/i);
  });

  it('maps every versioned intent identically across hosts, including pre-MCP lifecycle', () => {
    const intents = ['session.enroll','session.recover','prompt.capture_root','session.checkpoint_pre_compact','session.guide_post_compact','session.finalize'] as const;
    const expected = ['enroll','recover','capture_root','checkpoint_pre_compact','guide_post_compact','finalize'];
    for (const harness of ['opencode','codex','claude'] as const) expect(intents.map((intent) => normalizeAdapterEvent({ version: 3, harness, intent, projectKey: 'repo:x', projectName: 'x', rootSessionKey: 'root', eventKey: `${harness}:${intent}`, callerRole: 'root' }).operation)).toEqual(expected);
  });

  it('fails closed for unsupported versions, intents, and missing identity', () => {
    const base = { version: 3 as const, harness: 'codex' as const, intent: 'session.enroll' as const, projectKey: 'repo:x', projectName: 'x', rootSessionKey: 'root', eventKey: 'event' };
    expect(() => normalizeAdapterEvent({ ...base, version: 2 as 3 })).toThrow(/version/i);
    expect(() => normalizeAdapterEvent({ ...base, intent: 'session.unknown' as typeof base.intent })).toThrow(/intent/i);
    expect(() => normalizeAdapterEvent({ ...base, rootSessionKey: '' })).toThrow(/identity/i);
  });

  it('translates documented Codex lifecycle payloads without an invented event id', () => {
    const codex = (hook_event_name: string, extra: Record<string, unknown>) => normalizeNativePayload('codex', {
      hook_event_name,
      session_id: 'root',
      transcript_path: 'C:/repo/.codex/rollout.jsonl',
      cwd: 'C:/repo',
      ...extra,
    });

    for (const source of ['startup', 'resume', 'clear'] as const) {
      expect(codex('SessionStart', { source })).toMatchObject({
        operation: 'recover',
        identityConfidence: 'confirmed',
        capability: { contextInjection: true },
      });
    }
    expect(codex('SessionStart', { source: 'compact' })).toMatchObject({
      operation: 'guide_post_compact',
      identityConfidence: 'confirmed',
      capability: { contextInjection: true },
    });
    expect(codex('UserPromptSubmit', { turn_id: 'turn-1', prompt: 'root request' })).toMatchObject({ operation: 'capture_root', content: 'root request', identityConfidence: 'confirmed' });
    expect(codex('PreCompact', { turn_id: 'turn-1', trigger: 'auto' })).toMatchObject({ operation: 'checkpoint_pre_compact', identityConfidence: 'confirmed' });
    expect(codex('PostCompact', { turn_id: 'turn-1', trigger: 'auto' })).toMatchObject({ operation: 'guide_post_compact', identityConfidence: 'confirmed' });
    expect(codex('SessionEnd', { reason: 'other' })).toMatchObject({ operation: 'finalize', identityConfidence: 'confirmed' });
    expect(() => codex('Stop', { turn_id: 'turn-1', stop_hook_active: false })).toThrow(/unsupported/i);

    expect(normalizeNativePayload('claude', { hook_event_name: 'UserPromptSubmit', session_id: 'root', cwd: '/repo', prompt: 'root request', event_id: 'claude:prompt' })).toMatchObject({ operation: 'capture_root', harness: 'claude', content: 'root request' });
    expect(normalizeNativePayload('claude', { hook_event_name: 'SessionStart', session_id: 'root', cwd: '/repo', source: 'compact', event_id: 'claude:compact' })).toMatchObject({
      operation: 'guide_post_compact',
      harness: 'claude',
      capability: { contextInjection: true },
    });
    expect(normalizeNativePayload('opencode', { type: 'session.compaction.ended', id: 'open:compact', project: { key: 'repo:open', name: 'open' }, data: { sessionID: 'root', text: 'Host summary <private>secret</private>safe' } })).toMatchObject({ operation: 'guide_post_compact', harness: 'opencode', content: 'Host summary safe' });
  });

  it('recovers Claude SessionStart sources with distinct retry-stable keys and context injection', () => {
    const base = { hook_event_name: 'SessionStart', session_id: 'root', cwd: '/repo', transcript_path: '/repo/transcript.jsonl' };
    const sources = ['startup', 'clear', 'fork', 'resume', 'compact'] as const;
    const starts = sources.map((source) => normalizeNativePayload('claude', { ...base, source }));

    expect(starts.map((start) => start.operation)).toEqual(['recover', 'recover', 'recover', 'recover', 'guide_post_compact']);
    for (const [index, source] of sources.entries()) {
      expect(starts[index]?.capability).toMatchObject({ nativeEvent: 'SessionStart', contextInjection: true });
      expect(normalizeNativePayload('claude', { ...base, source }).eventKey).toBe(starts[index]?.eventKey);
    }
    expect(new Set(starts.map((start) => start.eventKey)).size).toBe(sources.length);
    expect(normalizeNativePayload('claude', { ...base, source: 'startup', session_id: 'next-root' }).eventKey).not.toBe(starts[0]?.eventKey);
  });

  it('forwards Claude PostCompact text with sanitized retry identity separate from compact SessionStart', () => {
    const base = { session_id: 'root', cwd: '/repo', transcript_path: '/repo/transcript.jsonl', trigger: 'auto' };
    const compact = (compact_summary: string) => normalizeNativePayload('claude', { ...base, hook_event_name: 'PostCompact', compact_summary });
    const first = compact('## Goal\nFirst compaction. <private>one</private>');
    const second = compact('## Goal\nSecond compaction.');
    const retry = compact('## Goal\nFirst compaction. <private>two</private>');
    expect(first).toMatchObject({ operation: 'guide_post_compact', content: '## Goal\nFirst compaction. ' });
    expect(second.content).toBe('## Goal\nSecond compaction.');
    expect(first.eventKey).not.toBe(second.eventKey);
    expect(retry.eventKey).toBe(first.eventKey);
    expect(retry.content).toBe(first.content);
    const start = normalizeNativePayload('claude', { ...base, hook_event_name: 'SessionStart', source: 'compact', compact_summary: 'ignored', summary: 'ignored' });
    expect(start.operation).toBe('guide_post_compact');
    expect(start).not.toHaveProperty('content');
    expect(start.eventKey).not.toBe(first.eventKey);
    expect(compact('   ')).not.toHaveProperty('content');
    expect(normalizeNativePayload('codex', { ...base, hook_event_name: 'PostCompact', turn_id: 'turn', compact_summary: 'must not harvest', summary: 'must not harvest' })).not.toHaveProperty('content');
  });

  it('never maps ephemeral or subagent Codex threads to lifecycle operations', () => {
    const root = { session_id: 'thread', transcript_path: 'C:/repo/.codex/rollout.jsonl', cwd: 'C:/repo' };
    const events = [
      { hook_event_name: 'SessionStart', source: 'startup' },
      { hook_event_name: 'UserPromptSubmit', turn_id: 'turn-1', prompt: 'This is an app-generated request for a suggested next user message.' },
      { hook_event_name: 'PreCompact', turn_id: 'turn-1', trigger: 'auto' },
      { hook_event_name: 'PostCompact', turn_id: 'turn-1', trigger: 'auto' },
      { hook_event_name: 'SessionEnd', reason: 'other' },
    ];
    for (const event of events) {
      // Codex reports transcript_path null only when the thread has no rollout (ephemeral threads).
      const ephemeral = { ...root, ...event, transcript_path: null };
      expect(codexLifecycleSkipReason(ephemeral)).toBe('ephemeral');
      expect(() => normalizeNativePayload('codex', ephemeral)).toThrow(/ephemeral/u);
      expect(codexLifecycleSkipReason({ ...root, ...event })).toBeUndefined();
    }
    const delegated = { ...root, hook_event_name: 'UserPromptSubmit', turn_id: 'turn-1', prompt: 'delegated task', agent_id: 'agent-1', agent_type: 'worker' };
    expect(codexLifecycleSkipReason(delegated)).toBe('delegated');
    expect(() => normalizeNativePayload('codex', delegated)).toThrow(/delegated/u);
    // Older Codex builds omitted the field entirely; absence is not an ephemeral signal.
    const { transcript_path: _omitted, ...legacy } = { ...root, hook_event_name: 'UserPromptSubmit', turn_id: 'turn-1', prompt: 'root request' };
    void _omitted;
    expect(codexLifecycleSkipReason(legacy)).toBeUndefined();
    expect(normalizeNativePayload('codex', legacy)).toMatchObject({ operation: 'capture_root', content: 'root request' });
  });

  it('derives retry-stable Codex identity and degrades missing turn identity', () => {
    const base = { hook_event_name: 'UserPromptSubmit', session_id: 'root', transcript_path: 'C:/repo/.codex/rollout.jsonl', cwd: 'C:/repo', prompt: 'same request' };
    const first = normalizeNativePayload('codex', { ...base, turn_id: 'turn-1' });
    const retry = normalizeNativePayload('codex', { ...base, turn_id: 'turn-1' });
    const nextTurn = normalizeNativePayload('codex', { ...base, turn_id: 'turn-2' });
    const degraded = normalizeNativePayload('codex', base);

    expect(retry.eventKey).toBe(first.eventKey);
    expect(nextTurn.eventKey).not.toBe(first.eventKey);
    expect(first.identityConfidence).toBe('confirmed');
    expect(degraded).toMatchObject({ operation: 'capture_root', identityConfidence: 'degraded' });
    expect(degraded.eventKey).toMatch(/^codex:degraded:/);

    const firstCredential = normalizeNativePayload('codex', { ...base, prompt: `same request github_pat_${'a'.repeat(40)}` });
    const rotatedCredential = normalizeNativePayload('codex', { ...base, prompt: `same request github_pat_${'b'.repeat(40)}` });
    expect(rotatedCredential.eventKey).toBe(firstCredential.eventKey);
    expect(firstCredential.content).toBe('same request [REDACTED]');
    expect(rotatedCredential.content).toBe(firstCredential.content);
  });

  it.each(['codex', 'claude'] as const)('derives content-aware sanitized %s prompt keys', (harness) => {
    const base = {
      hook_event_name: 'UserPromptSubmit',
      session_id: `${harness}-root`,
      transcript_path: `C:/repo/.${harness}/transcript.jsonl`,
      cwd: 'C:/repo',
      ...(harness === 'codex' ? { turn_id: 'turn-in-progress' } : {}),
    };
    const first = normalizeNativePayload(harness, { ...base, prompt: 'First steer.' });
    const retry = normalizeNativePayload(harness, { ...base, prompt: 'First steer.' });
    const second = normalizeNativePayload(harness, { ...base, prompt: 'Second steer.' });
    const privateFirst = normalizeNativePayload(harness, { ...base, prompt: 'Keep this. <private>secret one</private>' });
    const privateSecond = normalizeNativePayload(harness, { ...base, prompt: 'Keep this. <private>secret two</private>' });

    expect(retry.eventKey).toBe(first.eventKey);
    expect(second.eventKey).not.toBe(first.eventKey);
    expect(privateSecond.eventKey).toBe(privateFirst.eventKey);
    expect(privateFirst.content).toBe('Keep this. ');
    expect(privateFirst.eventKey).not.toContain('secret');
  });

  it('degrades unsupported capabilities and rejects delegated or inconsistent native identity', () => {
    expect(() => normalizeNativePayload('codex', { hook_event_name: 'Unknown', session_id: 'root', cwd: '/repo' })).toThrow(/unsupported/i);
    expect(() => normalizeNativePayload('opencode', { type: 'session.created', id: 'child', project: { key: 'repo:x', name: 'x' }, data: { sessionID: 'child', parentID: 'root' } })).toThrow(/delegated/i);
    expect(() => normalizeNativePayload('claude', { hook_event_name: 'UserPromptSubmit', session_id: '', cwd: '/repo', prompt: 'x', event_id: 'bad' })).toThrow(/identity/i);
    expect(() => normalizeNativePayload('claude', { hook_event_name: 'UserPromptSubmit', session_id: 'root\ninjected', cwd: '/repo', prompt: 'x', event_id: 'bad-line' })).toThrow(/identity/i);
  });

  it('normalizes one identical root-owned structured summary across all three native hosts', () => {
    const structured = { coverage: { fromSequence: 1, toSequence: 1 }, generator: { kind: 'harness', name: 'fixture' }, claims: [{ kind: 'objective', content: 'Resume safely.', supportIds: ['evidence-1'] }] };
    const normalized = [
      normalizeAdapterEvent({ version: 3, harness: 'opencode', intent: 'session.checkpoint_pre_compact', projectKey: 'repo:x', projectName: 'x', rootSessionKey: 'root', eventKey: 'open:summary', summary: structured }),
      normalizeNativePayload('codex', { hook_event_name: 'PreCompact', session_id: 'root', cwd: '/repo', turn_id: 'turn-1', thoth_mem_summary: structured }),
      normalizeNativePayload('claude', { hook_event_name: 'PreCompact', session_id: 'root', cwd: '/repo', event_id: 'claude:summary', thoth_mem_summary: structured }),
    ];
    expect(normalized.map((item) => item.summary)).toEqual([structured, structured, structured]);
    expect(() => normalizeNativePayload('codex', { hook_event_name: 'PreCompact', session_id: 'root', cwd: '/repo', thoth_mem_summary: structured })).toThrow(/verified root/i);
    expect(() => normalizeAdapterEvent({ version: 3, harness: 'codex', intent: 'session.checkpoint_pre_compact', projectKey: 'repo:x', projectName: 'x', rootSessionKey: 'child', eventKey: 'child', callerRole: 'delegated', summary: structured })).toThrow(/delegated/i);
  });
});
