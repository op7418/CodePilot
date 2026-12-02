/**
 * Antigravity on-demand `/usage` quota reader and in-memory session tier store.
 *
 * Compliance & D5 invariants:
 * - Invokes ONLY `agy -p "/usage" --output-format json` from
 *   `ANTIGRAVITY_ALLOWED_ARGS.usage` on explicit Settings page load or Refresh
 *   click. NEVER polls in the background (zero `setInterval` timers).
 * - NEVER reads local credential/config directories or OS secret stores.
 * - Filters strictly to Gemini quota buckets (U2); Claude / GPT / 3P buckets
 *   are dropped.
 * - Any bucket whose `reset_time` has year <= 1970 (e.g. `1970-01-01T00:00:00Z`)
 *   omits `resetTime` so the UI renders remaining percentage only.
 * - Returns `null` snapshot on command failure or missing fields so the UI
 *   omits the quota card instead of displaying fake zeros.
 * - Observed tier (`_meta.antigravity.tier`) comes strictly from real
 *   `session/new` / `session/resume` responses; `null` when no session opened.
 */

import { spawn } from 'node:child_process';
import { isServerRecoverySafeMode } from '../server-recovery-safe-mode';
import { ANTIGRAVITY_ALLOWED_ARGS } from './args';
import { buildAntigravityLaunch, findAntigravityBinary } from './binary-discovery';
import { buildAntigravityAcpEnv } from './process-manager';
import type { AcpTierInfo } from './types';

const DEFAULT_USAGE_TIMEOUT_MS = 12_000;

export interface AntigravityUsageBucket {
  readonly id: string;
  readonly name: string;
  readonly window: string;
  readonly remainingFraction: number;
  readonly remainingPercent: number;
  /** Omitted when upstream reports 1970 epoch or an unparseable timestamp. */
  readonly resetTime?: string;
}

export interface AntigravityUsageSnapshot {
  readonly groupName: string;
  readonly buckets: readonly AntigravityUsageBucket[];
}

export type AntigravityUsageFetchResult =
  | { readonly ok: true; readonly snapshot: AntigravityUsageSnapshot }
  | { readonly ok: false; readonly reason: 'not_installed' | 'unavailable'; readonly snapshot: null };

interface RawUsageBucket {
  id?: unknown;
  name?: unknown;
  window?: unknown;
  remaining_fraction?: unknown;
  reset_time?: unknown;
}

interface RawUsageGroup {
  name?: unknown;
  buckets?: unknown;
}

interface RawUsagePayload {
  status?: unknown;
  command?: {
    name?: unknown;
    data?: {
      groups?: unknown;
    };
  };
}

function normalizeResetTime(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return undefined;
  const year = new Date(parsed).getUTCFullYear();
  // D5: 1970-01-01T00:00:00Z means bucket has never been used — omit reset time.
  if (year <= 1970) return undefined;
  return new Date(parsed).toISOString();
}

function isGeminiGroup(group: RawUsageGroup): boolean {
  if (typeof group.name === 'string' && /gemini/i.test(group.name)) return true;
  if (Array.isArray(group.buckets)) {
    return group.buckets.some(
      (b) => b && typeof b === 'object' && typeof (b as RawUsageBucket).id === 'string'
        && ((b as RawUsageBucket).id as string).toLowerCase().startsWith('gemini-'),
    );
  }
  return false;
}

/**
 * Pure parser for `agy -p "/usage" --output-format json`.
 * Returns `null` when output is malformed, `status !== 'SUCCESS'`, or no
 * valid Gemini buckets are present.
 */
export function parseAntigravityUsageOutput(
  stdout: string,
): AntigravityUsageSnapshot | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  let payload: RawUsagePayload;
  try {
    payload = JSON.parse(trimmed) as RawUsagePayload;
  } catch {
    return null;
  }

  if (payload.status !== 'SUCCESS') return null;
  const groups = payload.command?.data?.groups;
  if (!Array.isArray(groups)) return null;

  const geminiGroup = groups.find(
    (g): g is RawUsageGroup => !!g && typeof g === 'object' && isGeminiGroup(g as RawUsageGroup),
  );
  if (!geminiGroup || !Array.isArray(geminiGroup.buckets)) return null;

  const buckets: AntigravityUsageBucket[] = [];
  for (const raw of geminiGroup.buckets) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as RawUsageBucket;
    if (typeof item.id !== 'string' || !item.id.trim()) continue;
    if (!item.id.trim().toLowerCase().startsWith('gemini-')) continue;
    if (typeof item.remaining_fraction !== 'number' || !Number.isFinite(item.remaining_fraction)) {
      continue;
    }
    const clamped = Math.max(0, Math.min(1, item.remaining_fraction));
    const resetTime = normalizeResetTime(item.reset_time);
    buckets.push({
      id: item.id.trim(),
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.id.trim(),
      window: typeof item.window === 'string' && item.window.trim() ? item.window.trim() : '',
      remainingFraction: clamped,
      remainingPercent: Math.round(clamped * 100),
      ...(resetTime ? { resetTime } : {}),
    });
  }

  if (buckets.length === 0) return null;

  return {
    groupName:
      typeof geminiGroup.name === 'string' && geminiGroup.name.trim()
        ? geminiGroup.name.trim()
        : 'Gemini Models',
    buckets,
  };
}

