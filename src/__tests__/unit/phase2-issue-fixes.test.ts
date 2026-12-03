import '../db-isolation.setup';

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractClaudeInstallIdentityKeys,
  findExecutablesInPathWindows,
} from '@/lib/platform';
import { validateRuntimeRoute } from '@/lib/runtime/route-validation';
import {
  DEFAULT_CONVERSATION_ERROR_MESSAGE,
  extractSdkResultErrors,
  formatSdkResultErrorMessage,
} from '@/lib/stream-turn-outcome';
import { buildRestoredQueueDraft, DIRECTORY_ATTACHMENT_MIME } from '@/lib/message-input-logic';
import {
  applyVerifiedEnvSdkModelEffort,
  buildComposerModelCapabilityDescriptor,
  isZhipuGlmEndpoint,
  resolveVerifiedGlm5AnthropicEffort,
} from '@/lib/model-option-support';
import { normalizeModelCapabilitySurface } from '@/app/api/providers/models/route';
import {
  enqueueMessage,
  stopStream,
  updateMessageQueue,
} from '@/lib/stream-session-manager';

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('#691 — Windows native UTF-16 PATH scan without GBK where.exe', () => {
  it('finds executables inside non-ASCII (Chinese) directories and skips empty/relative PATH entries', () => {
    const cnNpmDir = 'C:\\Users\\张三\\AppData\\Roaming\\npm';
    const cnVoltaDir = 'C:\\Users\\张三\\AppData\\Local\\Volta\\bin';
    const claudeCmd = `${cnNpmDir}\\claude.cmd`;
    const claudeExe = `${cnVoltaDir}\\claude.exe`;
    const virtualFiles = new Set([claudeCmd, claudeExe, 'relative-bin\\claude.exe', 'claude.exe']);

    // Include empty items, dot/relative items (must be skipped for CWD hijack safety),
    // quoted non-ASCII path, and duplicate entries.
    const fakePathEnv = [
      '',
      '.',
      './relative-bin',
      'relative-bin',
      `"${cnNpmDir}"`,
      cnVoltaDir,
      cnNpmDir,
    ].join(';');

    const matches = findExecutablesInPathWindows('claude', fakePathEnv, {
      extensions: ['.exe', '.cmd', '.bat'],
      existsSync: (p) => virtualFiles.has(p),
      statSync: () => ({ isFile: () => true }),
    });
    assert.deepEqual(matches, [claudeCmd, claudeExe]);
  });

  it('rejects relative PATH entries even when a matching file exists in cwd, and resolves dotted command names on Windows', () => {
    const matches = findExecutablesInPathWindows('claude', '.;./node_modules/.bin;relative\\dir', {
      extensions: ['.exe', '.cmd'],
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
    });
    assert.deepEqual(matches, []);

    const pyExe = 'C:\\Python312\\python3.12.exe';
    const dotted = findExecutablesInPathWindows('python3.12', 'C:\\Python312', {
      extensions: ['.exe', '.cmd', '.bat'],
      existsSync: (p) => p === pyExe,
      statSync: () => ({ isFile: () => true }),
    });
    assert.deepEqual(dotted, [pyExe]);
  });
});

describe('#623 — Claude CLI duplicate installation identity keys', () => {
  it('deduplicates wrappers pointing to the same npm @anthropic-ai/claude-code package root', () => {
    const pkgRoot = '/opt/nvm/versions/node/v22.0.0/lib/node_modules/@anthropic-ai/claude-code';
    const keysA = extractClaudeInstallIdentityKeys(
      '/opt/nvm/versions/node/v22.0.0/bin/claude',
      `${pkgRoot}/cli.js`,
    );
    const keysB = extractClaudeInstallIdentityKeys(
      '/usr/local/bin/claude',
      `${pkgRoot}/bin/claude.js`,
    );
    const overlap = keysA.some((k) => keysB.includes(k));
    assert.equal(overlap, true, 'both paths share the same npm package root identity');
  });

  it('deduplicates hardlinks via POSIX dev:ino while keeping distinct installs separate', () => {
    const root = makeTmpDir('cp-dedup-');
    const binA = path.join(root, 'claude-a');
    const binB = path.join(root, 'claude-hardlink');
    const binC = path.join(root, 'claude-distinct');
    fs.writeFileSync(binA, '#!/bin/sh\n');
    fs.linkSync(binA, binB);
    fs.writeFileSync(binC, '#!/bin/sh\necho distinct\n');

    const keysA = extractClaudeInstallIdentityKeys(binA, binA);
    const keysB = extractClaudeInstallIdentityKeys(binB, binB);
    const keysC = extractClaudeInstallIdentityKeys(binC, binC);

    assert.equal(keysA.some((k) => keysB.includes(k)), true, 'hardlinks must share inode key');
    assert.equal(keysA.some((k) => keysC.includes(k)), false, 'distinct binaries must not collide');
  });
});

