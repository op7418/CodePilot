import { NextRequest, NextResponse } from 'next/server';
import { getRecordedTurnMountedExtensions } from '@/lib/extension-injection-matrix';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Returns the ACTUAL extensions recorded during the latest executed turn of
 * `sessionId`. When no turn has run yet in this session (or `sessionId` is
 * absent), returns `{ snapshot: null, reason: 'no_turn_executed' }` — never
 * re-computes from current config or fabricates a default runtime.
 */
export async function GET(request: NextRequest) {
  try {
    const sessionId = request.nextUrl.searchParams.get('sessionId') || undefined;
    if (!sessionId) {
      return NextResponse.json({ snapshot: null, reason: 'no_session' });
    }
    const snapshot = getRecordedTurnMountedExtensions(sessionId);
    if (!snapshot) {
      return NextResponse.json({ snapshot: null, reason: 'no_turn_executed' });
    }
    return NextResponse.json({ snapshot });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to load turn mounts' },
      { status: 500 },
    );
  }
}
