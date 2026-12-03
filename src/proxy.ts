import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { validateProxyApiRequest } from '@/lib/local-request-guard';

/**
 * Next.js 16 Proxy — global loopback Host, per-launch App Token, and
 * cross-site guard for all `/api/*` routes.
 */
export function proxy(request: NextRequest) {
  const error = validateProxyApiRequest(request);
  if (error) {
    return NextResponse.json(
      { error: error.error },
      { status: error.status, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  return NextResponse.next();
}

export const config = {
  matcher: ['/api/:path*'],
};
