import { NextResponse } from 'next/server';
import { hatchWorkspaceBuddy } from '@/lib/buddy-hatch-service';

/**
 * POST /api/workspace/hatch-buddy
 *
 * Generate a buddy for an existing assistant workspace that doesn't have one.
 * Uses workspace path + current timestamp as seed for deterministic generation.
 */
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const { buddyName } = body as { buddyName?: string };
    const result = hatchWorkspaceBuddy(buddyName);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }
    return NextResponse.json({ buddy: result.buddy, alreadyHatched: result.alreadyHatched });
  } catch (e) {
    console.error('[workspace/hatch-buddy] POST failed:', e);
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Failed' }, { status: 500 });
  }
}
