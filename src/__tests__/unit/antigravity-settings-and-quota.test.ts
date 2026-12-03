import '../db-isolation.setup';

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import {
  parseAntigravityUsageOutput,
  recordObservedAntigravityTier,
  getObservedAntigravityTier,
  __resetObservedAntigravityTierForTest,
  __setAntigravityUsageFetcherForTest,
  fetchAntigravityUsage,
} from '@/lib/antigravity/usage';
import {
  __resetAntigravityManagerForTest,
} from '@/lib/antigravity/process-manager';
import { GET as getAntigravityStatus } from '@/app/api/antigravity/status/route';
import {
  BUILTIN_RUNTIME_REGISTRATIONS,
  __setRuntimeRolloutOverrideForTest,
  getRuntimeNoProjectionReason,
  requireRuntimeRegistration,
  runtimeProjectsCodePilotCapabilities,
} from '@/lib/runtime/runtime-catalog';
import { isAntigravityBetaPlatform } from '@/lib/antigravity/platform-support';

const SRC_ROOT = path.resolve(__dirname, '../..');
const FIXTURE_PATH = path.resolve(
  __dirname,
  '../fixtures/antigravity-acp/headless-usage.json',
);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(SRC_ROOT, rel), 'utf-8');
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('Phase 5 — Antigravity /usage quota parser (D5 + U2)', () => {
  it('parses real headless-usage.json fixture and keeps Gemini buckets only (drops Claude/GPT 3p buckets)', () => {
    const raw = fs.readFileSync(FIXTURE_PATH, 'utf-8');
    const snapshot = parseAntigravityUsageOutput(raw);
    assert.ok(snapshot, 'expected valid Gemini usage snapshot');
    assert.equal(snapshot.groupName, 'Gemini Models');
    assert.equal(snapshot.buckets.length, 2);

    const weekly = snapshot.buckets.find((b) => b.id === 'gemini-weekly');
    const fiveHour = snapshot.buckets.find((b) => b.id === 'gemini-5h');
    assert.ok(weekly);
    assert.ok(fiveHour);
    assert.equal(weekly.remainingPercent, 93);
    assert.equal(weekly.resetTime, '2026-12-08T06:03:50.000Z');
    assert.equal(fiveHour.remainingPercent, 99);
    assert.equal(fiveHour.resetTime, '2026-12-02T07:40:41.000Z');

    // U2: No 3P (Claude/GPT) buckets leak into the snapshot.
    assert.equal(
      snapshot.buckets.some((b) => b.id.startsWith('3p-')),
      false,
    );
  });

  it('omits resetTime when upstream reports 1970-01-01T00:00:00Z while keeping remaining percentage', () => {
    const raw = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z',
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.75,
                  reset_time: '2026-12-02T12:00:00Z',
                },
              ],
            },
          ],
        },
      },
    });
    const snapshot = parseAntigravityUsageOutput(raw);
    assert.ok(snapshot);
    const weekly = snapshot.buckets.find((b) => b.id === 'gemini-weekly');
    const fiveHour = snapshot.buckets.find((b) => b.id === 'gemini-5h');
    assert.ok(weekly);
    assert.equal(weekly.remainingPercent, 100);
    assert.equal(weekly.resetTime, undefined);
    assert.ok(fiveHour);
    assert.equal(fiveHour.remainingPercent, 75);
    assert.equal(fiveHour.resetTime, '2026-12-02T12:00:00.000Z');
  });

  it('returns null on error status, malformed JSON, empty output, or 3P-only payload (no fake zeros)', () => {
    assert.equal(parseAntigravityUsageOutput(''), null);
    assert.equal(parseAntigravityUsageOutput('not json'), null);
    assert.equal(parseAntigravityUsageOutput(JSON.stringify({ status: 'ERROR' })), null);
    assert.equal(
      parseAntigravityUsageOutput(
        JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Claude and GPT models',
                  buckets: [
                    {
                      id: '3p-weekly',
                      name: 'Weekly Limit Remaining',
                      window: 'weekly',
                      remaining_fraction: 1,
                      reset_time: '1970-01-01T00:00:00Z',
                    },
                  ],
                },
              ],
            },
          },
        }),
      ),
      null,
    );
  });
});