describe('#689 — env + claude_code subscription route validation', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'HOME', 'USERPROFILE'] as const;

  afterEach(() => {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it('allows env + claude_code when Claude CLI is installed even without ANTHROPIC_API_KEY, and fails closed without CLI or on native runtime', async () => {
    const emptyHome = makeTmpDir('cp-empty-home-');
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
    }
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    // Isolate HOME/USERPROFILE so host ~/.claude/settings.json never masks the negative assertions
    process.env.HOME = emptyHome;
    process.env.USERPROFILE = emptyHome;

    const route = { runtimeId: 'claude_code' as const, providerId: 'env', modelId: 'sonnet' };
    const allowed = await validateRuntimeRoute(route, undefined, undefined, () => true);
    assert.deepEqual(allowed, { ok: true, route });

    // Negative case 1 (unconditional): env + claude_code WITHOUT Claude CLI must reject
    const noCli = await validateRuntimeRoute(route, undefined, undefined, () => false);
    assert.deepEqual(noCli, { ok: false, code: 'ROUTE_CREDENTIALS_UNAVAILABLE' });

    // Negative case 2 (unconditional): env + codepilot_runtime never bypasses credential check via CLI binary
    const nativeRoute = { runtimeId: 'codepilot_runtime' as const, providerId: 'env', modelId: 'sonnet' };
    const nativeWithCli = await validateRuntimeRoute(nativeRoute, undefined, undefined, () => true);
    assert.deepEqual(nativeWithCli, { ok: false, code: 'ROUTE_CREDENTIALS_UNAVAILABLE' });
  });
});

describe('#648 — bridge conversation-engine protocol allowlist', () => {
  it('allows bedrock and vertex protocols for Anthropic models while keeping non-Anthropic protocols guarded', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../lib/bridge/conversation-engine.ts'),
      'utf8',
    );
    const match = src.match(/const isNonAnthropicProtocol = !(\[[^\]]+\])\.includes\(resolved\.protocol\)/);
    assert.ok(match, 'expected protocol allowlist guard in conversation-engine.ts');
    const allowlist = match[1];
    assert.match(allowlist, /'anthropic'/);
    assert.match(allowlist, /'openai-compatible'/);
    assert.match(allowlist, /'openrouter'/);
    assert.match(allowlist, /'bedrock'/);
    assert.match(allowlist, /'vertex'/);
    assert.doesNotMatch(allowlist, /'google'/);
  });
});

describe('#670 — SDK is_error result extraction never displays "Error: success"', () => {
  it('extracts result text when subtype="success", is_error=true, and errors[] is empty', () => {
    const errors = extractSdkResultErrors({
      is_error: true,
      errors: [],
      result: 'API rate limit exceeded (429)',
    });
    assert.deepEqual(errors, ['API rate limit exceeded (429)']);
    assert.equal(
      formatSdkResultErrorMessage(errors, 'success'),
      'API rate limit exceeded (429)',
    );
  });

  it('never falls back to literal "success" when both errors[] and result are empty', () => {
    const errors = extractSdkResultErrors({
      is_error: true,
      errors: [],
      result: 'success',
    });
    assert.deepEqual(errors, []);
    assert.equal(
      formatSdkResultErrorMessage(errors, 'success'),
      DEFAULT_CONVERSATION_ERROR_MESSAGE,
    );
    assert.equal(
      formatSdkResultErrorMessage([], 'error_during_execution'),
      'error_during_execution',
    );
  });
});

