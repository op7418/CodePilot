import { NextRequest, NextResponse } from 'next/server';
import { createScheduledTaskFromInput } from '@/lib/scheduled-task-service';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const result = createScheduledTaskFromInput(body);
    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          ...(result.code ? { code: result.code } : {}),
        },
        { status: result.status },
      );
    }
    return NextResponse.json({ task: result.task });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Failed' }, { status: 500 });
  }
}
