import { bindAssistantMemory } from '@/lib/memory-binding';
import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import { getSetting, getDb } from '@/lib/db';
import { getLatestSessionByWorkingDirectory, createSession } from '@/lib/db';
import {
  AutomaticSessionRouteError,
  isHarnessOnlyProviderId,
  resolveAutomaticSessionRoute,
} from '@/lib/runtime/automatic-session-route';

export async function POST(request: NextRequest) {
  try {
    const workspacePath = getSetting('assistant_workspace_path');
    if (!workspacePath) {
      return NextResponse.json({ error: 'No workspace path configured' }, { status: 400 });
    }

    // Validate that the workspace directory actually exists and is accessible
    try {
      const stat = fs.statSync(workspacePath);
      if (!stat.isDirectory()) {
        return NextResponse.json({ error: 'Workspace path is not a directory', code: 'not_a_directory' }, { status: 400 });
      }
      fs.accessSync(workspacePath, fs.constants.R_OK | fs.constants.W_OK);
    } catch {
      return NextResponse.json({ error: 'Workspace path does not exist or is not accessible', code: 'path_invalid' }, { status: 400 });
    }

    const body = await request.json().catch(() => ({}));
    const { mode } = body as { mode?: 'onboarding' | 'checkin' | 'new' };

    // For onboarding / new: always create a fresh CodePilot Runtime session.
    // For checkin: reuse latest bound CodePilot Runtime user session if one exists;
    // never reuse or mutate legacy Claude Code / Codex sessions.
    const session = getDb().transaction(() => {
      let session;
      if (mode === 'checkin') {
        const latest = getLatestSessionByWorkingDirectory(workspacePath, {
          includeSources: ['user'],
          runtimePins: ['codepilot_runtime'],
          boundOnly: true,
        });
        if (latest && latest.provider_id && !isHarnessOnlyProviderId(latest.provider_id) && latest.model) {
          session = latest;
        }
      }

      if (!session) {
        const rawProviderId = typeof body.provider_id === 'string' ? body.provider_id.trim() : '';
        // Ignore harness-only client hints (e.g. localStorage 'env' / 'codex_account')
        // so assistant session creation resolves a valid CodePilot provider cleanly.
        const safeProviderId = rawProviderId && !isHarnessOnlyProviderId(rawProviderId)
          ? rawProviderId
          : '';
        const model = safeProviderId && typeof body.model === 'string' ? body.model : '';
        const callScene = mode === 'onboarding' ? 'user_onboarding' : 'user_checkin';
        const route = resolveAutomaticSessionRoute(callScene, {
          modelId: model || undefined,
          providerId: safeProviderId || undefined,
        });
        session = createSession(
          undefined,
          route.modelId,
          undefined,
          workspacePath,
          'code',
          route.providerId,
          undefined,
          undefined,
          undefined,
          {
            runtimeId: 'codepilot_runtime',
            state: 'bound',
            source: 'assistant_session_create',
          },
        );
      }

      bindAssistantMemory(session.id);
      return session;
    })();
    return NextResponse.json({ session, isNew: !session.sdk_session_id });
  } catch (e) {
    if (e instanceof Error && e.message === 'MEMORY_BINDING_SCOPE_MISMATCH') {
      return NextResponse.json({ error: 'Assistant workspace changed; retry opening the assistant.', code: 'assistant_scope_changed' }, { status: 409 });
    }
    if (e instanceof AutomaticSessionRouteError && e.code === 'NO_CODEPILOT_PROVIDER') {
      return NextResponse.json({ error: e.message, code: e.code }, { status: 409 });
    }
    console.error('[workspace/session] POST failed:', e);
    return NextResponse.json({ error: 'Failed to create/find session' }, { status: 500 });
  }
}
