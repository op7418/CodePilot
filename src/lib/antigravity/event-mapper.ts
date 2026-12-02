/**
 * Antigravity ACP → canonical CodePilot RuntimeRunEvent & SSE event mapper.
 *
 * Pure translation layer verified against real `agy` 1.5.21 captured fixtures
 * under `src/__tests__/fixtures/antigravity-acp/`.
 *
 * Key invariants:
 * - `agent_message_chunk` → `assistant_delta` (SSE `text`)
 * - `agent_thought_chunk` → dedicated `thinking` event (SSE `thinking`)
 * - `tool_call` / `tool_call_update` → `tool_started` / `command_started` /
 *   `tool_completed` (+ `file_changed` for file edits / diff payloads)
 * - `usage_update { used, size }` → `usage_updated` using the harness's real
 *   context counters (never fabricated)
 * - `session/prompt` result usage → `TokenUsage` with NO cost estimation
 *   (`cost_usd` omitted because `agy` does not report pricing)
 * - `session_info_update { title }` → `session_title` event (consumed via CAS
 *   that never overwrites manually edited titles)
 * - `available_commands_update` → recorded silently (not rendered in v1)
 * - Unknown `sessionUpdate` kinds → `unknown_item` (never silently dropped)
 */

import type { TokenUsage } from '@/types';
import type { RuntimeRunEvent } from '@/lib/runtime/contract';
import {
  getAcpUpdateText,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpPromptResult,
  type AcpSessionUpdate,
  type AcpToolCallContentItem,
  type AcpUsage,
} from './types';

export type AntigravityMappedEvent =
  | { readonly kind: 'runtime'; readonly event: RuntimeRunEvent }
  | { readonly kind: 'thinking'; readonly text: string }
  | { readonly kind: 'session_title'; readonly title: string }
  | { readonly kind: 'config_options'; readonly configOptions: readonly AcpConfigOption[] }
  | { readonly kind: 'current_mode'; readonly modeId: string }
  | { readonly kind: 'available_commands'; readonly commands: readonly AcpAvailableCommand[] };

export interface AntigravityToolCallSnapshot {
  readonly toolCallId: string;
  readonly name: string;
  readonly kind?: string;
  readonly title?: string;
  readonly locations?: readonly string[];
}

export interface AntigravityMapperState {
  readonly toolsById: Map<string, AntigravityToolCallSnapshot>;
  readonly emittedToolStarts: Set<string>;
  readonly emittedToolCompletions: Set<string>;
  lastContextUsed: number | null;
  lastContextSize: number | null;
  sawAssistantText: boolean;
  sawUserPermissionDenial: boolean;
}

export function createAntigravityMapperState(): AntigravityMapperState {
  return {
    toolsById: new Map(),
    emittedToolStarts: new Set(),
    emittedToolCompletions: new Set(),
    lastContextUsed: null,
    lastContextSize: null,
    sawAssistantText: false,
    sawUserPermissionDenial: false,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function firstString(...candidates: readonly unknown[]): string | undefined {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) return c;
  }
  return undefined;
}

function extractDiffItems(
  content: readonly AcpToolCallContentItem[] | undefined,
): Array<{ path: string; oldText?: string; newText?: string }> {
  if (!Array.isArray(content)) return [];
  const diffs: Array<{ path: string; oldText?: string; newText?: string }> = [];
  for (const item of content) {
    if (item && item.type === 'diff' && typeof item.path === 'string' && item.path.length > 0) {
      diffs.push({
        path: item.path,
        ...(typeof item.oldText === 'string' ? { oldText: item.oldText } : {}),
        ...(typeof item.newText === 'string' ? { newText: item.newText } : {}),
      });
    }
  }
  return diffs;
}

function extractTextContent(
  content: readonly AcpToolCallContentItem[] | undefined,
): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'content' && item.content && typeof item.content.text === 'string') {
      parts.push(item.content.text);
    }
  }
  return parts.join('\n');
}

function formatDiffSummaryText(
  diffs: ReadonlyArray<{ path: string; oldText?: string; newText?: string }>,
): string {
  return diffs
    .map((diff) => {
      const header = `--- ${diff.path}\n+++ ${diff.path}`;
      const oldLines = typeof diff.oldText === 'string'
        ? diff.oldText.split('\n').map((line) => `-${line}`).join('\n')
        : '';
      const newLines = typeof diff.newText === 'string'
        ? diff.newText.split('\n').map((line) => `+${line}`).join('\n')
        : '';
      return [header, oldLines, newLines].filter(Boolean).join('\n');
    })
    .join('\n\n');
}

