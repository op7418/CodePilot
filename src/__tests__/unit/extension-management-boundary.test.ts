import '../db-isolation.setup';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  deriveBuiltinMcpMatrix,
  deriveCliToolMatrix,
  deriveSkillMatrix,
  deriveUserMcpMatrix,
  buildTurnMountedExtensionsSnapshot,
} from '@/lib/extension-injection-matrix';
import {
  getExcludedCliToolsForAgent,
  removeCliToolFromCodePilot,
  restoreCliToolInCodePilot,
  setCliToolEnabled,
  setSkillEnabled,
} from '@/lib/extension-state';
import { discoverSkills, invalidateSkillCache } from '@/lib/skill-discovery';
import { deriveSkillEditability } from '@/lib/skills-editability';
import { BUILTIN_MCP_CATALOG } from '@/lib/builtin-mcp-catalog';
import {
  __setMcpConnectionTestOverridesForTests,
  connectServer,
  disposeAll,
  getMcpConnectionMetrics,
} from '@/lib/mcp-connection-manager';

describe('Phase 4 — Extension management, injection matrix, latency & turn mounts', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    setSkillEnabled('temp-poc-skill', true);
    setCliToolEnabled('gh', true);
    restoreCliToolInCodePilot('gh');
    invalidateSkillCache();
    __setMcpConnectionTestOverridesForTests({});
    await disposeAll();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('toggling an external MCP changes its derived injection matrix cells across runtimes', () => {
    const enabledMatrix = deriveUserMcpMatrix({
      name: 'github',
      enabled: true,
      source: 'settings.json',
      activeServerNames: new Set(['github']),
      disabledServerNames: new Set(),
    });
    assert.equal(enabledMatrix.claude_code.state, 'injected');
    assert.equal(enabledMatrix.codepilot_runtime.state, 'injected');
    assert.equal(enabledMatrix.codex_runtime.state, 'not_injected');
    assert.match(enabledMatrix.codex_runtime.reasonZh, /Codex 不读取 Claude/);

    const disabledMatrix = deriveUserMcpMatrix({
      name: 'github',
      enabled: false,
      source: 'settings.json',
      activeServerNames: new Set(),
      disabledServerNames: new Set(['github']),
    });
    assert.equal(disabledMatrix.claude_code.state, 'not_injected');
    assert.equal(disabledMatrix.codepilot_runtime.state, 'not_injected');
    assert.equal(disabledMatrix.codex_runtime.state, 'not_injected');
  });

  it('derives built-in MCP matrix directly from CODEX_BUILTIN_MCP_SERVERS', () => {
    const memory = BUILTIN_MCP_CATALOG.find((e) => e.name === 'codepilot-memory')!;
    const imageGen = BUILTIN_MCP_CATALOG.find((e) => e.name === 'codepilot-image-gen')!;

    const memoryMatrix = deriveBuiltinMcpMatrix(memory);
    assert.equal(memoryMatrix.claude_code.state, 'injected');
    assert.equal(memoryMatrix.codepilot_runtime.state, 'injected');
    assert.equal(memoryMatrix.codex_runtime.state, 'injected');

    const imageMatrix = deriveBuiltinMcpMatrix(imageGen);
    assert.equal(imageMatrix.claude_code.state, 'injected');
    assert.equal(imageMatrix.codepilot_runtime.state, 'injected');
    assert.equal(imageMatrix.codex_runtime.state, 'not_injected');
  });

  it('disabling a Skill excludes it from CodePilot Runtime without moving files and marks Claude Code unsupported', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codepilot-skill-poc-'));
    tempDirs.push(tmpDir);
    const skillDir = path.join(tmpDir, '.claude', 'skills', 'temp-poc-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    const skillFile = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(
      skillFile,
      '---\nname: temp-poc-skill\ndescription: Temporary POC skill for Phase 4\n---\nBody text.\n',
      'utf-8',
    );

    invalidateSkillCache();
    const before = discoverSkills(tmpDir);
    assert.ok(before.some((s) => s.name === 'temp-poc-skill'), 'enabled skill must be discovered');

    setSkillEnabled('temp-poc-skill', false);
    const afterDisable = discoverSkills(tmpDir);
    assert.equal(
      afterDisable.some((s) => s.name === 'temp-poc-skill'),
      false,
      'disabled skill must be excluded from CodePilot Runtime discovery',
    );
    assert.equal(fs.existsSync(skillFile), true, 'disabling must NOT move or delete user skill file');

    const disabledMatrix = deriveSkillMatrix({
      name: 'temp-poc-skill',
      source: 'project',
      enabled: false,
    });
    assert.equal(disabledMatrix.codepilot_runtime.state, 'not_injected');
    assert.equal(disabledMatrix.claude_code.state, 'injected');
    assert.equal(disabledMatrix.claude_code.switchUnsupported, true);
    assert.match(disabledMatrix.claude_code.reasonZh, /此运行时不受开关控制/);
    assert.equal(disabledMatrix.codex_runtime.state, 'not_injected');

    setSkillEnabled('temp-poc-skill', true);
    const afterEnable = discoverSkills(tmpDir);
    assert.ok(afterEnable.some((s) => s.name === 'temp-poc-skill'), 're-enabled skill must be discovered again');
  });

  it('marks plugin skills read-only with readOnlyReason="plugin"', () => {
    const res = deriveSkillEditability({
      source: 'plugin',
      filePath: '/Users/example/.claude/plugins/marketplaces/x/plugins/y/commands/z.md',
    });
    assert.deepEqual(res, { editable: false, readOnlyReason: 'plugin' });
  });

  it('toggling or removing a CLI tool updates all 3 runtime cells without touching binaries', () => {
    const enabled = deriveCliToolMatrix({ id: 'gh', enabled: true });
    assert.equal(enabled.claude_code.state, 'injected');
    assert.equal(enabled.codepilot_runtime.state, 'injected');
    assert.equal(enabled.codex_runtime.state, 'injected');

    setCliToolEnabled('gh', false);
    const disabled = deriveCliToolMatrix({ id: 'gh', enabled: false });
    assert.equal(disabled.claude_code.state, 'not_injected');
    assert.equal(disabled.codepilot_runtime.state, 'not_injected');
    assert.equal(disabled.codex_runtime.state, 'not_injected');
    assert.ok(getExcludedCliToolsForAgent().has('gh'));

    setCliToolEnabled('gh', true);
    removeCliToolFromCodePilot('gh');
    assert.ok(getExcludedCliToolsForAgent().has('gh'));
    const removed = deriveCliToolMatrix({ id: 'gh', enabled: true });
    assert.equal(removed.codepilot_runtime.state, 'not_injected');
  });

  it('measures real MCP connect latency and estimates tool definition tokens in Native Runtime', async () => {
    let clock = 1000;
    __setMcpConnectionTestOverridesForTests({
      now: () => clock,
      createTransport: async () => ({ close: async () => {} }) as never,
      createClient: () => ({
        connect: async () => { clock += 120; },
        listTools: async () => {
          clock += 25;
          return {
            tools: [
              { name: 'search_issues', description: 'Search GitHub issues', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
              { name: 'get_pr', description: 'Fetch pull request details', inputSchema: { type: 'object', properties: { id: { type: 'number' } } } },
            ],
          };
        },
        close: async () => {},
      }) as never,
    });

    await connectServer('github-test', { type: 'stdio', command: 'echo', args: [] });
    const metrics = getMcpConnectionMetrics();
    assert.equal(metrics['github-test']?.status, 'connected');
    assert.equal(metrics['github-test']?.lastConnectMs, 145);
    assert.equal(metrics['github-test']?.tools, 2);
    assert.ok((metrics['github-test']?.estimatedTokens ?? 0) > 0);
  });

  it('counterexample: active turn mounts differ across runtimes and when MCP / Skill changes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codepilot-mounts-'));
    tempDirs.push(tmpDir);
    const skillDir = path.join(tmpDir, '.claude', 'skills', 'temp-poc-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: temp-poc-skill\ndescription: Counterexample mount test skill\n---\nBody.\n',
      'utf-8',
    );
    fs.writeFileSync(
      path.join(tmpDir, '.mcp.json'),
      JSON.stringify({ mcpServers: { 'project-probe-mcp': { command: 'echo', args: ['ok'] } } }),
      'utf-8',
    );

    invalidateSkillCache();
    const nativeBefore = buildTurnMountedExtensionsSnapshot({
      runtimeId: 'codepilot_runtime',
      workingDirectory: tmpDir,
    });
    const codexSnapshot = buildTurnMountedExtensionsSnapshot({
      runtimeId: 'codex_runtime',
      workingDirectory: tmpDir,
    });

    assert.ok(nativeBefore.mcps.some((m) => m.name === 'project-probe-mcp'));
    assert.ok(nativeBefore.skills.some((s) => s.name === 'temp-poc-skill'));
    assert.equal(codexSnapshot.mcps.length, 0);
    assert.equal(codexSnapshot.skills.length, 0);
    assert.ok(nativeBefore.totalEstimatedTokens > codexSnapshot.totalEstimatedTokens);

    // Disabling the skill removes it from codepilot_runtime active mounts and lowers token estimate
    setSkillEnabled('temp-poc-skill', false);
    const nativeAfterDisable = buildTurnMountedExtensionsSnapshot({
      runtimeId: 'codepilot_runtime',
      workingDirectory: tmpDir,
    });
    assert.equal(nativeAfterDisable.skills.some((s) => s.name === 'temp-poc-skill'), false);
    assert.ok(nativeAfterDisable.totalEstimatedTokens < nativeBefore.totalEstimatedTokens);
  });

  it('localizes MCP status pills instead of hardcoding English labels', () => {
    const listSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/plugins/McpServerList.tsx'),
      'utf8',
    );
    const detailSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/plugins/McpServerDetailDialog.tsx'),
      'utf8',
    );
    for (const src of [listSrc, detailSrc]) {
      assert.doesNotMatch(src, /label:\s*['"](Connected|Failed|Auth Required|Pending|Disabled)['"]/);
    }
    assert.match(listSrc, /mcp\.status\.connected/);
    assert.match(listSrc, /mcp\.status\.noActiveSession/);
  });
});
