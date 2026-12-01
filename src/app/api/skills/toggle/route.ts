import { NextRequest, NextResponse } from 'next/server';
import { setSkillEnabled } from '@/lib/extension-state';
import { invalidateSkillCache } from '@/lib/skill-discovery';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json() as { name?: unknown; enabled?: unknown };
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || typeof body.enabled !== 'boolean') {
      return NextResponse.json(
        { error: 'name (string) and enabled (boolean) are required' },
        { status: 400 },
      );
    }
    setSkillEnabled(name, body.enabled);
    invalidateSkillCache();
    return NextResponse.json({ success: true, name, enabled: body.enabled });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to toggle skill' },
      { status: 500 },
    );
  }
}