function normalizeEditTool(
  rawName: string | undefined,
  rawInput: Record<string, unknown>,
  locations: readonly string[] | undefined,
  diffs: ReadonlyArray<{ path: string; oldText?: string; newText?: string }>,
): { name: 'Write' | 'Edit'; input: Record<string, unknown>; paths: string[]; operation: 'created' | 'modified' } {
  const firstDiff = diffs[0];
  const filePath = firstString(
    firstDiff?.path,
    rawInput.file_path,
    rawInput.Path,
    rawInput.path,
    rawInput.TargetFile,
    locations?.[0],
  );
  const oldStr = firstString(firstDiff?.oldText, rawInput.old_string, rawInput.TargetContent, rawInput.oldText);
  const newStr = firstString(firstDiff?.newText, rawInput.new_string, rawInput.ReplacementContent, rawInput.newText);
  const contentStr = firstString(rawInput.content, rawInput.Content, firstDiff?.newText);
  const isEdit = Boolean(
    oldStr !== undefined
    || rawName === 'edit_file'
    || rawName === 'replace_file_content'
    || rawName === 'multi_replace_file_content',
  );

  const normalizedInput: Record<string, unknown> = {
    ...rawInput,
    ...(filePath ? { file_path: filePath } : {}),
  };
  if (isEdit) {
    if (oldStr !== undefined) normalizedInput.old_string = oldStr;
    if (newStr !== undefined) normalizedInput.new_string = newStr;
  } else if (contentStr !== undefined) {
    normalizedInput.content = contentStr;
  }

  const pathSet = new Set<string>();
  for (const d of diffs) pathSet.add(d.path);
  if (filePath) pathSet.add(filePath);
  for (const loc of locations ?? []) {
    if (loc) pathSet.add(loc);
  }

  return {
    name: isEdit ? 'Edit' : 'Write',
    input: normalizedInput,
    paths: Array.from(pathSet),
    operation: isEdit ? 'modified' : 'created',
  };
}

function extractCommandLine(
  rawInput: Record<string, unknown>,
  title: string | undefined,
): { command: string; cwd?: string } {
  const command = firstString(
    rawInput.command,
    rawInput.CommandLine,
    rawInput.cmd,
    title,
  ) ?? '';
  const cwd = firstString(rawInput.cwd, rawInput.Cwd);
  return { command, ...(cwd ? { cwd } : {}) };
}

function normalizeLocationPaths(
  locations: ReadonlyArray<{ path?: string }> | undefined,
): string[] {
  if (!Array.isArray(locations)) return [];
  return locations
    .map((loc) => (loc && typeof loc.path === 'string' ? loc.path : ''))
    .filter(Boolean);
}

function isEditToolCall(name: string | undefined, kind: string | undefined, diffsCount: number): boolean {
  if (kind === 'edit' || diffsCount > 0) return true;
  if (!name) return false;
  return (
    name === 'write_file'
    || name === 'write_to_file'
    || name === 'edit_file'
    || name === 'replace_file_content'
    || name === 'multi_replace_file_content'
  );
}

function isCommandToolCall(name: string | undefined, kind: string | undefined): boolean {
  return kind === 'execute' || name === 'run_command';
}

function extractToolOutputString(
  content: readonly AcpToolCallContentItem[] | undefined,
  rawOutput: unknown,
  diffs: ReadonlyArray<{ path: string; oldText?: string; newText?: string }>,
): string {
  const textContent = extractTextContent(content);
  if (textContent) return textContent;

  if (diffs.length > 0) {
    return formatDiffSummaryText(diffs);
  }

  if (typeof rawOutput === 'string') return rawOutput;
  if (rawOutput && typeof rawOutput === 'object') {
    const rec = rawOutput as Record<string, unknown>;
    if (typeof rec.output === 'string') return rec.output;
    if (typeof rec.error === 'string') return rec.error;
    const serialized = JSON.stringify(rawOutput);
    return serialized === '{}' ? 'Completed' : serialized;
  }
  return '';
}

/**
 * Translate a single ACP `session/update` notification payload into zero or
 * more canonical Antigravity mapped events.
 */
