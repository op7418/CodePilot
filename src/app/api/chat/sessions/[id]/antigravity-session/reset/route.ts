import { NextRequest } from 'next/server';
import crypto from 'node:crypto';
import {
  acquireSessionLock,
  addMessage,
  getSession,
  releaseSessionLock,
} from '@/lib/db';
import { clearRuntimeSessionRef } from '@/lib/runtime/session-store';
import { isRuntimeRolloutEnabled } from '@/lib/runtime/runtime-catalog';
import { dropAntigravityLiveSession } from '@/lib/antigravity/runtime';
import { ANTIGRAVITY_NEW_SESSION_MARKER } from '@/lib/runtime/thread-execution-binding';

/**
 * POST /api/chat/sessions/[id]/antigravity-session/reset
 *
 * Explicit user-confirmed action to start a fresh Antigravity ACP session inside
 * an existing chat after `session/resume` failed ("Antigravity 里的这段会话找不到了").
 *
 * - Clears ONLY the persisted `antigravity_session_id` ref and in-memory live
 *   session state (never touches other runtimes or external `agy` records).
 * - Inserts a persisted divider marker (`[__ANTIGRAVITY_NEW_SESSION__]`) so the
 *   transcript clearly marks that messages below run in a fresh ACP session
 *   without carrying over prior history.
 */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!isRuntimeRolloutEnabled('antigravity_runtime')) {
    return Response.json(
      { error: 'Antigravity runtime is not enabled.', code: 'RUNTIME_NOT_ENABLED' },
      { status: 403 },
    );
  }

  const { id } = await params;
  const session = getSession(id);
  if (!session) {
    return Response.json({ error: 'Session not found' }, { status: 404 });
  }
  if (session.runtime_pin !== 'antigravity_runtime') {
    return Response.json(
      {
        error: 'Session is not bound to Antigravity runtime.',
        code: 'RUNTIME_MISMATCH',
      },
      { status: 400 },
    );
  }

  const lockId = crypto.randomUUID();
  const acquired = acquireSessionLock(id, lockId, 'antigravity-session-reset', 10);
  if (!acquired) {
    return Response.json(
      {
        error: 'Cannot reset Antigravity session while a turn is in progress.',
        code: 'SESSION_BUSY',
      },
      { status: 409 },
    );
  }

  try {
    dropAntigravityLiveSession(id);
    clearRuntimeSessionRef(id, 'antigravity_runtime');
    const markerMessage = addMessage(id, 'user', ANTIGRAVITY_NEW_SESSION_MARKER);
    return Response.json({
      ok: true,
      message: markerMessage,
    });
  } finally {
    releaseSessionLock(id, lockId);
  }
}
