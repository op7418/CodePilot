import { NextRequest, NextResponse } from 'next/server';
import {
  removeCliToolFromCodePilot,
  restoreCliToolInCodePilot,
} from '@/lib/extension-state';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json() as { id?: unknown; action?: unknown };
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const action = body.action === 'restore' ? 'restore' : 'remove';
    if (!id) {
      return NextResponse.json({ error: 'id (string) is required' }, { status: 400 });
    }
    if (action === 'restore') {
      restoreCliToolInCodePilot(id);
    } else {
      removeCliToolFromCodePilot(id);
    }
    return NextResponse.json({ success: true, id, action });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to update CLI tool visibility' },
      { status: 500 },
    );
  }
}