export function mapAntigravitySessionUpdate(
  sessionId: string,
  update: AcpSessionUpdate,
  state: AntigravityMapperState,
): AntigravityMappedEvent[] {
  const base = { runtimeId: 'antigravity_runtime' as const, sessionId };

  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      const text = getAcpUpdateText(update, 'agent_message_chunk');
      if (!text) return [];
      state.sawAssistantText = true;
      return [{ kind: 'runtime', event: { ...base, type: 'assistant_delta', text } }];
    }

    case 'agent_thought_chunk': {
      const text = getAcpUpdateText(update, 'agent_thought_chunk');
      if (!text) return [];
      return [{ kind: 'thinking', text }];
    }

    case 'usage_update': {
      const used = typeof update.used === 'number' && Number.isFinite(update.used) && update.used >= 0
        ? Math.floor(update.used)
        : undefined;
      const size = typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0
        ? Math.floor(update.size)
        : undefined;
      if (used === undefined && size === undefined) return [];
      if (used !== undefined) state.lastContextUsed = used;
      if (size !== undefined) state.lastContextSize = size;
      return [
        {
          kind: 'runtime',
          event: {
            ...base,
            type: 'usage_updated',
            ...(used !== undefined ? { inputTokens: used } : {}),
            ...(size !== undefined ? { contextWindow: size } : {}),
          },
        },
      ];
    }

    case 'session_info_update': {
      const title = typeof update.title === 'string' ? update.title.trim() : '';
      if (!title) return [];
      return [{ kind: 'session_title', title }];
    }

    case 'config_option_update': {
      const options = Array.isArray(update.configOptions) ? update.configOptions : [];
      if (options.length === 0) return [];
      return [{ kind: 'config_options', configOptions: options }];
    }

    case 'current_mode_update': {
      const modeId = typeof update.currentModeId === 'string' ? update.currentModeId.trim() : '';
      if (!modeId) return [];
      return [{ kind: 'current_mode', modeId }];
    }

    case 'available_commands_update': {
      const commands = Array.isArray(update.availableCommands) ? update.availableCommands : [];
      return [{ kind: 'available_commands', commands }];
    }

    case 'tool_call': {
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
      if (!toolCallId) return [];
      const rawInput = asRecord(update.rawInput ?? update.args);
      const locations = normalizeLocationPaths(
        Array.isArray(update.locations) ? (update.locations as Array<{ path?: string }>) : undefined,
      );
      const diffs = extractDiffItems(
        Array.isArray(update.content) ? (update.content as AcpToolCallContentItem[]) : undefined,
      );
      const rawName = typeof update.name === 'string' ? update.name : undefined;
      const kind = typeof update.kind === 'string' ? update.kind : undefined;
      const title = typeof update.title === 'string' ? update.title : undefined;

      state.toolsById.set(toolCallId, {
        toolCallId,
        name: rawName || title || kind || 'tool',
        kind,
        title,
        locations,
      });

      if (state.emittedToolStarts.has(toolCallId)) return [];
      state.emittedToolStarts.add(toolCallId);

      if (isCommandToolCall(rawName, kind)) {
        const { command, cwd } = extractCommandLine(rawInput, title);
        return [
          {
            kind: 'runtime',
            event: {
              ...base,
              type: 'command_started',
              commandId: toolCallId,
              command,
              ...(cwd ? { cwd } : {}),
            },
          },
        ];
      }

      if (isEditToolCall(rawName, kind, diffs.length)) {
        const normalized = normalizeEditTool(rawName, rawInput, locations, diffs);
        return [
          {
            kind: 'runtime',
            event: {
              ...base,
              type: 'tool_started',
              toolId: toolCallId,
              name: normalized.name,
              input: normalized.input,
            },
          },
        ];
      }

      const displayName = rawName === 'read_file' ? 'Read' : (rawName || title || kind || 'tool');
      const normalizedInput: Record<string, unknown> = { ...rawInput };
      if (displayName === 'Read' && !normalizedInput.file_path) {
        const fp = firstString(rawInput.Path, rawInput.path, locations[0]);
        if (fp) normalizedInput.file_path = fp;
      }
      return [
        {
          kind: 'runtime',
          event: {
            ...base,
            type: 'tool_started',
            toolId: toolCallId,
            name: displayName,
            input: normalizedInput,
          },
        },
      ];
    }

    case 'tool_call_update': {
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
      if (!toolCallId) return [];
      const prior = state.toolsById.get(toolCallId);
      const rawName = (typeof update.name === 'string' ? update.name : undefined) ?? prior?.name;
      const kind = (typeof update.kind === 'string' ? update.kind : undefined) ?? prior?.kind;
      const title = (typeof update.title === 'string' ? update.title : undefined) ?? prior?.title;
      const locations = normalizeLocationPaths(
        Array.isArray(update.locations) ? (update.locations as Array<{ path?: string }>) : undefined,
      );
      const effectiveLocations = locations.length > 0 ? locations : (prior?.locations ?? []);
      const rawInput = asRecord(update.rawInput ?? update.args);
      const contentItems = Array.isArray(update.content)
        ? (update.content as AcpToolCallContentItem[])
        : undefined;
      const diffs = extractDiffItems(contentItems);
      const status = typeof update.status === 'string' ? update.status : undefined;

      const out: AntigravityMappedEvent[] = [];

      // If `tool_call_update` arrived without a preceding `tool_call`, emit start first.
      if (!state.emittedToolStarts.has(toolCallId)) {
        state.emittedToolStarts.add(toolCallId);
        state.toolsById.set(toolCallId, {
          toolCallId,
          name: rawName || title || kind || 'tool',
          kind,
          title,
          locations: effectiveLocations,
        });
        if (isCommandToolCall(rawName, kind)) {
          const { command, cwd } = extractCommandLine(rawInput, title);
          out.push({
            kind: 'runtime',
            event: {
              ...base,
              type: 'command_started',
              commandId: toolCallId,
              command,
              ...(cwd ? { cwd } : {}),
            },
          });
        } else if (isEditToolCall(rawName, kind, diffs.length)) {
          const normalized = normalizeEditTool(rawName, rawInput, effectiveLocations, diffs);
          out.push({
            kind: 'runtime',
            event: {
              ...base,
              type: 'tool_started',
              toolId: toolCallId,
              name: normalized.name,
              input: normalized.input,
            },
          });
        } else {
          out.push({
            kind: 'runtime',
            event: {
              ...base,
              type: 'tool_started',
              toolId: toolCallId,
              name: rawName || title || kind || 'tool',
              input: rawInput,
            },
          });
        }
      }

      if (status !== 'completed' && status !== 'failed') {
        return out;
      }

      if (state.emittedToolCompletions.has(toolCallId)) {
        return out;
      }
      state.emittedToolCompletions.add(toolCallId);

      const outputText = extractToolOutputString(contentItems, update.rawOutput, diffs);
      if (status === 'failed') {
        out.push({
          kind: 'runtime',
          event: {
            ...base,
            type: 'tool_completed',
            toolId: toolCallId,
            error: outputText || 'Tool call failed',
          },
        });
        return out;
      }

      out.push({
        kind: 'runtime',
        event: {
          ...base,
          type: 'tool_completed',
          toolId: toolCallId,
          output: outputText || 'Completed',
        },
      });

      if (isEditToolCall(rawName, kind, diffs.length)) {
        const normalized = normalizeEditTool(rawName, rawInput, effectiveLocations, diffs);
        if (normalized.paths.length > 0) {
          out.push({
            kind: 'runtime',
            event: {
              ...base,
              type: 'file_changed',
              paths: normalized.paths,
              operation: normalized.operation,
            },
          });
        }
      }
      return out;
    }

    default: {
      // Contract invariant: never silently drop unknown sessionUpdate payloads.
      const sourceType = typeof update.sessionUpdate === 'string' && update.sessionUpdate.length > 0
        ? update.sessionUpdate
        : 'unknown';
      return [
        {
          kind: 'runtime',
          event: {
            ...base,
            type: 'unknown_item',
            sourceType,
            payload: update,
          },
        },
      ];
    }
  }
}

