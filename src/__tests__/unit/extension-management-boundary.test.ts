import '../db-isolation.setup';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  clearRecordedTurnMountedExtensions,
  deriveBuiltinMcpMatrix,
  deriveCliToolMatrix,
  deriveSkillMatrix,
  deriveUserMcpMatrix,
  getRecordedTurnMountedExtensions,
  recordClaudeTurnMounts,
  recordCodexTurnMounts,
  recordNativeTurnMounts,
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
import { getCodexMirroredSkillRoots } from '@/lib/codex/home-isolation';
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
    clearRecordedTurnMountedExtensions();
    invalidateSkillCache();
    __setMcpConnectionTestOverridesForTests({});
    await disposeAll();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('derives external MCP matrix strictly from real loader results without falling back to enabled flag', () => {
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

    // Counterexample: if the server is NOT in activeServerNames (e.g. loader failed to load it),
    // even with enabled=true it must report not_injected (no `|| input.enabled` shortcut).
    const unloadedMatrix = deriveUserMcpMatrix({
      name: 'github',
      enabled: true,
      source: 'settings.json',
      activeServerNames: new Set(),
      disabledServerNames: new Set(),
    });
    assert.equal(unloadedMatrix.claude_code.state, 'not_injected');
    assert.equal(unloadedMatrix.codepilot_runtime.state, 'not_injected');

    // Counterexample: project-only `.mcp.json` server is loaded by Claude Code
    // (claudeActiveServerNames) but NOT by CodePilot Native (`loadAllMcpServers()`
    // only in api/chat/route.ts), so CodePilot must report not_injected.
    const projectOnlyMatrix = deriveUserMcpMatrix({
      name: 'proj-only',
      enabled: true,
      source: 'project',
      nativeActiveServerNames: new Set(['github']),
      claudeActiveServerNames: new Set(['github', 'proj-only']),
      disabledServerNames: new Set(),
    });
    assert.equal(projectOnlyMatrix.claude_code.state, 'injected');
    assert.equal(projectOnlyMatrix.codepilot_runtime.state, 'not_injected');
    assert.match(projectOnlyMatrix.codepilot_runtime.reasonZh, /项目 \.mcp\.json/);
    assert.equal(projectOnlyMatrix.codex_runtime.state, 'not_injected');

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

  it('derives built-in MCP matrix directly from HARNESS_CAPABILITIES and CODEX_BUILTIN_MCP_SERVERS', () => {
    const memory = BUILTIN_MCP_CATALOG.find((e) => e.name === 'codepilot-memory')!;
    const imageGen = BUILTIN_MCP_CATALOG.find((e) => e.name === 'codepilot-image-gen')!;

    const memoryMatrix = deriveBuiltinMcpMatrix(memory);
    assert.equal(memoryMatrix.claude_code.state, 'injected');
    assert.equal(memoryMatrix.codepilot_runtime.state, 'injected');
    assert.equal(memoryMatrix.codex_runtime.state, 'injected');

    // image_generation has codex_proxy=bridge_executable in capability-contract.ts,
    // but is NOT registered in CODEX_BUILTIN_MCP_SERVERS (Codex Account HTTP MCP) -> 'unknown'
    const imageMatrix = deriveBuiltinMcpMatrix(imageGen);
    assert.equal(imageMatrix.claude_code.state, 'injected');
    assert.equal(imageMatrix.codepilot_runtime.state, 'injected');
    assert.equal(imageMatrix.codex_runtime.state, 'unknown');
  });

  it('derives Skill matrix directly from discoverSkills, Claude SDK roots, and Codex mirrored roots', () => {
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

    const enabledMatrix = deriveSkillMatrix({
      name: 'temp-poc-skill',
      source: 'project',
      filePath: skillFile,
      workingDirectory: tmpDir,
      enabled: true,
    });
    assert.equal(enabledMatrix.codepilot_runtime.state, 'injected');
    assert.equal(enabledMatrix.claude_code.state, 'injected');
    assert.equal(enabledMatrix.codex_runtime.state, 'not_injected');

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
      filePath: skillFile,
      workingDirectory: tmpDir,
      enabled: false,
    });
    assert.equal(disabledMatrix.codepilot_runtime.state, 'not_injected');
    assert.equal(disabledMatrix.claude_code.state, 'injected');
    assert.equal(disabledMatrix.claude_code.switchUnsupported, true);
    assert.match(disabledMatrix.claude_code.reasonZh, /此运行时不受开关控制/);
    assert.equal(disabledMatrix.codex_runtime.state, 'not_injected');

    // Skill under Codex mirrored root (~/.codex/skills) derives codex_runtime = 'injected'
    const codexRoot = getCodexMirroredSkillRoots()[0];
    if (codexRoot) {
      const codexSkillMatrix = deriveSkillMatrix({
        name: 'codex-native-skill',
        source: 'installed',
        filePath: path.join(codexRoot, 'codex-native-skill', 'SKILL.md'),
        workingDirectory: tmpDir,
        enabled: true,
      });
      assert.equal(codexSkillMatrix.codex_runtime.state, 'injected');
    }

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

  it('toggling or removing/restoring a CLI tool updates all 3 runtime cells without touching binaries', () => {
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

    restoreCliToolInCodePilot('gh');
    assert.equal(getExcludedCliToolsForAgent().has('gh'), false);
    const restored = deriveCliToolMatrix({ id: 'gh', enabled: true });
    assert.equal(restored.codepilot_runtime.state, 'injected');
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

  it('records genuine per-turn mounts across all 3 runtimes and returns null before any turn runs', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codepilot-mounts-'));
    tempDirs.push(tmpDir);
    const skillDir = path.join(tmpDir, '.claude', 'skills', 'temp-poc-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: temp-poc-skill\ndescription: Counterexample mount test skill\n---\nBody.\n',
      'utf-8',
    );
    invalidateSkillCache();

    // Unexecuted session returns null (never fabricates pre-computed defaults)
    assert.equal(getRecordedTurnMountedExtensions('brand-new-session'), null);

    // 1. Native turn records real external MCPs, built-ins, and enabled skills
    const nativeBefore = recordNativeTurnMounts('sess-native', {
      workingDirectory: tmpDir,
      externalMcpNames: ['project-probe-mcp'],
      builtinToolNames: ['codepilot_notify', 'codepilot_schedule_task'],
    });
    assert.equal(nativeBefore.runtimeId, 'codepilot_runtime');
    assert.ok(nativeBefore.mcps.some((m) => m.name === 'project-probe-mcp' && m.kind === 'external'));
    assert.ok(nativeBefore.mcps.some((m) => m.name === 'codepilot-notify' && m.kind === 'builtin'));
    assert.ok(nativeBefore.skills.some((s) => s.name === 'temp-poc-skill'));

    // Disabling the skill removes it from the next recorded native turn
    setSkillEnabled('temp-poc-skill', false);
    const nativeAfterDisable = recordNativeTurnMounts('sess-native', {
      workingDirectory: tmpDir,
      externalMcpNames: [],
      builtinToolNames: [],
    });
    assert.equal(nativeAfterDisable.skills.some((s) => s.name === 'temp-poc-skill'), false);
    assert.equal(getRecordedTurnMountedExtensions('sess-native')?.mcps.length, 0);

    // 2. Claude Code turn records SDK init MCPs with honest null token estimates (no 140-char fabrication)
    const claudeSnap = recordClaudeTurnMounts('sess-claude', {
      workingDirectory: tmpDir,
      sdkMcpServers: [
        { name: 'pencil', status: 'connected', tools: [{ name: 'draw' }, { name: 'export' }] },
        { name: 'failed-one', status: 'failed' },
      ],
      builtinMcpNames: ['codepilot-notify'],
      sdkSkills: ['temp-poc-skill', 'sdk-only-cmd'],
    });
    assert.equal(claudeSnap.runtimeId, 'claude_code');
    const pencil = claudeSnap.mcps.find((m) => m.name === 'pencil');
    assert.ok(pencil);
    assert.equal(pencil.toolCount, 2);
    assert.equal(pencil.estimatedTokens, null, 'Claude SDK MCP must NOT fabricate per-tool token estimates');
    assert.equal(claudeSnap.mcps.some((m) => m.name === 'failed-one'), false);
    assert.equal(claudeSnap.hasUnestimatedItems, true);

    // 3. Codex turn records the ACTUAL built-in HTTP MCPs mounted by codex/runtime.ts (NOT an empty list)
    const codexSnap = recordCodexTurnMounts('sess-codex', {
      codexMcpServerNames: ['codepilot_tasks', 'codepilot_memory'],
    });
    assert.equal(codexSnap.runtimeId, 'codex_runtime');
    assert.deepEqual(
      codexSnap.mcps.map((m) => m.name).sort(),
      ['codepilot_memory', 'codepilot_tasks'],
    );
    assert.ok(codexSnap.mcps.every((m) => m.estimatedTokens === null));

    // 4. Persisted to SQLite settings so cold restart (memory clear) still restores real turn mounts
    clearRecordedTurnMountedExtensions(undefined, { memoryOnly: true });
    const hydrated = getRecordedTurnMountedExtensions('sess-codex');
    assert.ok(hydrated);
    assert.equal(hydrated.runtimeId, 'codex_runtime');
    assert.deepEqual(
      hydrated.mcps.map((m) => m.name).sort(),
      ['codepilot_memory', 'codepilot_tasks'],
    );
  });

  it('localizes MCP status pills and guards disabled MCPs against stale live status', () => {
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
    assert.match(listSrc, /isDisabled\s*\?\s*getLocalizedMcpStatusPill\('disabled'/);
  });
});
