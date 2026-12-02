/**
 * Antigravity permission approval bridge.
 *
 * Mirrors `src/lib/codex/approval-bridge.ts`:
 *   1. Persist a `permission_requests` DB row so `/api/chat/permission` validates it.
 *   2. Emit an SDK-shaped `permission_request` SSE event with NO `suggestions`
 *      (so UI never renders a fake "Allow for session" button that `agy` does not
 *      support) and include diff fields when present so the prompt shows diffs.
 *   3. Await `registerPendingPermission` with the turn's abort signal.
 *   4. Map user decision to `{ outcome: { outcome: 'selected', optionId } }` using
 *      ONLY optionIds supplied by `agy` in the request.
 *   5. When cancelled via `session/cancel` (abortSignal fired), return
 *      `ACP_SUPPRESS_RESPONSE` without replying to `agy`, matching the verified
 *      `agy` 1.5.21 wire behavior in `cancel-during-permission.ndjson`.
 *
 * Compliance invariant: this bridge contains NO automatic "allow" branch.
 * Every approval request goes to the user, or fails closed to a server-provided
 * reject option / error.
 */

import type { PermissionRequestEvent } from '@/types';
import type { NativePermissionResult } from '@/lib/types/agent-types';
import { createPermissionRequest, getPermissionRequest } from '@/lib/db';
import { issueApprovalToken } from '@/lib/permission-approval-token';
import {
  buildPermissionResolvedEvent,
  registerPendingPermission,
} from '@/lib/permission-registry';
import { type AcpPermissionHandlerResult } from './acp-client';
import type { AcpPermissionOption, AcpRequestPermissionParams } from './types';

