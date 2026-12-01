import { NextRequest, NextResponse } from 'next/server';
import { buildTurnMountedExtensionsSnapshot } from '@/lib/extension-injection-matrix';
import { getSession } from '@/lib/db';
import type { RuntimeId } from '@/lib/runtime/runtime-id';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const VALID_RUNTIMES = new Set<RuntimeId>(['claude_code', 'codepilot_runtime', 'codex_runtime']);

export async function GET(request: NextRequest) {
  try {
    const sp = request.nextUrl.searchParams;
    const sessionId = sp.get('sessionId') || undefined;
    const cwdParam = sp.get('cwd') || undefined;
    const runtimeParam = sp.get('runtime') || undefined;

    const session = sessionId ? getSession(sessionId) : null;
    const workingDirectory = cwdParam || session?.working_directory || undefined;

    let runtimeId: RuntimeId = 'codepilot_runtime';
    if (runtimeParam && VALID_RUNTIMES.has(runtimeParam as RuntimeId)) {
      runtimeId = runtimeParam as RuntimeId;
    } else if (session?.runtime_pin && VALID_RUNTIMES.has(session.runtime_pin as RuntimeId)) {
      runtimeId = session.runtime_pin as RuntimeId;
    }

    const snapshot = buildTurnMountedExtensionsSnapshot({
      runtimeId,
      workingDirectory,
      sessionId,
    });
    return NextResponse.json(snapshot);
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to load turn mounts' },
      { status: 500 },
    );
  }
}
