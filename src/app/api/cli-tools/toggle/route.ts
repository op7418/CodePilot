import { NextRequest, NextResponse } from 'next/server';
import { setCliToolEnabled } from '@/lib/extension-state';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json() as { id?: unknown; enabled?: unknown };
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!id || typeof body.enabled !== 'boolean') {
      return NextResponse.json(
        { error: 'id (string) and enabled (boolean) are required' },
        { status: 400 },
      );
    }
    setCliToolEnabled(id, body.enabled);
    return NextResponse.json({ success: true, id, enabled: body.enabled });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to toggle CLI tool' },
      { status: 500 },
    );
  }
}
