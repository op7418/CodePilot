import { NextRequest } from 'next/server';
import { getTokenUsageStats, type UsageRuntimeFilter } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const VALID_RUNTIME_FILTERS = new Set<UsageRuntimeFilter>([
  'all',
  'claude_code',
  'codepilot_runtime',
  'codex_runtime',
  'unknown',
]);

export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;
    const daysParam = searchParams.get('days');
    const days = daysParam ? Math.min(Math.max(parseInt(daysParam, 10) || 30, 1), 365) : 30;
    const runtimeParam = searchParams.get('runtime') as UsageRuntimeFilter | null;
    const runtimeFilter: UsageRuntimeFilter =
      runtimeParam && VALID_RUNTIME_FILTERS.has(runtimeParam) ? runtimeParam : 'all';

    const stats = getTokenUsageStats(days, undefined, { runtime: runtimeFilter });
    return Response.json(stats);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to fetch usage stats';
    return Response.json({ error: message }, { status: 500 });
  }
}