// Note: Unauthenticated `/usage` output has not yet been captured on a real
// logged-out machine (see docs/exec-plans/active/antigravity-runtime.md).
// Until a real fixture exists, failed `/usage` invocations report `unavailable`
// (and UI displays `unknown` login status) rather than guessing via regexes.

// ---------------------------------------------------------------------------
// Observed session tier store (populated strictly by real ACP sessions)
// ---------------------------------------------------------------------------

const OBSERVED_TIER_KEY = Symbol.for('codepilot.antigravity.observed-tier.v1');

interface ObservedTierState {
  tier: AcpTierInfo | null;
  inFlightUsage: Promise<AntigravityUsageFetchResult> | null;
}

function getTierState(): ObservedTierState {
  const holder = globalThis as typeof globalThis & {
    [OBSERVED_TIER_KEY]?: ObservedTierState;
  };
  if (!holder[OBSERVED_TIER_KEY]) {
    holder[OBSERVED_TIER_KEY] = { tier: null, inFlightUsage: null };
  }
  return holder[OBSERVED_TIER_KEY]!;
}

export function recordObservedAntigravityTier(tier: AcpTierInfo | undefined | null): void {
  if (!tier || typeof tier.name !== 'string' || !tier.name.trim()) return;
  getTierState().tier = {
    name: tier.name.trim(),
    id: typeof tier.id === 'string' ? tier.id.trim() : '',
    ...(typeof tier.upgradeUri === 'string' && tier.upgradeUri.trim()
      ? { upgradeUri: tier.upgradeUri.trim() }
      : {}),
  };
}

export function getObservedAntigravityTier(): AcpTierInfo | null {
  return getTierState().tier;
}

export function __resetObservedAntigravityTierForTest(): void {
  getTierState().tier = null;
}

// ---------------------------------------------------------------------------
// On-demand `agy -p "/usage" --output-format json` execution
// ---------------------------------------------------------------------------

type UsageFetcherOverride = () => Promise<AntigravityUsageFetchResult>;
let usageFetcherOverride: UsageFetcherOverride | null = null;

export function __setAntigravityUsageFetcherForTest(
  fn: UsageFetcherOverride | null,
): void {
  usageFetcherOverride = fn;
  getTierState().inFlightUsage = null;
}

export async function fetchAntigravityUsage(opts?: {
  timeoutMs?: number;
}): Promise<AntigravityUsageFetchResult> {
  if (usageFetcherOverride) {
    return usageFetcherOverride();
  }
  const state = getTierState();
  if (state.inFlightUsage) {
    return state.inFlightUsage;
  }
  if (isServerRecoverySafeMode()) {
    return { ok: false, reason: 'unavailable', snapshot: null };
  }
  const binary = findAntigravityBinary();
  if (!binary) {
    return { ok: false, reason: 'not_installed', snapshot: null };
  }

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS;
  const launch = buildAntigravityLaunch(binary, ANTIGRAVITY_ALLOWED_ARGS.usage);

  const runPromise = new Promise<AntigravityUsageFetchResult>((resolve) => {
    let stdout = '';
    let settled = false;
    const finish = (result: AntigravityUsageFetchResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child;
    try {
      child = spawn(launch.command, [...launch.args], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: buildAntigravityAcpEnv(),
        windowsHide: true,
      });
    } catch {
      finish({ ok: false, reason: 'unavailable', snapshot: null });
      return;
    }

    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      finish({ ok: false, reason: 'unavailable', snapshot: null });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < 256 * 1024) stdout += chunk.toString();
    });
    child.on('error', () => {
      clearTimeout(timer);
      finish({ ok: false, reason: 'unavailable', snapshot: null });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        finish({ ok: false, reason: 'unavailable', snapshot: null });
        return;
      }
      const snapshot = parseAntigravityUsageOutput(stdout);
      if (!snapshot) {
        finish({ ok: false, reason: 'unavailable', snapshot: null });
        return;
      }
      finish({ ok: true, snapshot });
    });
  });

  state.inFlightUsage = runPromise;
  try {
    return await runPromise;
  } finally {
    if (state.inFlightUsage === runPromise) {
      state.inFlightUsage = null;
    }
  }
}
