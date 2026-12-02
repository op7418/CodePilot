'use client';

/**
 * AntigravitySessionDivider & AntigravitySessionLostBanner — Phase 4 UX.
 *
 * When `session/resume` fails with `ANTIGRAVITY_SESSION_NOT_FOUND`, Antigravity
 * Runtime never opens a new ACP session silently. Instead,
 * `AntigravitySessionLostBanner` surfaces an explicit inline recovery card
 * telling the user "Antigravity 里的这段会话找不到了" and letting them confirm
 * starting a fresh Antigravity session inside the same chat (without carrying
 * over prior history).
 *
 * Confirmed resets persist `[__ANTIGRAVITY_NEW_SESSION__]` into the transcript,
 * which `MessageList` renders as `<AntigravitySessionDivider />` so the context
 * boundary stays visible across reloads.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from '@/hooks/useTranslation';
import type { TranslationKey } from '@/i18n';
import { Button } from '@/components/ui/button';
import { CodePilotIcon } from '@/components/ui/semantic-icon';
import { ANTIGRAVITY_NEW_SESSION_MARKER } from '@/lib/runtime/thread-execution-binding';
import type { Message } from '@/types';

export { ANTIGRAVITY_NEW_SESSION_MARKER };

/** Pure detector — safe for MessageList and server/unit tests. */
export function parseAntigravityNewSessionMarker(content: string): boolean {
  return content.trim() === ANTIGRAVITY_NEW_SESSION_MARKER;
}

/** Build the persisted marker content string. */
export function buildAntigravityNewSessionMarker(): string {
  return ANTIGRAVITY_NEW_SESSION_MARKER;
}

export function AntigravitySessionDivider() {
  const { t } = useTranslation();

  return (
    <div
      role="separator"
      data-antigravity-new-session-marker
      className="my-3 flex items-center gap-2 px-2 text-[11px] text-muted-foreground"
    >
      <span className="h-px flex-1 bg-border/60" />
      <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-muted/30 px-2.5 py-0.5">
        <CodePilotIcon name="runtime" size={11} aria-hidden />
        {t('antigravitySession.newSessionDivider' as TranslationKey)}
      </span>
      <span className="h-px flex-1 bg-border/60" />
    </div>
  );
}

interface AntigravitySessionLostBannerProps {
  sessionId?: string;
  isStreaming: boolean;
  messages: Message[];
}

export function AntigravitySessionLostBanner({
  sessionId,
  isStreaming,
  messages,
}: AntigravitySessionLostBannerProps) {
  const { t } = useTranslation();
  const [lostEvent, setLostEvent] = useState<{
    message: string;
    actionHint: string;
  } | null>(null);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [optimisticMarkerId, setOptimisticMarkerId] = useState<string | null>(null);

  useEffect(() => {
    if (!sessionId) return;
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.sessionId === sessionId) {
        setLostEvent({
          message: typeof detail.userMessage === 'string' ? detail.userMessage : '',
          actionHint: typeof detail.actionHint === 'string' ? detail.actionHint : '',
        });
        setResetError(null);
      }
    };
    window.addEventListener('antigravity-session-lost', handler);
    return () => window.removeEventListener('antigravity-session-lost', handler);
  }, [sessionId]);

  const handleStartNewSession = useCallback(async () => {
    if (!sessionId || resetting || isStreaming) return;
    setResetting(true);
    setResetError(null);
    try {
      const res = await fetch(
        `/api/chat/sessions/${encodeURIComponent(sessionId)}/antigravity-session/reset`,
        { method: 'POST' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setResetError(
          typeof data.error === 'string'
            ? data.error
            : t('antigravitySession.resetFailed' as TranslationKey),
        );
        return;
      }
      if (data.message && typeof data.message.id === 'string') {
        setOptimisticMarkerId(data.message.id);
      }
      setLostEvent(null);
    } catch {
      setResetError(t('antigravitySession.resetFailed' as TranslationKey));
    } finally {
      setResetting(false);
    }
  }, [isStreaming, resetting, sessionId, t]);

  const showOptimisticDivider =
    optimisticMarkerId !== null && !messages.some((m) => m.id === optimisticMarkerId);

  if (!lostEvent && !showOptimisticDivider) return null;

  return (
    <>
      {showOptimisticDivider && (
        <div className="pb-6">
          <AntigravitySessionDivider />
        </div>
      )}
      {lostEvent && (
        <div
          className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-status-warning/30 bg-status-warning-muted px-4 py-3 text-xs text-status-warning-foreground"
          role="alert"
          data-antigravity-session-lost-banner
        >
          <div className="min-w-0 flex-1">
            <div className="font-medium">
              {lostEvent.message || t('antigravitySession.lostTitle' as TranslationKey)}
            </div>
            <div className="mt-0.5 text-status-warning-foreground/85">
              {lostEvent.actionHint || t('antigravitySession.lostDescription' as TranslationKey)}
            </div>
            {resetError && (
              <div className="mt-1 text-destructive">{resetError}</div>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={resetting || isStreaming}
              onClick={handleStartNewSession}
              className="h-7 px-2.5 text-xs"
            >
              {resetting
                ? t('antigravitySession.startingNewSession' as TranslationKey)
                : t('antigravitySession.startNewSession' as TranslationKey)}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={resetting}
              onClick={() => setLostEvent(null)}
              className="h-7 px-2 text-xs"
            >
              {t('antigravitySession.dismiss' as TranslationKey)}
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
