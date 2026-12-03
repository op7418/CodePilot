import { NextRequest, NextResponse } from 'next/server';
import { listVisibleScheduledTasks } from '@/lib/scheduled-task-service';

export async function GET(request: NextRequest) {
  try {
    const status = request.nextUrl.searchParams.get('status') || undefined;
    const sourceParam = request.nextUrl.searchParams.get('source');
    const tasks = listVisibleScheduledTasks({ status, source: sourceParam });
    return NextResponse.json({ tasks });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Failed' }, { status: 500 });
  }
}
