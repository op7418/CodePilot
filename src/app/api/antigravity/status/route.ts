import { NextRequest, NextResponse } from 'next/server';
import {
  getAntigravityAvailability,
  refreshAntigravityAvailability,
} from '@/lib/antigravity/process-manager';
import {
  fetchAntigravityUsage,
  getObservedAntigravityTier,
  type AntigravityUsageSnapshot,
} from '@/lib/antigravity/usage';
import type { AntigravityAvailability } from '@/lib/antigravity/types';
import { isRuntimeRolloutEnabled } from '@/lib/runtime/runtime-catalog';

export interface AntigravityStatusResponse {
  readonly installed: boolean;
  readonly binaryPath: string | null;
  readonly version: string | null;
  readonly availabilityKind: AntigravityAvailability['kind'];
  readonly loginStatus: 'signed_in' | 'signed_out' | 'unknown';
  readonly tier: { readonly name: string; readonly id: string } | null;
  readonly usage: AntigravityUsageSnapshot | null;
  readonly platform: NodeJS.Platform;
  readonly fetchedAt: number;
}

function extractBinaryPath(availability: AntigravityAvailability): string | null {
  switch (availability.kind) {
    case 'installed_idle':
    case 'ready':
    case 'incompatible_version':
      return availability.binary;
    case 'spawn_failed':
      return availability.binary ?? null;
    default:
      return null;
  }
}

function extractVersion(availability: AntigravityAvailability): string | null {
  switch (availability.kind) {
    case 'installed_idle':
    case 'ready':
      return availability.version ?? null;
    case 'incompatible_version':
      return availability.agentVersion ?? null;
    default:
      return null;
  }
}

/**
 * GET /api/antigravity/status
 *
 * On-demand status & Gemini quota snapshot for Settings → Providers ("Harness
 * Accounts") and Settings → Runtime.
 *
 * - Pass `?includeUsage=1` when opening Settings or clicking Refresh to run
 *   `agy -p "/usage" --output-format json` once on demand (never polled).
 * - Never reads local credential files or keychain.
 * - `tier` is populated ONLY from real ACP `session/new` / `session/resume`
 *   `_meta.antigravity.tier` responses; `null` when no session has opened.
 */
export async function GET(request: NextRequest) {
  if (!isRuntimeRolloutEnabled('antigravity_runtime')) {
    return NextResponse.json(
      { error: 'Antigravity Runtime is not enabled in this build.' },
      { status: 404, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const includeUsage = request.nextUrl.searchParams.get('includeUsage') === '1';
  const shouldRefresh = request.nextUrl.searchParams.get('refresh') === '1';
  const availability = shouldRefresh
    ? refreshAntigravityAvailability()
    : getAntigravityAvailability();
  const tier = getObservedAntigravityTier();
  const binaryPath = extractBinaryPath(availability);
  const version = extractVersion(availability);
  const installed =
    availability.kind === 'ready'
    || availability.kind === 'installed_idle'
    || availability.kind === 'incompatible_version'
    || (availability.kind === 'spawn_failed' && binaryPath !== null);

  let loginStatus: AntigravityStatusResponse['loginStatus'] = 'unknown';
  let usage: AntigravityUsageSnapshot | null = null;

  if (!installed) {
    loginStatus = 'signed_out';
  } else if (includeUsage && availability.kind !== 'incompatible_version') {
    const res = await fetchAntigravityUsage();
    if (res.ok) {
      loginStatus = 'signed_in';
      usage = res.snapshot;
    } else {
      // Do NOT fall back to an earlier in-memory observed tier when /usage fails:
      // the user may have signed out since that session ran.
      loginStatus = 'unknown';
    }
  } else if (tier) {
    loginStatus = 'signed_in';
  }

  const payload: AntigravityStatusResponse = {
    installed,
    binaryPath,
    version,
    availabilityKind: availability.kind,
    loginStatus,
    tier: tier ? { name: tier.name, id: tier.id } : null,
    usage,
    platform: process.platform,
    fetchedAt: Date.now(),
  };

  return NextResponse.json(payload, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