export function makeAntigravityPermissionRequestId(
  acpSessionId: string,
  jsonRpcId: number | string,
): string {
  return `antigravity:${acpSessionId}:${String(jsonRpcId)}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function buildPermissionToolSummary(params: AcpRequestPermissionParams): {
  toolName: string;
  toolInput: Record<string, unknown>;
  toolUseId: string;
  description: string;
} {
  const tc = params.toolCall;
  const rawInput = asRecord(tc.rawInput ?? tc.args);
  const diff = Array.isArray(tc.content)
    ? tc.content.find((item): item is { type: 'diff'; path: string; oldText?: string; newText: string } => Boolean(item && item.type === 'diff'))
    : undefined;

  if (tc.kind === 'execute' || tc.name === 'run_command') {
    const command =
      (typeof rawInput.CommandLine === 'string' && rawInput.CommandLine)
      || (typeof rawInput.command === 'string' && rawInput.command)
      || tc.title
      || '';
    return {
      toolName: 'Bash',
      toolInput: {
        ...rawInput,
        command,
      },
      toolUseId: tc.toolCallId || '',
      description: tc.title || command || 'Run command',
    };
  }

  if (tc.kind === 'edit' || diff || tc.name === 'write_file' || tc.name === 'edit_file') {
    const filePath =
      (diff && typeof diff.path === 'string' ? diff.path : undefined)
      || (typeof rawInput.Path === 'string' ? rawInput.Path : undefined)
      || (typeof rawInput.file_path === 'string' ? rawInput.file_path : undefined)
      || tc.locations?.[0]?.path
      || '';
    const isEdit = Boolean(
      (diff && typeof diff.oldText === 'string')
      || tc.name === 'edit_file'
      || typeof rawInput.old_string === 'string',
    );
    const toolInput: Record<string, unknown> = {
      ...rawInput,
      ...(filePath ? { file_path: filePath } : {}),
    };
    if (isEdit) {
      if (diff && typeof diff.oldText === 'string') toolInput.old_string = diff.oldText;
      if (diff && typeof diff.newText === 'string') toolInput.new_string = diff.newText;
    } else if (diff && typeof diff.newText === 'string') {
      toolInput.content = diff.newText;
    } else if (typeof rawInput.Content === 'string') {
      toolInput.content = rawInput.Content;
    }
    return {
      toolName: isEdit ? 'Edit' : 'Write',
      toolInput,
      toolUseId: tc.toolCallId || '',
      description: tc.title || filePath || (isEdit ? 'Edit file' : 'Write file'),
    };
  }

  return {
    toolName: tc.name || tc.title || tc.kind || 'Antigravity tool',
    toolInput: rawInput,
    toolUseId: tc.toolCallId || '',
    description: tc.title || tc.name || 'Antigravity tool permission',
  };
}

/**
 * Pick the exact server-provided `optionId` matching the user's decision.
 * Never fabricates an optionId that `agy` did not advertise.
 */
export function resolveAntigravityPermissionOptionId(
  decision: 'allow' | 'deny',
  options: readonly AcpPermissionOption[],
): string | null {
  if (!Array.isArray(options) || options.length === 0) return null;

  if (decision === 'allow') {
    const allowOnce = options.find((o) => o.kind === 'allow_once');
    if (allowOnce) return allowOnce.optionId;
    return null;
  }

  const rejectOnce = options.find((o) => o.kind === 'reject_once');
  if (rejectOnce) return rejectOnce.optionId;
  const rejectAny = options.find((o) => o.kind === 'reject_always');
  if (rejectAny) return rejectAny.optionId;
  return null;
}

export function permissionResultToAcpOutcome(
  result: NativePermissionResult,
  options: readonly AcpPermissionOption[],
): AcpPermissionHandlerResult {
  if (result.behavior === 'allow') {
    const optionId = resolveAntigravityPermissionOptionId('allow', options);
    if (!optionId) {
      // Fail closed: server did not advertise an allow_once option.
      const rejectId = resolveAntigravityPermissionOptionId('deny', options);
      if (rejectId) {
        return { outcome: 'selected', optionId: rejectId };
      }
      throw new Error('Antigravity permission request did not include a selectable optionId');
    }
    return { outcome: 'selected', optionId };
  }

  const rejectId = resolveAntigravityPermissionOptionId('deny', options);
  if (!rejectId) {
    throw new Error('Antigravity permission request did not include a reject optionId');
  }
  return { outcome: 'selected', optionId: rejectId };
}

export interface AntigravityPermissionBridgeDeps {
  createPermissionRequest?: typeof createPermissionRequest;
  getPermissionRequest?: typeof getPermissionRequest;
  registerPendingPermission?: typeof registerPendingPermission;
  issueApprovalToken?: typeof issueApprovalToken;
}

export interface HandleAntigravityPermissionArgs {
  readonly chatSessionId: string;
  readonly acpSessionId: string;
  readonly jsonRpcId: number | string;
  readonly params: AcpRequestPermissionParams;
  readonly emitSse: (line: string) => void;
  readonly abortSignal?: AbortSignal;
  readonly onUserDecision?: (decision: 'allow' | 'deny' | 'timeout' | 'aborted') => void;
  readonly deps?: AntigravityPermissionBridgeDeps;
}

/**
 * Handle a single `session/request_permission` server request from `agy`.
 */
export async function handleAntigravityPermissionRequest(
  args: HandleAntigravityPermissionArgs,
): Promise<AcpPermissionHandlerResult> {
  const deps = args.deps;
  const getPerm = deps?.getPermissionRequest ?? getPermissionRequest;
  const createPerm = deps?.createPermissionRequest ?? createPermissionRequest;
  const registerPerm = deps?.registerPendingPermission ?? registerPendingPermission;
  const issueToken = deps?.issueApprovalToken ?? issueApprovalToken;

  const requestId = makeAntigravityPermissionRequestId(args.acpSessionId, args.jsonRpcId);
  const options = Array.isArray(args.params.options) ? args.params.options : [];

  // If the turn was already cancelled before the request arrived, suppress reply.
  if (args.abortSignal?.aborted) {
    args.onUserDecision?.('aborted');
    return 'cancelled';
  }

  // Idempotent guard against duplicate RPC ids (same pattern as Codex approval bridge).
  const existing = getPerm(requestId);
  if (existing) {
    if (existing.status === 'allow') {
      args.onUserDecision?.('allow');
      return permissionResultToAcpOutcome({ behavior: 'allow' }, options);
    }
    if (existing.status === 'aborted') {
      args.onUserDecision?.('aborted');
      return 'cancelled';
    }
    args.onUserDecision?.(existing.status === 'timeout' ? 'timeout' : 'deny');
    return permissionResultToAcpOutcome(
      { behavior: 'deny', message: existing.message || `Already resolved (${existing.status})` },
      options,
    );
  }

  const summary = buildPermissionToolSummary(args.params);
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

  // Intentionally omit `suggestions`: `agy` only exposes `allow_once` / `reject_once`,
  // so PermissionPrompt must NOT render a misleading "Allow for session" button.
  const sdkPermission: PermissionRequestEvent = {
    permissionRequestId: requestId,
    toolName: summary.toolName,
    toolInput: summary.toolInput,
    toolUseId: summary.toolUseId,
    description: summary.description,
    decisionReason: summary.description,
    approvalToken: issueToken(requestId, expiresAt),
    acpOptions: options.map((o) => ({
      optionId: o.optionId,
      name: o.name || o.optionId,
      kind: o.kind,
    })),
  };

  try {
    createPerm({
      id: requestId,
      sessionId: args.chatSessionId,
      toolName: summary.toolName,
      toolInput: JSON.stringify(summary.toolInput),
      decisionReason: summary.description,
      expiresAt,
    });
  } catch (err) {
    console.warn('[antigravity.permission] createPermissionRequest failed:', err);
  }

  args.emitSse(
    `data: ${JSON.stringify({
      type: 'permission_request',
      data: JSON.stringify(sdkPermission),
    })}\n\n`,
  );

  let timedOut = false;
  const result = await registerPerm(
    requestId,
    summary.toolInput,
    args.abortSignal,
    () => {
      timedOut = true;
      try {
        args.emitSse(`data: ${JSON.stringify(buildPermissionResolvedEvent(requestId))}\n\n`);
      } catch {
        // stream already closed
      }
    },
  );

  // If the turn was cancelled while waiting on permission, the pending DB row
  // has been marked `aborted` by `permission-registry`; do not send a reply to `agy`.
  if (args.abortSignal?.aborted) {
    args.onUserDecision?.('aborted');
    return 'cancelled';
  }

  if (timedOut) {
    args.onUserDecision?.('timeout');
  } else {
    args.onUserDecision?.(result.behavior === 'allow' ? 'allow' : 'deny');
  }

  return permissionResultToAcpOutcome(result, options);
}
