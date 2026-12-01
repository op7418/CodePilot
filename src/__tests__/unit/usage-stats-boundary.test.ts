import '../db-isolation.setup';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  addMessage,
  createSession,
  deleteSession,
  getDb,
  getTokenUsageStats,
} from '@/lib/db';
import { attachNormalizedTurnUsage } from '@/lib/runtime/turn-usage';

describe('Phase 3 — Usage stats runtime filter, model grouping & token-only UI', () => {
  const sessionIds: string[] = [];

  afterEach(() => {
    for (const id of sessionIds.splice(0)) {
      deleteSession(id);
    }
  });

  it('filters tokens, cache metrics, and sessions accurately by runtime and groups legacy rows as unknown', () => {
    const db = getDb();

    const sClaude = createSession('claude-session', 'claude-sonnet-4-6', undefined, '/tmp/u1', 'code');
    const sNative = createSession('native-session', 'deepseek-v4-flash', undefined, '/tmp/u2', 'code');
    const sCodex = createSession('codex-session', 'gpt-5.4', undefined, '/tmp/u3', 'code');
    const sLegacy = createSession('legacy-session', 'legacy-model', undefined, '/tmp/u4', 'code');
    db.prepare('UPDATE chat_sessions SET provider_name = ?, runtime_pin = ? WHERE id = ?').run('Anthropic Official', 'claude_code', sClaude.id);
    db.prepare('UPDATE chat_sessions SET provider_name = ?, runtime_pin = ? WHERE id = ?').run('DeepSeek', 'codepilot_runtime', sNative.id);
    db.prepare('UPDATE chat_sessions SET provider_name = ?, runtime_pin = ? WHERE id = ?').run('Codex Account', 'codex_runtime', sCodex.id);
    db.prepare("UPDATE chat_sessions SET provider_name = 'Old Relay', runtime_pin = '' WHERE id = ?").run(sLegacy.id);
    sessionIds.push(sClaude.id, sNative.id, sCodex.id, sLegacy.id);

    addMessage(
      sClaude.id,
      'assistant',
      'claude reply',
      JSON.stringify(attachNormalizedTurnUsage({
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 400,
        cache_creation_input_tokens: 80,
        cost_usd: 1.23,
      }, { runtimeId: 'claude_code', modelId: 'claude-sonnet-4-6' })),
    );

    addMessage(
      sNative.id,
      'assistant',
      'native reply',
      JSON.stringify(attachNormalizedTurnUsage({
        input_tokens: 500,
        output_tokens: 120,
        cache_read_input_tokens: 300,
        cache_creation_input_tokens: 50,
      }, { runtimeId: 'codepilot_runtime', modelId: 'deepseek-v4-flash' })),
    );

    addMessage(
      sCodex.id,
      'assistant',
      'codex reply',
      JSON.stringify(attachNormalizedTurnUsage({
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_input_tokens: 700,
      }, { runtimeId: 'codex_runtime', modelId: 'gpt-5.4' })),
    );

    addMessage(
      sLegacy.id,
      'assistant',
      'legacy reply',
      JSON.stringify({ input_tokens: 40, output_tokens: 10 }),
    );

    const all = getTokenUsageStats(7);
    assert.equal(all.summary.total_sessions, 4);
    assert.equal(all.summary.usage_turns, 4);
    assert.equal(all.summary.total_input_tokens, 1640);
    assert.equal(all.summary.total_output_tokens, 380);
    assert.ok(all.available_runtimes.includes('claude_code'));
    assert.ok(all.available_runtimes.includes('codepilot_runtime'));
    assert.ok(all.available_runtimes.includes('codex_runtime'));
    assert.ok(all.available_runtimes.includes('unknown'));

    const claude = getTokenUsageStats(7, undefined, { runtime: 'claude_code' });
    assert.equal(claude.summary.total_sessions, 1);
    assert.equal(claude.summary.total_input_tokens, 100);
    assert.equal(claude.summary.total_output_tokens, 50);
    assert.equal(claude.summary.cache_read_tokens, 400);
    assert.equal(claude.summary.cache_creation_tokens, 80);
    assert.equal(claude.summary.uncached_input_tokens, 100);
    assert.equal(claude.summary.total_all_tokens, 630);
    assert.ok(claude.summary.total_all_tokens >= (claude.summary.cache_read_tokens ?? 0) + (claude.summary.cache_creation_tokens ?? 0));
    assert.equal(claude.summary.cache_rate_complete, true);

    const native = getTokenUsageStats(7, undefined, { runtime: 'codepilot_runtime' });
    assert.equal(native.summary.total_sessions, 1);
    assert.equal(native.summary.total_input_tokens, 500);
    assert.equal(native.summary.total_output_tokens, 120);
    assert.equal(native.summary.cache_read_tokens, 300);
    assert.equal(native.summary.cache_creation_tokens, 50);
    assert.equal(native.summary.uncached_input_tokens, 150);
    assert.equal(native.daily[0]?.uncached_input_tokens, 150);
    assert.equal(native.daily[0]?.cache_read_tokens, 300);
    assert.equal(native.daily[0]?.cache_creation_tokens, 50);

    const codex = getTokenUsageStats(7, undefined, { runtime: 'codex_runtime' });
    assert.equal(codex.summary.total_sessions, 1);
    assert.equal(codex.summary.total_input_tokens, 1000);
    assert.equal(codex.summary.total_non_cached_input_tokens, 300);
    assert.equal(codex.summary.cache_read_tokens, 700);
    assert.equal(codex.summary.cache_creation_tokens, null);
    assert.equal(codex.summary.uncached_input_tokens, 300);
    assert.equal(
      codex.summary.total_non_cached_input_tokens + codex.summary.total_output_tokens + (codex.summary.cache_read_tokens ?? 0),
      codex.summary.total_all_tokens,
    );
    assert.equal(codex.daily[0]?.uncached_input_tokens, 300);

    const unknown = getTokenUsageStats(7, undefined, { runtime: 'unknown' });
    assert.equal(unknown.summary.total_sessions, 1);
    assert.equal(unknown.summary.total_input_tokens, 40);
    assert.equal(unknown.summary.total_output_tokens, 10);
    assert.equal(unknown.summary.cache_eligible_turns, 0);
  });

  it('groups daily rows by actual model ID rather than session provider_name', () => {
    const db = getDb();
    const s = createSession('model-grouping', 'kimi-k2.5', undefined, '/tmp/u5', 'code');
    db.prepare('UPDATE chat_sessions SET provider_name = ?, runtime_pin = ? WHERE id = ?').run('Kimi Coding Plan', 'codepilot_runtime', s.id);
    sessionIds.push(s.id);

    addMessage(
      s.id,
      'assistant',
      'kimi reply',
      JSON.stringify(attachNormalizedTurnUsage({
        input_tokens: 300,
        output_tokens: 80,
      }, { runtimeId: 'codepilot_runtime', modelId: 'kimi-k2.5' })),
    );

    const stats = getTokenUsageStats(7, undefined, { runtime: 'codepilot_runtime' });
    assert.equal(stats.daily.length, 1);
    assert.equal(stats.daily[0].model, 'kimi-k2.5');
    assert.notEqual(stats.daily[0].model, 'Kimi Coding Plan');
  });

  it('removes monetary cost cards and cost charts from UsageStatsSection UI', () => {
    const uiSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/settings/UsageStatsSection.tsx'),
      'utf8',
    );
    assert.doesNotMatch(uiSrc, /usage\.totalCost/);
    assert.doesNotMatch(uiSrc, /usage\.costChart/);
    assert.doesNotMatch(uiSrc, /\bformatCost\b|\bderiveCostData\b/);
    assert.match(uiSrc, /usage\.cacheTokens/);
    assert.match(uiSrc, /usage\.cacheHitRate/);
    assert.match(uiSrc, /usage\.sessions/);
    assert.match(uiSrc, /usage\.totalTokens/);
    assert.match(uiSrc, /usage\.cacheLowCoverage/);
    assert.match(uiSrc, /usage\.otherModels/);
    assert.match(uiSrc, /usage-runtime-filter/);
  });
});
