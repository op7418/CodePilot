/**
 * Pure, browser-safe helpers for Antigravity session-lost SSE error payloads.
 *
 * Shared between server (`src/lib/antigravity/runtime.ts`) and client
 * (`src/lib/stream-session-manager.ts`, `ChatView.tsx`) so the client bundle
 * never imports Node-only runtime modules.
 */

export const ANTIGRAVITY_SESSION_NOT_FOUND_CODE = 'ANTIGRAVITY_SESSION_NOT_FOUND' as const;
export const ANTIGRAVITY_SESSION_NOT_FOUND_MESSAGE = 'Antigravity 里的这段会话找不到了';
export const ANTIGRAVITY_SESSION_NOT_FOUND_HINT =
  '可以在当前聊天里开启一段新的 Antigravity 会话（不带旧历史），或新建聊天。';

export interface AntigravitySessionNotFoundPayload {
  readonly code: typeof ANTIGRAVITY_SESSION_NOT_FOUND_CODE;
  readonly category: 'session_not_found';
  readonly userMessage: string;
  readonly actionHint: string;
  readonly details?: string;
}

export class AntigravitySessionNotFoundError extends Error {
  readonly code = ANTIGRAVITY_SESSION_NOT_FOUND_CODE;
  readonly details?: string;

  constructor(details?: string) {
    super(ANTIGRAVITY_SESSION_NOT_FOUND_MESSAGE);
    this.name = 'AntigravitySessionNotFoundError';
    this.details = details;
  }
}

export function formatAntigravitySessionNotFoundPayload(details?: string): string {
  const payload: AntigravitySessionNotFoundPayload = {
    code: ANTIGRAVITY_SESSION_NOT_FOUND_CODE,
    category: 'session_not_found',
    userMessage: ANTIGRAVITY_SESSION_NOT_FOUND_MESSAGE,
    actionHint: ANTIGRAVITY_SESSION_NOT_FOUND_HINT,
    ...(details && details.trim().length > 0 ? { details: details.trim() } : {}),
  };
  return JSON.stringify(payload);
}

export function parseAntigravitySessionNotFoundPayload(
  rawError: string | null | undefined,
): AntigravitySessionNotFoundPayload | null {
  if (!rawError || rawError[0] !== '{') return null;
  try {
    const parsed = JSON.parse(rawError) as Partial<AntigravitySessionNotFoundPayload>;
    if (
      parsed.code === ANTIGRAVITY_SESSION_NOT_FOUND_CODE
      && typeof parsed.userMessage === 'string'
    ) {
      return {
        code: ANTIGRAVITY_SESSION_NOT_FOUND_CODE,
        category: 'session_not_found',
        userMessage: parsed.userMessage,
        actionHint: typeof parsed.actionHint === 'string'
          ? parsed.actionHint
          : ANTIGRAVITY_SESSION_NOT_FOUND_HINT,
        ...(typeof parsed.details === 'string' ? { details: parsed.details } : {}),
      };
    }
  } catch {
    // Plain text error — not a structured session-not-found payload.
  }
  return null;
}
