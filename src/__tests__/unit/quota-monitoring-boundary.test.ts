import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { translate } from '@/i18n';
import { formatResetCountdown } from '@/components/chat/RateLimitBanner';

const SRC_ROOT = path.resolve(__dirname, '../..');

function read(rel: string): string {
  return fs.readFileSync(path.join(SRC_ROOT, rel), 'utf-8');
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

describe('Phase 2 — Quota & rate-limit monitoring boundary', () => {
  it('RateLimitBanner countdown uses i18n with zero hardcoded CJK in English locale', () => {
    const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    const enT = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
      translate('en', key, params);
    const zhT = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
      translate('zh', key, params);

    const in20Min = Math.floor((nowMs + 20 * 60_000) / 1000);
    const in3h15m = Math.floor((nowMs + (3 * 60 + 15) * 60_000) / 1000);
    const in2d5h = Math.floor((nowMs + (53 * 60) * 60_000) / 1000);

    for (const ts of [in20Min, in3h15m, in2d5h]) {
      const enText = formatResetCountdown(ts, enT, nowMs);
      assert.ok(enText.length > 0);
      assert.doesNotMatch(enText, /[\u4e00-\u9fff]/, `English countdown must contain no Chinese characters, got: ${enText}`);
    }

    assert.equal(formatResetCountdown(in20Min, enT, nowMs), '20m');
    assert.equal(formatResetCountdown(in3h15m, enT, nowMs), '3h 15m');
    assert.equal(formatResetCountdown(in2d5h, enT, nowMs), '2d 5h');

    assert.equal(formatResetCountdown(in20Min, zhT, nowMs), '20分钟');
    assert.equal(formatResetCountdown(in3h15m, zhT, nowMs), '3小时 15分钟');
    assert.equal(formatResetCountdown(in2d5h, zhT, nowMs), '2天 5小时');

    // Source contract: no hardcoded Chinese units left in RateLimitBanner.tsx
    const bannerSrc = stripComments(read('components/chat/RateLimitBanner.tsx'));
    assert.doesNotMatch(bannerSrc, /[天小时分钟]/);
  });

  it('Codex quota read has NO background polling timers (on-demand load + manual refresh only)', () => {
    const providerMgrSrc = stripComments(read('components/settings/ProviderManager.tsx'));
    const codexAccountSrc = stripComments(read('lib/codex/account.ts'));
    const rateLimitsRouteSrc = stripComments(read('app/api/codex/rate-limits/route.ts'));
    const widgetSrc = stripComments(read('components/settings/CodexQuotaWidget.tsx'));

    assert.doesNotMatch(codexAccountSrc, /\bsetInterval\b|\bsetTimeout\b.*rateLimits/i);
    assert.doesNotMatch(rateLimitsRouteSrc, /\bsetInterval\b/);
    assert.doesNotMatch(widgetSrc, /\bsetInterval\b/);

    // Verify ProviderManager does not schedule setInterval around fetchCodexAccount or /api/codex/rate-limits
    assert.doesNotMatch(providerMgrSrc, /setInterval\s*\([^)]*(?:fetchCodexAccount|rate-limits|handleRefreshCodexQuota)/);
    assert.match(providerMgrSrc, /handleRefreshCodexQuota/);
    assert.match(widgetSrc, /provider\.codexQuota\.sourceJustNow/);
    assert.match(widgetSrc, /provider\.codexQuota\.refresh/);
  });

  it('Antigravity quota read has NO background polling timers (on-demand load + manual refresh only)', () => {
    const providerMgrSrc = stripComments(read('components/settings/ProviderManager.tsx'));
    const usageSrc = stripComments(read('lib/antigravity/usage.ts'));
    const statusRouteSrc = stripComments(read('app/api/antigravity/status/route.ts'));
    const widgetSrc = stripComments(read('components/settings/AntigravityQuotaWidget.tsx'));

    assert.doesNotMatch(usageSrc, /\bsetInterval\b/);
    assert.doesNotMatch(statusRouteSrc, /\bsetInterval\b/);
    assert.doesNotMatch(widgetSrc, /\bsetInterval\b/);
    assert.doesNotMatch(
      providerMgrSrc,
      /setInterval\s*\([^)]*(?:antigravity|handleRefreshAntigravityQuota)/i,
    );
    assert.match(providerMgrSrc, /handleRefreshAntigravityQuota/);
    assert.match(providerMgrSrc, /isRuntimeRolloutEnabled\(['"]antigravity_runtime['"]\)/);
    assert.match(providerMgrSrc, /includeAntigravityUsage:\s*false/);
    assert.match(widgetSrc, /provider\.antigravityQuota\.sourceJustNow/);
    assert.match(widgetSrc, /provider\.codexQuota\.refresh/);
  });

  it('no quota or rate-limit module reads ~/.claude, ~/.codex, or ~/.gemini credential files', () => {
    const quotaFiles = [
      'lib/codex/account.ts',
      'app/api/codex/rate-limits/route.ts',
      'components/settings/CodexQuotaWidget.tsx',
      'components/chat/RateLimitBanner.tsx',
      'lib/antigravity/usage.ts',
      'app/api/antigravity/status/route.ts',
      'components/settings/AntigravityQuotaWidget.tsx',
    ];
    for (const rel of quotaFiles) {
      const code = stripComments(read(rel));
      assert.doesNotMatch(
        code,
        /~\/\.claude|~\/\.codex|~\/\.gemini|['"]\.claude['"]|['"]\.codex['"]|['"]\.gemini['"]|credentials\.json|auth\.json|fs\.readFile|readFileSync|keychain|safeStorage/,
        `${rel} must not read local CLI credential/state files for quota`,
      );
    }
  });
});
