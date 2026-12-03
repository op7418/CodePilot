import '../db-isolation.setup';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getBuiltinTools } from '@/lib/builtin-tools';
import { AntigravityAcpClient, type AntigravityAcpTransport } from '@/lib/antigravity/acp-client';
import { ANTIGRAVITY_ALLOWED_ARGS } from '@/lib/antigravity/args';
import { createAntigravityRuntime } from '@/lib/antigravity/runtime';
import { ANTIGRAVITY_ACCOUNT_PROVIDER_ID } from '@/lib/antigravity/models';
import {
  ANTIGRAVITY_CLIENT_INFO_NAME,
  ANTIGRAVITY_CLIENT_INFO_TITLE,
  type AcpJsonRpcRequest,
} from '@/lib/antigravity/types';

const SRC_ROOT = path.resolve(__dirname, '../..');
const ANTIGRAVITY_DIR = path.join(SRC_ROOT, 'lib/antigravity');

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function extractImportSpecifiers(source: string): string[] {
  const stripped = stripComments(source);
  const specs: string[] = [];
  const re = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    specs.push(m[1]);
  }
  return specs;
}

describe('Phase 6 — Antigravity static compliance boundary (src/lib/antigravity/)', () => {
  const files = listFilesRecursive(ANTIGRAVITY_DIR);

  it('has no proxy directory or proxy files and never imports proxy, resolver, prompt compiler, CodePilot MCP, or history replay modules', () => {
    assert.ok(files.length > 0, 'expected files under src/lib/antigravity/');

    for (const file of files) {
      const rel = path.relative(ANTIGRAVITY_DIR, file);
      assert.doesNotMatch(
        rel,
        /(^|\/)proxy(\/|\.)/i,
        `src/lib/antigravity/${rel} must not exist (Compliance #6: no provider proxy)`,
      );

      const raw = fs.readFileSync(file, 'utf-8');
      const imports = extractImportSpecifiers(raw);
      for (const spec of imports) {
        assert.doesNotMatch(
          spec,
          /(?:^|\/)(?:proxy|provider-proxy|codex\/proxy|provider-resolver|context-assembler|builtin-tools|builtin-mcp|mcp-loader|capability-compiler|capability-adapter|continuation-context)(?:$|[/.])/i,
          `src/lib/antigravity/${rel} must not import forbidden module "${spec}"`,
        );
      }

      const stripped = stripComments(raw);
      assert.doesNotMatch(
        stripped,
        /\b(?:getMessages|assembleContext|createCodePilotBuiltinTools|getBuiltinTools|compileCapability|replayHistory)\b/,
        `src/lib/antigravity/${rel} must not reference prompt/MCP/history replay helpers`,
      );
    }
  });

  it('contains zero forbidden literals (.gemini, keychain, safeStorage, systemPrompt, session/list, disallowed agy flags)', () => {
    const disallowedAgyFlags = [
      '--model',
      '--yolo',
      '--approval-mode',
      '--sandbox',
      '--allowed-mcp-server-names',
      '--extensions',
      '--include-directories',
      '--resume',
      '--list-sessions',
      '--delete-session',
      '--settings',
      '--system-prompt',
      '--append-system-prompt',
      '--mcp-config',
    ];

    const filesWithSkipPermFlag: string[] = [];

    for (const file of files) {
      const rel = path.relative(ANTIGRAVITY_DIR, file);
      const raw = fs.readFileSync(file, 'utf-8');
      const stripped = stripComments(raw);

      assert.doesNotMatch(
        raw,
        /\.gemini|keychain|safeStorage|systemPrompt|session\/list/i,
        `src/lib/antigravity/${rel} must not contain forbidden literal`,
      );

      if (raw.includes('dangerously-skip-permissions')) {
        filesWithSkipPermFlag.push(rel);
      }

      for (const flag of disallowedAgyFlags) {
        assert.equal(
          stripped.includes(`'${flag}'`) || stripped.includes(`"${flag}"`),
          false,
          `src/lib/antigravity/${rel} must not reference disallowed agy flag "${flag}"`,
        );
      }
    }

    assert.deepEqual(
      filesWithSkipPermFlag,
      ['args.ts'],
      'dangerously-skip-permissions may appear ONLY in src/lib/antigravity/args.ts',
    );
  });

  it('permission-bridge contains no automatic allow branch', () => {
    const bridgePath = path.join(ANTIGRAVITY_DIR, 'permission-bridge.ts');
    const stripped = stripComments(fs.readFileSync(bridgePath, 'utf-8'));

    // Every allow resolution must come strictly from explicit user/persisted allow status.
    assert.doesNotMatch(
      stripped,
      /autoApprove|autoAllow|allowByDefault|alwaysAllow/i,
      'permission-bridge must never contain auto-approve helpers',
    );
    // `resolveAntigravityPermissionOptionId('allow', ...)` must only be reached inside
    // `result.behavior === 'allow'` (never from timeout/abort/fallback branches).
    const allowOutcomeCalls = stripped.match(/resolveAntigravityPermissionOptionId\s*\(\s*['"]allow['"]/g) ?? [];
    assert.equal(
      allowOutcomeCalls.length,
      1,
      'resolveAntigravityPermissionOptionId("allow", ...) should appear only once in permissionResultToAcpOutcome',
    );
    assert.match(
      stripped,
      /if\s*\(\s*result\.behavior\s*===\s*['"]allow['"]\s*\)\s*\{\s*const\s+optionId\s*=\s*resolveAntigravityPermissionOptionId\s*\(\s*['"]allow['"]/,
    );
  });

  it('every mcpServers literal across src/lib/antigravity/ is strictly an empty array []', () => {
    let seenCount = 0;
    for (const file of files) {
      const rel = path.relative(ANTIGRAVITY_DIR, file);
      const stripped = stripComments(fs.readFileSync(file, 'utf-8'));
      const re = /mcpServers\s*:\s*([^\n,;})]+)/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(stripped)) !== null) {
        const rhs = m[1].trim();
        // Skip TypeScript interface property type declarations (e.g. `unknown[]` or `readonly unknown[]`).
        if (/^(?:readonly\s+)?unknown\[\]$/.test(rhs)) continue;
        seenCount += 1;
        assert.equal(
          rhs,
          '[]',
          `src/lib/antigravity/${rel} must pass mcpServers: [], got: ${rhs}`,
        );
      }
    }
    assert.ok(seenCount >= 2, `expected at least 2 mcpServers: [] sites (session/new & session/resume), saw ${seenCount}`);
  });

  it('every spawn / spawnSync in src/lib/antigravity/ sources args strictly from ANTIGRAVITY_ALLOWED_ARGS allowlist', () => {
    // Pin the exact allowlist entries (Compliance #1).
    assert.deepEqual(ANTIGRAVITY_ALLOWED_ARGS, {
      acpPlain: ['acp'],
      acpSkipPermissions: ['acp', '--dangerously-skip-permissions'],
      version: ['--version'],
      models: ['models'],
      usage: ['-p', '/usage', '--output-format', 'json'],
    });

    const spawnFiles: string[] = [];
    for (const file of files) {
      const rel = path.relative(ANTIGRAVITY_DIR, file);
      const stripped = stripComments(fs.readFileSync(file, 'utf-8'));
      if (/\bspawn(?:Sync)?\s*\(/.test(stripped)) {
        spawnFiles.push(rel);
        assert.match(
          stripped,
          /buildAntigravityLaunch\s*\(/,
          `src/lib/antigravity/${rel} must launch agy through buildAntigravityLaunch`,
        );
        assert.match(
          stripped,
          /ANTIGRAVITY_ALLOWED_ARGS|getAntigravityAcpArgs/,
          `src/lib/antigravity/${rel} must derive spawn args from ANTIGRAVITY_ALLOWED_ARGS / getAntigravityAcpArgs`,
        );
      }
    }
    assert.deepEqual(
      spawnFiles.sort(),
      ['binary-discovery.ts', 'models.ts', 'process-manager.ts', 'usage.ts'],
    );
  });
});

describe('Phase 6 — Behavioral counter-example: CodePilot Runtime capability injection vs Antigravity verbatim wire frames', () => {
  it('injects CodePilot capability prompts on CodePilot Runtime while sending ONLY verbatim user text and empty mcpServers to Antigravity ACP', async () => {
    const userPrompt = 'Review my project files and remember my preference for concise output';

    // 1. Counter-example on CodePilot Runtime: the same prompt + workspace receives
    //    CodePilot's own built-in tools & capability system prompts (memory, notifications, etc.).
    const codepilotSurface = getBuiltinTools({
      workspacePath: '/tmp',
      prompt: userPrompt,
      sessionId: 'sess-boundary-cp',
    });
    assert.ok(
      Object.keys(codepilotSurface.tools).length > 0,
      'CodePilot Runtime must mount CodePilot built-in tools',
    );
    assert.ok(
      codepilotSurface.systemPrompts.length > 0
      && codepilotSurface.systemPrompts.join('\n').length > 50,
      'CodePilot Runtime must inject CodePilot capability system prompts',
    );

    // 2. Antigravity Runtime on the EXACT same prompt: capture every outbound JSON-RPC frame.
    const outboundFrames: AcpJsonRpcRequest[] = [];
    let onMessage: ((line: string) => void) | null = null;
    const closeHandlers = new Set<(reason?: Error) => void>();

    const transport: AntigravityAcpTransport = {
      send(line: string) {
        const msg = JSON.parse(line) as AcpJsonRpcRequest;
        outboundFrames.push(msg);

        queueMicrotask(() => {
          if (msg.method === 'initialize') {
            onMessage?.(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: 'antigravity', version: '1.5.21' },
                  agentCapabilities: { loadSession: true },
                },
              }),
            );
          } else if (msg.method === 'session/new') {
            onMessage?.(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  sessionId: 'acp-boundary-1',
                  modes: {
                    availableModes: [{ id: 'default', name: 'Default' }],
                    currentModeId: 'default',
                  },
                  configOptions: [
                    {
                      id: 'model',
                      category: 'model',
                      type: 'select',
                      currentValue: 'gemini-4-neon',
                      options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
                    },
                  ],
                },
              }),
            );
          } else if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
            onMessage?.(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {},
              }),
            );
          } else if (msg.method === 'session/prompt') {
            onMessage?.(
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'acp-boundary-1',
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'Done.' },
                  },
                },
              }),
            );
            onMessage?.(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { stopReason: 'end_turn' },
              }),
            );
          }
        });
      },
      onMessage(handler) {
        onMessage = handler;
        return () => {
          if (onMessage === handler) onMessage = null;
        };
      },
      onClose(handler) {
        closeHandlers.add(handler);
        return () => closeHandlers.delete(handler);
      },
      async close() {
        for (const h of closeHandlers) h();
      },
    };

    const client = new AntigravityAcpClient(transport, { version: '0.69.0' });
    await client.initialize();

    const runtime = createAntigravityRuntime({
      getClient: async () => client,
      isAvailable: () => true,
      liveSessions: new Map(),
      sessionStore: {
        get: () => null,
        set: () => {},
        clear: () => {},
      },
    });

    const stream = runtime.stream({
      prompt: userPrompt,
      callScene: 'interactive_chat',
      sessionId: 'sess-boundary-agy',
      providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      model: 'gemini-4-neon',
      workingDirectory: '/tmp',
      // Even if a caller accidentally supplied CodePilot systemPrompt or history fields,
      // AntigravityRuntime MUST ignore them completely.
      systemPrompt: codepilotSurface.systemPrompts.join('\n'),
      runtimeOptions: {
        conversationHistory: [{ role: 'user', content: 'old db message that must never replay' }],
      },
    });

    const reader = stream.getReader();
    while (!(await reader.read()).done) {
      // drain SSE stream
    }

    // Verify EVERY outbound JSON-RPC frame against Compliance #3, #4, #5, #7, #8.
    const initFrame = outboundFrames.find((f) => f.method === 'initialize');
    assert.ok(initFrame, 'expected initialize frame');
    const initParams = initFrame.params as {
      protocolVersion: number;
      clientCapabilities: { fs: { readTextFile: boolean; writeTextFile: boolean }; terminal: boolean };
      clientInfo: { name: string; title: string; version: string };
    };
    assert.equal(initParams.protocolVersion, 1);
    assert.equal(initParams.clientInfo.name, ANTIGRAVITY_CLIENT_INFO_NAME);
    assert.equal(initParams.clientInfo.title, ANTIGRAVITY_CLIENT_INFO_TITLE);
    assert.notEqual(initParams.clientInfo.version, '0.0.0');
    assert.deepEqual(initParams.clientCapabilities, {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    });

    const newFrame = outboundFrames.find((f) => f.method === 'session/new');
    assert.ok(newFrame, 'expected session/new frame');
    assert.deepEqual((newFrame.params as { mcpServers: unknown[] }).mcpServers, []);

    const promptFrame = outboundFrames.find((f) => f.method === 'session/prompt');
    assert.ok(promptFrame, 'expected session/prompt frame');
    assert.deepEqual(
      (promptFrame.params as { prompt: unknown[] }).prompt,
      [{ type: 'text', text: userPrompt }],
      'session/prompt must contain ONLY verbatim user text (no capability prompts, no history)',
    );

    const serializedAll = JSON.stringify(outboundFrames);
    assert.doesNotMatch(serializedAll, /systemPrompt|session\/list|session\/load|old db message|codepilot-memory|codepilot-widget/);
  });
});