/**
 * Convert ACP `session/prompt` usage to CodePilot's `TokenUsage` shape.
 * Deliberately omits `cost_usd`: `agy` reports tokens only, and CodePilot
 * must never fabricate or estimate pricing for Antigravity.
 */
export function mapAcpUsageToTokenUsage(
  usage: AcpUsage | undefined,
  contextWindow?: number | null,
): TokenUsage | null {
  if (!usage) return null;
  const inputTokens =
    typeof usage.inputTokens === 'number' && Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0
      ? usage.inputTokens
      : undefined;
  const outputTokens =
    typeof usage.outputTokens === 'number' && Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0
      ? usage.outputTokens
      : undefined;
  if (inputTokens === undefined || outputTokens === undefined) return null;

  const cacheRead =
    typeof usage.cachedReadTokens === 'number'
    && Number.isSafeInteger(usage.cachedReadTokens)
    && usage.cachedReadTokens >= 0
      ? usage.cachedReadTokens
      : undefined;
  const cacheWrite =
    typeof usage.cachedWriteTokens === 'number'
    && Number.isSafeInteger(usage.cachedWriteTokens)
    && usage.cachedWriteTokens >= 0
      ? usage.cachedWriteTokens
      : undefined;

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_creation_input_tokens: cacheWrite } : {}),
    ...(typeof contextWindow === 'number' && contextWindow > 0 ? { contextWindow } : {}),
  };
}

