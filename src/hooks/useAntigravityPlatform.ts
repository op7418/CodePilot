'use client';

import { useEffect, useState } from 'react';
import { isAntigravityBetaPlatform } from '@/lib/antigravity/platform-support';

let cachedServerPlatform: string | null = null;
let inFlightPlatformPromise: Promise<string | null> | null = null;

function fetchServerPlatformOnce(): Promise<string | null> {
  if (cachedServerPlatform !== null) {
    return Promise.resolve(cachedServerPlatform);
  }
  if (inFlightPlatformPromise) {
    return inFlightPlatformPromise;
  }
  inFlightPlatformPromise = fetch('/api/antigravity/status', { cache: 'no-store' })
    .then(async (res) => {
      if (!res.ok) return null;
      const data = (await res.json()) as { platform?: unknown };
      if (typeof data.platform === 'string' && data.platform.trim()) {
        cachedServerPlatform = data.platform;
        return cachedServerPlatform;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      inFlightPlatformPromise = null;
    });
  return inFlightPlatformPromise;
}

/**
 * Read the server's `process.platform` from `/api/antigravity/status` (never
 * `includeUsage=1`, never browser user-agent sniffing). Only fetches when
 * `enabled` is true (i.e. Antigravity is visible in the picker).
 */
export function useAntigravityPlatform(enabled: boolean): {
  platform: string | null;
  isBetaPlatform: boolean;
} {
  const [platform, setPlatform] = useState<string | null>(() =>
    enabled ? cachedServerPlatform : null,
  );

  useEffect(() => {
    if (!enabled) return;
    if (cachedServerPlatform !== null) return;
    let active = true;
    void fetchServerPlatformOnce().then((resolved) => {
      if (active && resolved !== null) {
        setPlatform(resolved);
      }
    });
    return () => {
      active = false;
    };
  }, [enabled]);

  const effectivePlatform = enabled ? (platform ?? cachedServerPlatform) : null;
  return {
    platform: effectivePlatform,
    isBetaPlatform: isAntigravityBetaPlatform(effectivePlatform),
  };
}