describe('#665 — Stop restores queued messages into composer draft', () => {
  it('restores queued messages ahead of existing draft and separates directory refs from files', () => {
    const restored = buildRestoredQueueDraft('current typing', [
      {
        content: 'raw prompt with appended context',
        displayOverride: 'first queued question',
        files: [
          {
            id: 'dir-1',
            name: 'src',
            type: DIRECTORY_ATTACHMENT_MIME,
            size: 0,
            data: '',
            filePath: '/repo/src',
          },
          {
            id: 'file-1',
            name: 'shot.png',
            type: 'image/png',
            size: 4,
            data: 'AAAA',
          },
        ],
      },
      {
        content: 'second queued follow-up',
      },
    ]);

    assert.equal(
      restored.text,
      'first queued question\n\nsecond queued follow-up\n\ncurrent typing',
    );
    assert.deepEqual(restored.directoryRefs, ['/repo/src']);
    assert.equal(restored.files.length, 1);
    assert.equal(restored.files[0].name, 'shot.png');
  });

  it('returns existing draft untouched when queue is empty and drops synthetic file-only placeholder', () => {
    const restored = buildRestoredQueueDraft('still typing', []);
    assert.equal(restored.text, 'still typing');
    assert.deepEqual(restored.files, []);
    assert.deepEqual(restored.directoryRefs, []);

    const fileOnlyRestored = buildRestoredQueueDraft('', [
      {
        content: 'Please review the attached file(s).',
        files: [
          { id: 'img-1', name: 'a.png', type: 'image/png', size: 10, data: 'AAAA' },
        ],
      },
    ]);
    assert.equal(fileOnlyRestored.text, '', 'synthetic placeholder must not be inserted into textarea');
    assert.equal(fileOnlyRestored.files.length, 1);
  });
});