describe('Phase 5 — GET /api/antigravity/status & observed tier contract', () => {
  const savedDisabled = process.env.ANTIGRAVITY_DISABLED;
  const savedBin = process.env.ANTIGRAVITY_BIN;
  const savedRollout = process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED;
  const tempDirs: string[] = [];

  afterEach(async () => {
    __setRuntimeRolloutOverrideForTest('antigravity_runtime', null);
    __setAntigravityUsageFetcherForTest(null);
    __resetObservedAntigravityTierForTest();
    if (savedDisabled === undefined) delete process.env.ANTIGRAVITY_DISABLED;
    else process.env.ANTIGRAVITY_DISABLED = savedDisabled;
    if (savedBin === undefined) delete process.env.ANTIGRAVITY_BIN;
    else process.env.ANTIGRAVITY_BIN = savedBin;
    if (savedRollout === undefined) delete process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED;
    else process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED = savedRollout;
    await __resetAntigravityManagerForTest();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createFakeAgyBinary(versionOutput = '1.5.21'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-fake-agy-'));
    tempDirs.push(dir);
    const binPath = path.join(dir, 'agy');
    fs.writeFileSync(binPath, `#!/bin/sh\necho "${versionOutput}"\n`, { mode: 0o755 });
    return binPath;
  }

  it('rejects GET /api/antigravity/status with 404 when rollout is disabled and never runs agy or /usage', async () => {
    const fakeBin = createFakeAgyBinary('1.5.21');
    delete process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED;
    delete process.env.ANTIGRAVITY_DISABLED;
    process.env.ANTIGRAVITY_BIN = fakeBin;
    await __resetAntigravityManagerForTest();

    let usageCalls = 0;
    __setAntigravityUsageFetcherForTest(async () => {
      usageCalls += 1;
      return { ok: false, reason: 'unavailable', snapshot: null };
    });

    // Simulate rollout-disabled state via the test-only override hook.
    __setRuntimeRolloutOverrideForTest('antigravity_runtime', false);
    try {
      const res = await getAntigravityStatus(
        new NextRequest('http://localhost:3000/api/antigravity/status?includeUsage=1'),
      );
      assert.equal(res.status, 404);
      assert.equal(usageCalls, 0, 'rollout-disabled status endpoint must never invoke /usage or agy');
    } finally {
      __setRuntimeRolloutOverrideForTest('antigravity_runtime', null);
    }
  });

  it('never spawns real agy when ANTIGRAVITY_DISABLED=1 and returns not_installed + null tier/usage', async () => {
    process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED = '1';
    process.env.ANTIGRAVITY_DISABLED = '1';
    delete process.env.ANTIGRAVITY_BIN;
    await __resetAntigravityManagerForTest();

    const usageRes = await fetchAntigravityUsage();
    assert.equal(usageRes.ok, false);
    assert.equal(usageRes.reason, 'not_installed');

    const res = await getAntigravityStatus(
      new NextRequest('http://localhost:3000/api/antigravity/status?includeUsage=1'),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.installed, false);
    assert.equal(body.binaryPath, null);
    assert.equal(body.version, null);
    assert.equal(body.loginStatus, 'signed_out');
    assert.equal(body.tier, null);
    assert.equal(body.usage, null);
    assert.equal(body.platform, process.platform);
  });

  it('reports installed_idle path/version, null tier before any session, and tier only after ACP session reports one', async () => {
    const fakeBin = createFakeAgyBinary('1.5.21');
    process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED = '1';
    delete process.env.ANTIGRAVITY_DISABLED;
    process.env.ANTIGRAVITY_BIN = fakeBin;
    await __resetAntigravityManagerForTest();

    const parsedFixture = parseAntigravityUsageOutput(fs.readFileSync(FIXTURE_PATH, 'utf-8'))!;
    __setAntigravityUsageFetcherForTest(async () => ({
      ok: true,
      snapshot: parsedFixture,
    }));

    // Before any ACP session opens: tier MUST be null (never fabricated).
    assert.equal(getObservedAntigravityTier(), null);
    const resBefore = await getAntigravityStatus(
      new NextRequest('http://localhost:3000/api/antigravity/status?includeUsage=1'),
    );
    const beforeBody = await resBefore.json();
    assert.equal(beforeBody.installed, true);
    assert.equal(beforeBody.binaryPath, fakeBin);
    assert.equal(beforeBody.version, '1.5.21');
    assert.equal(beforeBody.loginStatus, 'signed_in');
    assert.equal(beforeBody.tier, null);
    assert.equal(beforeBody.usage?.buckets?.length, 2);

    // After a real ACP session/new or session/resume reports _meta.antigravity.tier:
    recordObservedAntigravityTier({ name: 'Google AI Pro', id: 'pro-tier' });
    const resAfter = await getAntigravityStatus(
      new NextRequest('http://localhost:3000/api/antigravity/status'),
    );
    const afterBody = await resAfter.json();
    assert.deepEqual(afterBody.tier, { name: 'Google AI Pro', id: 'pro-tier' });
    // Without includeUsage=1, usage stays null (never spawns /usage unnecessarily).
    assert.equal(afterBody.usage, null);
  });

  it('reports loginStatus unknown with null usage when /usage is unavailable (even if an earlier tier was observed)', async () => {
    const fakeBin = createFakeAgyBinary('1.5.21');
    process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED = '1';
    delete process.env.ANTIGRAVITY_DISABLED;
    process.env.ANTIGRAVITY_BIN = fakeBin;
    await __resetAntigravityManagerForTest();

    // Simulate a previously observed tier from an older session before the user logged out.
    recordObservedAntigravityTier({ name: 'Google AI Pro', id: 'pro-tier' });

    __setAntigravityUsageFetcherForTest(async () => ({
      ok: false,
      reason: 'unavailable',
      snapshot: null,
    }));

    const res = await getAntigravityStatus(
      new NextRequest('http://localhost:3000/api/antigravity/status?includeUsage=1'),
    );
    const body = await res.json();
    assert.equal(body.installed, true);
    assert.equal(body.loginStatus, 'unknown');
    assert.equal(body.usage, null);

    // Static guard: usage.ts must not keep speculative unauthenticated regexes.
    const usageSrc = stripComments(readSrc('lib/antigravity/usage.ts'));
    assert.doesNotMatch(usageSrc, /looksUnauthenticated/);
  });
});

describe('Phase 5 — Contract-driven UI capabilities & compliance checks', () => {
  it('ExtensionRuntimeRow derives displayed runtimes from BUILTIN_RUNTIME_REGISTRATIONS', () => {
    const src = stripComments(readSrc('components/plugins/ExtensionRuntimeRow.tsx'));
    assert.match(src, /BUILTIN_RUNTIME_REGISTRATIONS/);
    assert.ok(
      BUILTIN_RUNTIME_REGISTRATIONS.some((r) => r.id === 'antigravity_runtime'),
      'antigravity_runtime must be present in BUILTIN_RUNTIME_REGISTRATIONS',
    );
    assert.equal(runtimeProjectsCodePilotCapabilities('antigravity_runtime'), false);
    const reason = getRuntimeNoProjectionReason('antigravity_runtime');
    assert.ok(reason?.zh && reason?.en);
  });

  it('MessageInput and RunCockpit drive non-projection hints from shared runtime-catalog contract, not hardcoded runtime checks', () => {
    const messageInputSrc = stripComments(readSrc('components/chat/MessageInput.tsx'));
    const cockpitSrc = stripComments(readSrc('components/chat/RunCockpitPopoverContent.tsx'));

    assert.match(messageInputSrc, /runtimeProjectsCodePilotCapabilities/);
    assert.match(messageInputSrc, /getRuntimeNoProjectionReason/);
    assert.match(messageInputSrc, /disabled=\{!projectsCodePilotCapabilities\}/);
    assert.match(messageInputSrc, /data-testid="composer-no-projection-note"/);

    assert.match(cockpitSrc, /runtimeProjectsCodePilotCapabilities/);
    assert.match(cockpitSrc, /getRuntimeNoProjectionReason/);
    assert.match(cockpitSrc, /data-testid="turn-mounts-no-projection"/);
  });

  it('AntigravitySessionDivider uses i18n keys instead of hardcoded server Chinese strings', () => {
    const src = stripComments(readSrc('components/chat/AntigravitySessionDivider.tsx'));
    assert.match(src, /antigravitySession\.lostTitle/);
    assert.match(src, /antigravitySession\.lostDescription/);
    assert.doesNotMatch(src, /lostEvent\.message/);
  });

  it('ProviderManager gates Antigravity card & fetches on rollout, only requests /usage on mount or refresh, and has no in-app login button', () => {
    const src = stripComments(readSrc('components/settings/ProviderManager.tsx'));
    assert.match(src, /const antigravityRolloutEnabled = isRuntimeRolloutEnabled\(['"]antigravity_runtime['"]\)/);
    assert.match(src, /\{antigravityRolloutEnabled && \(\(\) => \{/);
    assert.match(src, /antigravityRolloutEnabled\s*\?\s*fetch\(/);
    assert.match(src, /if \(!antigravityRolloutEnabled\) return;/);
    // D5: initial load requests includeUsage=1; provider-changed refreshes status only (no /usage).
    assert.match(src, /void fetchHarnessStatus\(\{ includeAntigravityUsage: true \}\)/);
    assert.match(src, /const handler = \(\) => \{\s*void fetchHarnessStatus\(\{ includeAntigravityUsage: false \}\);\s*\};/);
    assert.match(src, /data-testid="antigravity-harness-card"/);
    assert.match(src, /https:\/\/antigravity\.google\/docs\//);
    assert.match(src, /AntigravityQuotaWidget/);
    assert.match(src, /provider\.harness\.antigravityLoginInTerminal/);
    assert.doesNotMatch(src, /handleAntigravityLogin|\/api\/antigravity\/login/);
  });

  it('MessageInput lets leading / commands pass verbatim on non-projecting runtimes (harness slash commands remain usable)', () => {
    const messageInputSrc = stripComments(readSrc('components/chat/MessageInput.tsx'));
    const slashHookSrc = stripComments(readSrc('hooks/useSlashCommands.ts'));
    assert.match(messageInputSrc, /disableSlashPopover:\s*!projectsCodePilotCapabilities/);
    assert.match(messageInputSrc, /if \(!hasFiles && projectsCodePilotCapabilities\)/);
    assert.match(slashHookSrc, /!\(disableSlashPopover && trigger\.mode !== ['"]file['"]\)/);
  });

  it('RuntimePanel gates Antigravity card & status fetch on rollout, and models discovery uses >=10s timeout', () => {
    const runtimePanelSrc = stripComments(readSrc('components/settings/RuntimePanel.tsx'));
    assert.match(runtimePanelSrc, /antigravityRolloutEnabled\s*\?\s*fetch\(["']\/api\/antigravity\/status["']/);
    assert.match(runtimePanelSrc, /\{antigravityRolloutEnabled && \(\s*<EnginePickerCard\s+engine="antigravity_runtime"/);

    const modelsRouteSrc = stripComments(readSrc('app/api/providers/models/route.ts'));
    const routeValSrc = stripComments(readSrc('lib/runtime/route-validation.ts'));
    assert.match(modelsRouteSrc, /DEFAULT_ANTIGRAVITY_MODELS_TIMEOUT_MS/);
    assert.match(routeValSrc, /DEFAULT_ANTIGRAVITY_MODELS_TIMEOUT_MS/);
  });

  it('RuntimePanel, RuntimeSelector, and ModelSelectorDropdown all wire AntigravityFirstUseDialog', () => {
    for (const rel of [
      'components/settings/RuntimePanel.tsx',
      'components/chat/RuntimeSelector.tsx',
      'components/chat/ModelSelectorDropdown.tsx',
    ]) {
      const src = stripComments(readSrc(rel));
      assert.match(src, /AntigravityFirstUseDialog/, `${rel} must wire AntigravityFirstUseDialog`);
      assert.match(src, /hasAcknowledgedAntigravityNotice/, `${rel} must check acknowledgment state`);
    }
  });

  it('useGlobalAgentRuntime preserves antigravity_runtime and chat/page allows virtual antigravity_account sends', () => {
    const hookSrc = stripComments(readSrc('hooks/useGlobalAgentRuntime.ts'));
    assert.match(hookSrc, /stored === ["']antigravity_runtime["']/);

    const chatPageSrc = stripComments(readSrc('app/chat/page.tsx'));
    assert.match(chatPageSrc, /currentProviderId === ['"]antigravity_account['"]/);
  });

  it('Phase 6b: classifies win32/linux as beta platforms (never macOS), reads platform from server only, and exposes antigravity_runtime in picker', () => {
    assert.equal(isAntigravityBetaPlatform('win32'), true);
    assert.equal(isAntigravityBetaPlatform('linux'), true);
    assert.equal(isAntigravityBetaPlatform('darwin'), false);
    assert.equal(isAntigravityBetaPlatform(null), false);
    assert.equal(isAntigravityBetaPlatform(undefined), false);

    // Phase 6b complete: exposed across all platforms after macOS UI walkthrough.
    assert.equal(requireRuntimeRegistration('antigravity_runtime').exposedInPicker, true);

    // Server supplies platform; Antigravity UI & hook must never sniff navigator.
    const platformHookSrc = stripComments(readSrc('hooks/useAntigravityPlatform.ts'));
    assert.match(platformHookSrc, /\/api\/antigravity\/status/);
    assert.doesNotMatch(platformHookSrc, /includeUsage|navigator\./);

    const runtimePanelSrc = stripComments(readSrc('components/settings/RuntimePanel.tsx'));
    assert.match(runtimePanelSrc, /isAntigravityBetaPlatform\(antigravityStatus\?\.platform \?\? serverPlatform\)/);
    assert.match(runtimePanelSrc, /antigravityPlatform\.betaNotice/);

    for (const rel of [
      'components/chat/RuntimeSelector.tsx',
      'components/chat/ModelSelectorDropdown.tsx',
    ]) {
      const src = stripComments(readSrc(rel));
      assert.match(src, /useAntigravityPlatform/);
      assert.match(src, /antigravityPlatform\.betaShort/, `${rel} must render short beta pill`);
      assert.match(src, /antigravityPlatform\.betaNotice/, `${rel} must surface antigravityPlatform.betaNotice`);
      assert.doesNotMatch(src, /py-0\.2/, `${rel} must use standard Tailwind spacing instead of py-0.2`);
      assert.doesNotMatch(src, /navigator\.(?:platform|userAgent)/, `${rel} must not guess platform on client`);
    }
  });
});
