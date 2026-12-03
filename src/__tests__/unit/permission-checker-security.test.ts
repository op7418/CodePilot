import '../db-isolation.setup';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tool } from 'ai';
import { z } from 'zod';
import {
  checkPermission,
  checkWorkspaceBoundary,
  isSensitiveWritePath,
  isStrictlySafeReadOnlyCommand,
  type PermissionRule,
} from '@/lib/permission-checker';
import {
  assembleTools,
  wrapWithPermissions,
  wrapWorkspaceBoundaryDenyOnly,
} from '@/lib/agent-tools';
import { buildClaudeSubagentToolOptions } from '@/lib/claude-subagent-mcp';
import { createAgentTool } from '@/lib/tools/agent';
import { createProvider, createSession, deleteProvider, getDb } from '@/lib/db';
import { resolvePendingPermission } from '@/lib/permission-registry';

describe('Native Runtime permission boundary & subagent fail-closed (3.4 + 3.5)', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-perm-ws-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-perm-out-'));
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'app.ts'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET\n');
  const symlinkInsideToOut = path.join(workspace, 'src', 'leak.txt');
  fs.symlinkSync(path.join(outsideDir, 'secret.txt'), symlinkInsideToOut);

  it('blocks Bash allowlist injection, compound commands, git/npm config tricks, and platform metachars in normal and explore modes (#694)', () => {
    const unsafeCommands = [
      'echo hello; calc.exe',
      'ls && whoami',
      'cat /etc/passwd',
      'ls | sh',
      'ls $(whoami)',
      'ls `whoami`',
      'ls ^& calc.exe',
      'ls\ncalc.exe',
      'node -e "console.log(1)"',
      'npx evil-pkg',
      'npm test',
      'npm run build',
      'git status',
      'git diff HEAD',
      'git -c core.fsmonitor=calc status',
      'ls /etc',
      'ls ../',
      'pwd /tmp',
    ];

    for (const cmd of unsafeCommands) {
      assert.equal(isStrictlySafeReadOnlyCommand(cmd, workspace), false, `must not auto-allow: ${cmd}`);
      const normal = checkPermission('Bash', { command: cmd }, 'normal', [], { workingDirectory: workspace });
      assert.equal(normal.action, 'ask', `normal mode must ask for: ${cmd}`);
      const explore = checkPermission('Bash', { command: cmd }, 'explore', [], { workingDirectory: workspace });
      assert.equal(explore.action, 'deny', `explore mode must deny: ${cmd}`);
    }

    // Strictly safe read-only single commands
    assert.equal(checkPermission('Bash', { command: 'pwd' }, 'normal', [], { workingDirectory: workspace }).action, 'allow');
    assert.equal(checkPermission('Bash', { command: 'ls' }, 'normal', [], { workingDirectory: workspace }).action, 'allow');
    assert.equal(checkPermission('Bash', { command: 'ls -la src' }, 'normal', [], { workingDirectory: workspace }).action, 'allow');
    assert.equal(checkPermission('Bash', { command: 'pwd' }, 'explore', [], { workingDirectory: workspace }).action, 'allow');
    assert.equal(checkPermission('Bash', { command: 'ls src' }, 'explore', [], { workingDirectory: workspace }).action, 'allow');
  });

  it('enforces realpath workspace boundary for Read/Write/Edit/Grep/Glob and fails closed when workingDirectory is missing', () => {
    const outFile = path.join(outsideDir, 'secret.txt');

    // Missing workingDirectory -> fail-closed ask (deny for write in explore)
    for (const name of ['Read', 'Write', 'Edit', 'Grep', 'Glob']) {
      const res = checkWorkspaceBoundary(name, { file_path: 'src/app.ts', path: 'src' }, { mode: 'normal' });
      assert.equal(res?.action, 'ask', `${name} with missing workingDirectory must ask`);
      assert.equal(res?.hardCheck, true);
    }

    // Outside absolute path, traversal, and symlink escape
    const escapeInputs: Array<[string, Record<string, string>]> = [
      ['Read', { file_path: outFile }],
      ['Read', { file_path: '../secret.txt' }],
      ['Read', { file_path: symlinkInsideToOut }],
      ['Write', { file_path: path.join(outsideDir, 'pwn.txt') }],
      ['Edit', { file_path: outFile }],
      ['Grep', { path: outsideDir }],
      ['Glob', { path: outsideDir }],
    ];
    for (const [toolName, input] of escapeInputs) {
      const res = checkPermission(toolName, input, 'normal', [], { workingDirectory: workspace });
      assert.equal(res.action, 'ask', `${toolName} outside workspace must ask`);
      assert.equal(res.hardCheck, true);
    }

    // In-workspace normal source files still allowed
    assert.equal(
      checkPermission('Read', { file_path: path.join(workspace, 'src', 'app.ts') }, 'normal', [], { workingDirectory: workspace }).action,
      'allow',
    );
    assert.equal(
      checkPermission('Write', { file_path: path.join(workspace, 'src', 'new.ts') }, 'normal', [], { workingDirectory: workspace }).action,
      'allow',
    );
    assert.equal(
      checkPermission('Grep', { path: path.join(workspace, 'src') }, 'normal', [], { workingDirectory: workspace }).action,
      'allow',
    );
  });

  it('requires explicit approval for sensitive/executable/prompt-injection writes (case-insensitive & nested)', () => {
    const sensitivePaths = [
      '.git/config',
      '.GIT/config',
      'nested/repo/.git/config',
      'worktree/.git',
      '.gitmodules',
      '.mcp.json',
      '.claude/settings.json',
      'CLAUDE.md',
      'sub/agents.md',
      '.github/workflows/ci.yml',
      '.envrc',
      '.env',
      '.env.local',
      'package.json',
      'package-lock.json',
      'pnpm-lock.yaml',
      'yarn.lock',
      '.vscode/tasks.json',
      '.husky/pre-commit',
      '.npmrc',
      'Makefile',
    ];

    for (const rel of sensitivePaths) {
      const full = path.join(workspace, rel);
      assert.equal(isSensitiveWritePath(full, workspace), true, `must detect sensitive path: ${rel}`);
      const res = checkPermission('Write', { file_path: full }, 'normal', [], { workingDirectory: workspace });
      assert.equal(res.action, 'ask', `Write to ${rel} must ask`);
      assert.equal(res.hardCheck, true);
    }
  });

  it('hard checks cannot be overridden by session rules ("Allow for session"), and explore deny cannot be overridden', () => {
    const broadSessionRules: PermissionRule[] = [
      { permission: 'Write', pattern: '*', action: 'allow' },
      { permission: 'Edit', pattern: '*', action: 'allow' },
      { permission: 'Bash', pattern: '*', action: 'allow' },
      { permission: 'Read', pattern: '*', action: 'allow' },
    ];

    // Sensitive write still asks despite Write * allow session rule
    const gitConfig = checkPermission('Write', { file_path: path.join(workspace, '.git/config') }, 'normal', broadSessionRules, { workingDirectory: workspace });
    assert.equal(gitConfig.action, 'ask');
    assert.equal(gitConfig.hardCheck, true);

    // Out-of-workspace read still asks despite Read * allow session rule
    const outsideRead = checkPermission('Read', { file_path: path.join(outsideDir, 'secret.txt') }, 'normal', broadSessionRules, { workingDirectory: workspace });
    assert.equal(outsideRead.action, 'ask');
    assert.equal(outsideRead.hardCheck, true);

    // Dangerous bash still asks despite Bash * allow session rule
    const rmRf = checkPermission('Bash', { command: 'rm -rf /tmp/x' }, 'normal', broadSessionRules, { workingDirectory: workspace });
    assert.equal(rmRf.action, 'ask');
    assert.equal(rmRf.hardCheck, true);

    // Non-dangerous bash CAN use session rule after user approved "Allow for session"
    const gitStatus = checkPermission('Bash', { command: 'git status' }, 'normal', broadSessionRules, { workingDirectory: workspace });
    assert.equal(gitStatus.action, 'allow');

    // Explore mode deny CANNOT be overridden by session rules
    assert.equal(checkPermission('Write', { file_path: path.join(workspace, 'src/a.ts') }, 'explore', broadSessionRules, { workingDirectory: workspace }).action, 'deny');
    assert.equal(checkPermission('Bash', { command: 'git status' }, 'explore', broadSessionRules, { workingDirectory: workspace }).action, 'deny');
  });

  it('wrapWithPermissions enforces workspace boundary BEFORE PERMISSION_SAFE_TOOLS short-circuit on Read/Glob/Grep, and omits allow_session suggestions on hard checks', async () => {
    const sseEvents: Array<{ type: string; data: string }> = [];
    const abort = new AbortController();
    let readExecuted = false;

    const fakeTools = {
      Read: tool({
        description: 'Read',
        inputSchema: z.object({ file_path: z.string() }),
        execute: async () => {
          readExecuted = true;
          return 'ok';
        },
      }),
    };

    const wrapped = wrapWithPermissions(fakeTools, {
      sessionId: 'sess-perm-sec',
      permissionMode: 'normal',
      workingDirectory: workspace,
      emitSSE: (ev) => {
        sseEvents.push(ev);
        abort.abort(); // unblock pending permission immediately
      },
      abortSignal: abort.signal,
    });

    const outResult = await (wrapped.Read as { execute: (input: unknown, opts: unknown) => Promise<string> }).execute(
      { file_path: path.join(outsideDir, 'secret.txt') },
      {},
    );
    assert.equal(readExecuted, false, 'out-of-workspace Read must NOT bypass via PERMISSION_SAFE_TOOLS');
    assert.match(outResult, /Permission denied/);
    assert.equal(sseEvents.length, 1);
    const payload = JSON.parse(sseEvents[0].data) as { suggestions?: unknown };
    assert.equal(payload.suggestions, undefined, 'hard-check prompt must not offer Allow for session');

    // Plan mode without permissionContext denies out-of-workspace Read without executing
    const denyOnly = wrapWorkspaceBoundaryDenyOnly(fakeTools, workspace);
    const planOut = await (denyOnly.Read as { execute: (input: unknown, opts: unknown) => Promise<string> }).execute(
      { file_path: path.join(outsideDir, 'secret.txt') },
      {},
    );
    assert.equal(readExecuted, false);
    assert.match(planOut, /Permission denied/);

    // Plan mode assembled via assembleTools also enforces workspace boundary
    const assembledPlan = assembleTools({ mode: 'plan', workingDirectory: workspace });
    const planReadOut = await (assembledPlan.tools.Read as { execute: (input: unknown, opts: unknown) => Promise<string> }).execute(
      { file_path: path.join(outsideDir, 'secret.txt') },
      {},
    );
    assert.match(planReadOut, /Permission denied/);
  });

  it('Claude managed subagent fails closed when canUseTool is missing in non-plan/non-bypass mode (3.5)', () => {
    assert.throws(
      () => buildClaudeSubagentToolOptions({ permissionMode: 'default' }),
      /SUBAGENT_PERMISSION_UNAVAILABLE/,
    );
    // Plan mode, explicit bypass, and provided canUseTool are allowed
    assert.doesNotThrow(() => buildClaudeSubagentToolOptions({ permissionMode: 'plan' }));
    assert.doesNotThrow(() => buildClaudeSubagentToolOptions({
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
    }));
    assert.doesNotThrow(() => buildClaudeSubagentToolOptions({
      permissionMode: 'default',
      canUseTool: async () => ({ behavior: 'deny', message: 'no' }),
    }));
  });

  it('Native subagent refuses to start fail-closed when permissionContext is missing in non-bypass normal mode (#687)', async () => {
    const provider = createProvider({
      name: 'subagent-perm-fixture',
      provider_type: 'anthropic',
      protocol: 'anthropic',
      base_url: 'https://api.anthropic.com',
      api_key: 'test-key-not-real',
    });
    const session = createSession('subagent-perm-session', 'claude-sonnet-4-6', undefined, workspace);
    getDb().prepare(
      "UPDATE chat_sessions SET runtime_binding_state = 'bound', runtime_pin = 'codepilot_runtime', provider_id = ?, model = 'sonnet' WHERE id = ?",
    ).run(provider.id, session.id);
    try {
      const agentTool = createAgentTool({
        workingDirectory: workspace,
        providerId: provider.id,
        parentModel: 'claude-sonnet-4-6',
        parentSessionId: session.id,
        permissionMode: 'normal',
        bypassPermissions: false,
        // Intentionally omit emitSSE so permissionContext cannot be constructed
        emitSSE: undefined,
        parentCallScene: 'interactive_chat',
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const res = String(await (agentTool as any).execute({
        prompt: 'list files in workspace',
        agent: 'general',
        provider_id: provider.id,
        model: 'sonnet',
      }, {}));
      assert.match(res, /SUBAGENT_PERMISSION_UNAVAILABLE/);
      assert.match(res, /CAPABILITY_UNAVAILABLE/);
    } finally {
      deleteProvider(provider.id);
    }
  });

  it('wrapWithPermissions offers suggestions on non-hard-check Bash in acceptEdits mode but omits them on hard-check Write with subagent attribution', async () => {
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const dummyTools = {
      Bash: tool({
        description: 'bash',
        inputSchema: z.object({ command: z.string() }),
        execute: async () => 'ran',
      }),
      Write: tool({
        description: 'write',
        inputSchema: z.object({ file_path: z.string(), content: z.string() }),
        execute: async () => 'wrote',
      }),
    };
    const wrapped = wrapWithPermissions(dummyTools, {
      sessionId: 'sess-accept-edits-control',
      // Simulate the real wire value from resolveClaudeWireOptions(standard/code)
      permissionMode: 'acceptEdits' as unknown as import('@/lib/permission-checker').PermissionMode,
      workingDirectory: workspace,
      agentRunId: 'run-sub-1',
      agentName: 'General Agent',
      childSessionId: 'child-sess-1',
      emitSSE: (ev) => {
        if (ev.type === 'permission_request') {
          const payload = JSON.parse(ev.data) as Record<string, unknown>;
          events.push({ type: ev.type, payload });
          setTimeout(() => {
            resolvePendingPermission(String(payload.permissionRequestId), { behavior: 'deny', message: 'test' });
          }, 5);
        }
      },
    });

    // 1. Non-hard-check Bash (contains && so not in single-command allowlist, not dangerous)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (wrapped.Bash as any).execute({ command: 'echo ok && pwd' }, {});
    // 2. Hard-check sensitive Write (package.json)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (wrapped.Write as any).execute({ file_path: path.join(workspace, 'package.json'), content: '{}' }, {});

    assert.equal(events.length, 2);
    const bashEvent = events[0].payload;
    assert.equal(bashEvent.toolName, 'Bash');
    assert.ok(Array.isArray(bashEvent.suggestions) && bashEvent.suggestions.length > 0, 'Non-hard-check prompt in acceptEdits mode must offer Allow-for-Session suggestions');
    assert.equal(bashEvent.agentRunId, 'run-sub-1');
    assert.equal(bashEvent.agentName, 'General Agent');

    const writeEvent = events[1].payload;
    assert.equal(writeEvent.toolName, 'Write');
    assert.equal(writeEvent.suggestions, undefined, 'Hard-check sensitive write must NOT offer Allow-for-Session suggestions');
    assert.equal(writeEvent.agentRunId, 'run-sub-1');
    assert.equal(writeEvent.agentName, 'General Agent');
  });
});