describe('#640 — Verified GLM-5.x effort capability scoped strictly to Zhipu endpoints', () => {
  it('derives verified effort levels for GLM-5.3 and GLM-5.2 ONLY on Zhipu presets or Zhipu base URLs', () => {
    assert.equal(isZhipuGlmEndpoint({ presetKey: 'glm-cn' }), true);
    assert.equal(isZhipuGlmEndpoint({ presetKey: 'glm-global' }), true);
    assert.equal(isZhipuGlmEndpoint({ baseUrl: 'https://open.bigmodel.cn/api/anthropic' }), true);
    assert.equal(isZhipuGlmEndpoint({ baseUrl: 'https://api.z.ai/api/anthropic' }), true);
    assert.equal(isZhipuGlmEndpoint({ baseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic' }), false);
    assert.equal(isZhipuGlmEndpoint({ baseUrl: 'https://proxy.example.com/anthropic' }), false);
    assert.equal(isZhipuGlmEndpoint({}), false);

    assert.deepEqual(
      resolveVerifiedGlm5AnthropicEffort(['glm-5.3[1m]'], { baseUrl: 'https://open.bigmodel.cn/api/anthropic' }),
      {
        supportsEffort: true,
        supportedEffortLevels: ['low', 'high', 'max'],
        effortNoteKey: 'messageInput.effort.note.glmCodePlan',
      },
    );
    assert.deepEqual(
      resolveVerifiedGlm5AnthropicEffort(['glm-5.3-flash[1m]'], { presetKey: 'glm-global' }),
      {
        supportsEffort: true,
        supportedEffortLevels: ['low', 'high', 'max'],
        effortNoteKey: 'messageInput.effort.note.glmCodePlan',
      },
    );
    assert.deepEqual(
      resolveVerifiedGlm5AnthropicEffort(['glm-5.2[1m]'], { baseUrl: 'https://api.z.ai/api/anthropic' }),
      {
        supportsEffort: true,
        supportedEffortLevels: ['high', 'max'],
        effortNoteKey: 'messageInput.effort.note.glmTwoTier',
      },
    );

    const normalizedZhipu = normalizeModelCapabilitySurface(
      { value: 'glm-5.3[1m]', label: 'GLM-5.3' },
      { protocol: 'anthropic', baseUrl: 'https://open.bigmodel.cn/api/anthropic' },
    );
    const descriptor = buildComposerModelCapabilityDescriptor({
      runtime: 'claude_code',
      protocol: 'anthropic',
      modelIds: [normalizedZhipu.value],
      supportsEffort: normalizedZhipu.supportsEffort,
      supportedEffortLevels: normalizedZhipu.supportedEffortLevels,
      effortNoteKey: normalizedZhipu.effortNoteKey,
    });
    assert.equal(descriptor.effort.state, 'selectable');
    assert.deepEqual(descriptor.effort.values, ['low', 'high', 'max']);
  });

  it('refuses to fabricate GLM effort on non-Zhipu Anthropic gateways (DashScope/TokenDance/custom) and unknown models', () => {
    for (const nonZhipu of [
      { baseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic' },
      { presetKey: 'tokendance', baseUrl: 'https://api.tokendance.ai/anthropic' },
      { baseUrl: 'https://my-custom-gateway.example/anthropic' },
      { baseUrl: 'https://api.anthropic.com' },
      {},
    ]) {
      assert.equal(resolveVerifiedGlm5AnthropicEffort(['glm-5.3[1m]'], nonZhipu), null);
      const norm = normalizeModelCapabilitySurface(
        { value: 'glm-5.3[1m]', label: 'GLM-5.3' },
        { protocol: 'anthropic', ...nonZhipu },
      );
      const desc = buildComposerModelCapabilityDescriptor({
        runtime: 'claude_code',
        protocol: 'anthropic',
        modelIds: [norm.value],
        supportsEffort: norm.supportsEffort,
        supportedEffortLevels: norm.supportedEffortLevels,
      });
      assert.equal(desc.effort.state, 'unknown', `non-Zhipu endpoint ${JSON.stringify(nonZhipu)} must not claim effort`);
    }

    assert.equal(
      resolveVerifiedGlm5AnthropicEffort(['my-random-model'], { baseUrl: 'https://open.bigmodel.cn/api/anthropic' }),
      null,
    );
    assert.equal(
      resolveVerifiedGlm5AnthropicEffort(['glm-5.99'], { baseUrl: 'https://open.bigmodel.cn/api/anthropic' }),
      null,
    );
  });

  it('env SDK branch fills Zhipu GLM effort only when supportsEffort is absent and never overrides explicit false', () => {
    const zhipuAbsent = applyVerifiedEnvSdkModelEffort(
      { value: 'glm-5.3[1m]' },
      { envBaseUrl: 'https://open.bigmodel.cn/api/anthropic' },
    );
    assert.equal(zhipuAbsent.supportsEffort, true);
    assert.deepEqual(zhipuAbsent.supportedEffortLevels, ['low', 'high', 'max']);
    assert.equal(zhipuAbsent.effortNoteKey, 'messageInput.effort.note.glmCodePlan');

    // Explicit supportsEffort: false from SDK must NEVER be overridden to true
    const zhipuExplicitFalse = applyVerifiedEnvSdkModelEffort(
      { value: 'glm-5.3[1m]', supportsEffort: false },
      { envBaseUrl: 'https://open.bigmodel.cn/api/anthropic' },
    );
    assert.equal(zhipuExplicitFalse.supportsEffort, false);
    assert.equal(zhipuExplicitFalse.supportedEffortLevels, undefined);

    // Non-Zhipu env base URL must NEVER receive Zhipu effort
    const nonZhipuEnv = applyVerifiedEnvSdkModelEffort(
      { value: 'glm-5.3[1m]' },
      { envBaseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic' },
    );
    assert.equal(nonZhipuEnv.supportsEffort, undefined);
    assert.equal(nonZhipuEnv.supportedEffortLevels, undefined);
  });

  it('#665 stopStream dispatches restore-queued-draft for synchronously cleared queue, not stale dequeued items', async () => {
    const dispatched: Array<{ sessionId: string; queued: Array<{ content: string }> }> = [];
    const origWindow = (globalThis as Record<string, unknown>).window;
    const origCustomEvent = (globalThis as Record<string, unknown>).CustomEvent;
    try {
      class MockCustomEvent {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      }
      (globalThis as Record<string, unknown>).CustomEvent = MockCustomEvent;
      (globalThis as Record<string, unknown>).window = {
        dispatchEvent(ev: { type: string; detail: { sessionId: string; queued: Array<{ content: string }> } }) {
          if (ev.type === 'codepilot:restore-queued-draft') {
            dispatched.push(ev.detail);
          }
          return true;
        },
      };

      // Case 1: ChatView.stopStreaming pattern (setMessageQueue([]) immediately followed by stopStream)
      enqueueMessage('sess-stop-sync', { content: 'queued before stop' });
      updateMessageQueue('sess-stop-sync', []);
      stopStream('sess-stop-sync');
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0].sessionId, 'sess-stop-sync');
      assert.equal(dispatched[0].queued[0].content, 'queued before stop');

      // Case 2: Normal dequeue empties queue, then stopStream runs on a later tick -> MUST NOT restore
      enqueueMessage('sess-dequeue-later', { content: 'already dequeued' });
      updateMessageQueue('sess-dequeue-later', []);
      await Promise.resolve();
      stopStream('sess-dequeue-later');
      assert.equal(dispatched.length, 1);
    } finally {
      if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = origWindow;
      if (origCustomEvent === undefined) delete (globalThis as Record<string, unknown>).CustomEvent;
      else (globalThis as Record<string, unknown>).CustomEvent = origCustomEvent;
    }
  });
});
