/** Shared sticky terminal semantics for Desktop and Bridge committed turns. */
import type { SSEEvent } from '@/types';
export const NON_SUCCESSFUL_TERMINAL_FINISH_REASONS = new Set(['interrupted', 'inProgress']);
export const DEFAULT_CONVERSATION_ERROR_MESSAGE = 'The conversation ended with an error';

/**
 * Extract concrete error messages from a Claude Agent SDK result frame (#670).
 * Some SDK error turns arrive with `subtype: 'success'` + `is_error: true` and
 * place the failure detail in `result` instead of `errors[]`.
 */
export function extractSdkResultErrors(resultMsg: {
  is_error?: unknown;
  errors?: unknown;
  result?: unknown;
}): string[] {
  const rawErrors = Array.isArray(resultMsg.errors)
    ? resultMsg.errors
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
  if (rawErrors.length > 0) return rawErrors;
  if (resultMsg.is_error && typeof resultMsg.result === 'string') {
    const trimmed = resultMsg.result.trim();
    if (trimmed && trimmed.toLowerCase() !== 'success') {
      return [trimmed];
    }
  }
  return [];
}

/**
 * Format a user-visible error message for an `is_error` result frame (#670).
 * Never surfaces the literal `'success'` subtype as an error message.
 */
export function formatSdkResultErrorMessage(
  errors: readonly string[] | undefined,
  subtype?: unknown,
): string {
  const cleaned = (errors ?? []).map((entry) => entry.trim()).filter(Boolean);
  if (cleaned.length > 0) return cleaned.join('\n');
  if (typeof subtype === 'string') {
    const trimmed = subtype.trim();
    if (trimmed && trimmed.toLowerCase() !== 'success') {
      return trimmed;
    }
  }
  return DEFAULT_CONVERSATION_ERROR_MESSAGE;
}

export function isNonSuccessfulTerminalResult(result: { is_error?: unknown; finish_reason?: unknown }): boolean {
  return !!result.is_error || (typeof result.finish_reason === 'string' && NON_SUCCESSFUL_TERMINAL_FINISH_REASONS.has(result.finish_reason));
}
export function createStreamTurnOutcome() {
  let sawSuccess = false;
  let failed = false;
  return {
    observe(event: Pick<SSEEvent, 'type' | 'data'>) {
      if (event.type === 'error') failed = true;
      if (event.type !== 'result') return;
      try {
        const result = JSON.parse(event.data);
        if (!result || typeof result !== 'object' || Array.isArray(result)) return;
        if (isNonSuccessfulTerminalResult(result)) failed = true;
        else sawSuccess = true;
      } catch { /* malformed data proves no successful terminal */ }
    },
    get successful() { return sawSuccess && !failed; },
  };
}
