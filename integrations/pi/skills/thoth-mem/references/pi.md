# Pi native lifecycle and identity

Pi is a native `harness=pi` integration. A verified root session binds the exact
`root_session_id` supplied by Pi's session manager to the project resolved from
the current working directory. Apply privacy sanitation before deriving any
content-based identity or capture key.

The extension maps `session_start` to enrollment and bounded recovery, admitted
root `input` events to ordered capture, `session_before_compact` to a checkpoint,
successful `session_compact` to post-compaction guidance, and `session_shutdown`
to reload-safe close or idempotent finalization. On the first root prompt after
startup, resume, new, fork, or successful compaction, `before_agent_start` returns
one persisted hidden message (`thoth-mem-recovery`, `display: false`),
never per prompt or in the system prompt. Reload delivers only if the active
branch has no recovery message after its latest compaction. If memory is
unavailable, deliver the locally verified identity-only block first, then retry
on later root prompts until one verified recovery block is delivered; at most
two blocks per boundary. Invalid local identity delivers nothing. Failed
compaction and `agent_settled` never finalize the root session. Recovery is
accepted only when the returned project and session identity match the local
dispatch.
The extension alone calls `mem_session`; it is not a model-visible Pi tool.

## Tool reachability

All five memory tools belong to the `thoth_mem` namespace and retain the same
inputs and identity rules. Following Pi's namespace convention, Pi registers
them as `thoth_mem__<tool>` (for example `thoth_mem__mem_recall`); the
MCP server and other hosts keep the bare names. Pi codemode resolves
`tools.thoth_mem.<tool>` only through that prefixed name. By default
(`THOTH_MEM_PI_EXPOSURE=auto`):

- With `codemode` active, call `await tools.thoth_mem.mem_recall({...})` and
  `await tools.thoth_mem.mem_save({...})` from codemode scripts, not as direct
  tool calls. `tools.thoth_mem__mem_recall` is the same tool.
- `mem_context`, `mem_get`, and `mem_project` are deferred when `codemode` or
  `tool_search` is active. Look them up with codemode `api("thoth_mem")`; call
  them through `tools.thoth_mem.<tool>`.
  With only `tool_search`, search to activate a rare tool before calling it.
  Exposure is reconciled each turn, so rediscover when needed.
- Without either discovery tool, all five are direct tools. With only
  `tool_search`, recall and save remain direct.
- `THOTH_MEM_PI_EXPOSURE=direct` forces all five direct. Unknown values use auto
  and produce at most one bounded warning per session.

The extension re-evaluates active capabilities at session start and before each
run, preserving unrelated active tools. A static recall/save rule is supplied
every turn through structured prompt guidelines; recovery content remains only
in the hidden message described above, never in system prompt guidelines.

Codemode's system prompt section lists the `thoth_mem` namespace on one line
with its description; tool declarations appear there only within
`codemode.inlineBudget` (Pi 1.10 defaults to 0). Use `api("thoth_mem")` for
signatures and namespace instructions; `searchTools`, `describeTool`,
`describeNamespace`, and `ALL_TOOLS` still work.

Pi's tested `1.5.0` SDK baseline exposes no native delegated-agent identity
contract. The integration must not infer root authority or community delegation
semantics from extension metadata, prompts, tool output, package sources, or
third-party agent plugins. Ambiguous, incomplete, or child-key-mismatched
identity receives no root-only capture or recovery authority.

A delegated child may use the `project_key` passed by the root, copied verbatim,
for project-scoped reads: `mem_recall`, `mem_context` in project mode,
`mem_project`, and `mem_get`. Its saves are project-only: omit `root_session_key` and `harness`,
report them as unattributed and never claim session continuity.
Children never call `mem_session`, review or promote observations, or use the root session key.