/**
 * Human-readable notice shown when the user denied a permission request and
 * `agy` terminated the turn cleanly with no assistant text.
 */
export const ANTIGRAVITY_PERMISSION_DENIED_TURN_NOTICE = '已拒绝，本轮结束。';

/**
 * Translate a `RuntimeRunEvent` emitted by the Antigravity mapper into an SSE
 * wire line compatible with CodePilot's `useSSEStream` and `collectStreamResponse`.
 */
export function antigravityRunEventToSseLine(event: RuntimeRunEvent): string {
  switch (event.type) {
    case 'assistant_delta':
      return `data: ${JSON.stringify({ type: 'text', data: event.text })}\n\n`;
    case 'tool_started':
      return `data: ${JSON.stringify({
        type: 'tool_use',
        data: JSON.stringify({ id: event.toolId, name: event.name, input: event.input ?? {} }),
      })}\n\n`;
    case 'tool_completed': {
      const isError = typeof event.error === 'string' && event.error.length > 0;
      const content = isError
        ? event.error!
        : typeof event.output === 'string'
          ? event.output
          : event.output == null
            ? ''
            : JSON.stringify(event.output);
      return `data: ${JSON.stringify({
        type: 'tool_result',
        data: JSON.stringify({
          tool_use_id: event.toolId,
          content,
          ...(isError ? { is_error: true } : {}),
        }),
      })}\n\n`;
    }
    case 'command_started':
      return `data: ${JSON.stringify({
        type: 'tool_use',
        data: JSON.stringify({
          id: event.commandId,
          name: 'Bash',
          input: { command: event.command, ...(event.cwd ? { cwd: event.cwd } : {}) },
        }),
      })}\n\n`;
    case 'file_changed':
      return `data: ${JSON.stringify({
        type: 'file_changed',
        data: JSON.stringify({ paths: event.paths }),
      })}\n\n`;
    case 'usage_updated':
      return `data: ${JSON.stringify({
        type: 'context_usage',
        data: JSON.stringify({
          input_tokens: event.inputTokens,
          output_tokens: event.outputTokens,
          model_context_window: event.contextWindow,
        }),
      })}\n\n`;
    case 'run_completed':
      return `data: ${JSON.stringify({
        type: 'result',
        data: JSON.stringify({ finish_reason: event.finishReason ?? 'end_turn' }),
      })}\n\n`;
    case 'run_failed':
      return `data: ${JSON.stringify({ type: 'error', data: event.message })}\n\n`;
    case 'unknown_item':
      return `data: ${JSON.stringify({
        type: 'status',
        data: JSON.stringify({
          kind: `antigravity.${event.sourceType}`,
          payload: event.payload,
        }),
      })}\n\n`;
  }
}

/**
 * Build the terminal `result` SSE line for a completed `session/prompt` call.
 * Maps `stopReason: 'cancelled'` to `finish_reason: 'interrupted'` so the
 * collector treats cancelled turns as non-successful stops rather than errors.
 */
export function buildAntigravityResultSseLine(
  promptResult: AcpPromptResult,
  state: AntigravityMapperState,
): string {
  const finishReason = promptResult.stopReason === 'cancelled'
    ? 'interrupted'
    : (promptResult.stopReason || 'end_turn');
  const usage = mapAcpUsageToTokenUsage(promptResult.usage, state.lastContextSize);
  return `data: ${JSON.stringify({
    type: 'result',
    data: JSON.stringify({
      finish_reason: finishReason,
      ...(usage ? { usage } : {}),
    }),
  })}\n\n`;
}
