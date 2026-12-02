/**
 * Phase 1 unit tests for `agy` binary discovery, argument allowlist, recovery
 * safe-mode gating, dual-process lifecycle, idle shutdown, and Electron
 * descendant lifecycle contract.
 *
 * Never spawns a real `agy` binary.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {
  ANTIGRAVITY_ALLOWED_ARGS,
  getAntigravityAcpArgs,
} from '@/lib/antigravity/args';
import {
  buildAntigravityLaunch,
  collectAntigravityCandidatePaths,
  findAntigravityBinary,
  probeAntigravityVersion,
  resetAntigravityBinaryCacheForTests,
} from '@/lib/antigravity/binary-discovery';
import {
  AntigravityProcessManager,
  buildAntigravityAcpEnv,
  readCodePilotVersion,
  type AntigravityProcessSpawnRequest,
} from '@/lib/antigravity/process-manager';
import {
  AntigravityProtocolVersionError,
  type AntigravityAcpTransport,
} from '@/lib/antigravity/acp-client';
import { ANTIGRAVITY_UNSUPPORTED_VERSION_MESSAGE } from '@/lib/antigravity/types';
import { parseServerDescendantLifecycleMessage } from '@/lib/server-lifecycle-contract';

function createFakeAcpTransport(options: {
  initResult?: Record<string, unknown>;
  onClose?: () => void;
} = {}) {
  let messageHandler: ((line: string) => void) | null = null;
  const closeHandlers = new Set<(reason?: Error) => void>();
  let closed = false;
  let closeCalled = 0;
  const sent: Record<string, unknown>[] = [];
  const initResult = options.initResult ?? {
    protocolVersion: 1,
    agentInfo: { name: 'Antigravity ACP Server', version: '1.5.21' },
    agentCapabilities: { loadSession: true },
  };

  const transport: AntigravityAcpTransport = {
    send(raw: string) {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      sent.push(msg);
      if (msg.method === 'initialize') {
        queueMicrotask(() => {
          if (!closed && messageHandler) {
            messageHandler(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: initResult }));
          }
        });
      } else if (msg.method === 'session/new') {
        queueMicrotask(() => {
          if (!closed && messageHandler) {
            messageHandler(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: `sess-${String(msg.id)}` },
              }),
            );
          }
        });
      }
    },
    onMessage(handler) {
      messageHandler = handler;
      return () => {
        if (messageHandler === handler) messageHandler = null;
      };
    },
    onClose(handler) {
      if (closed) {
        handler(new Error('already closed'));
        return () => { /* noop */ };
      }
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    async close() {
      closeCalled += 1;
      closed = true;
      messageHandler = null;
      options.onClose?.();
    },
  };

  return {
    transport,
    sent,
    get closeCalled() {
      return closeCalled;
    },
    emitServerMessage(frame: Record<string, unknown>) {
      if (!closed && messageHandler) messageHandler(JSON.stringify(frame));
    },
    crash(reason = new Error('simulated crash')) {
      if (closed) return;
      closed = true;
      for (const h of [...closeHandlers]) h(reason);
    },
  };
}

describe('Antigravity binary discovery and args allowlist', () => {
  let savedDisabled: string | undefined;
  let savedBin: string | undefined;

  beforeEach(() => {
    savedDisabled = process.env.ANTIGRAVITY_DISABLED;
    savedBin = process.env.ANTIGRAVITY_BIN;
    resetAntigravityBinaryCacheForTests();
  });

  afterEach(() => {
    if (savedDisabled === undefined) delete process.env.ANTIGRAVITY_DISABLED;
    else process.env.ANTIGRAVITY_DISABLED = savedDisabled;
    if (savedBin === undefined) delete process.env.ANTIGRAVITY_BIN;
    else process.env.ANTIGRAVITY_BIN = savedBin;
    resetAntigravityBinaryCacheForTests();
  });

  it('ANTIGRAVITY_DISABLED=1 beats ANTIGRAVITY_BIN and skips version probing', () => {
    const found = findAntigravityBinary({
      env: { ANTIGRAVITY_DISABLED: '1', ANTIGRAVITY_BIN: __filename },
      exists: () => true,
    });
    assert.equal(found, null);

    const version = probeAntigravityVersion(__filename, {
      env: { ANTIGRAVITY_DISABLED: '1' },
    });
    assert.equal(version, null);
  });

  it('ANTIGRAVITY_BIN wins when file exists and falls through when missing', () => {
    const found = findAntigravityBinary({
      env: { ANTIGRAVITY_BIN: __filename },
      pathValue: '',
      exists: (p) => p === __filename,
    });
    assert.equal(found, __filename);

    const fallback = findAntigravityBinary({
      env: { ANTIGRAVITY_BIN: '/does/not/exist/agy' },
      platform: 'darwin',
      pathValue: '/Users/test/.local/bin:/usr/local/bin',
      exists: (p) => p === '/Users/test/.local/bin/agy',
    });
    assert.equal(fallback, '/Users/test/.local/bin/agy');
  });

  it('collects candidates across PATH on POSIX and Windows', () => {
    const posix = collectAntigravityCandidatePaths({
      platform: 'darwin',
      pathValue: '/opt/custom/bin:/Users/test/.local/bin:/opt/custom/bin',
      exists: (p) => p === '/Users/test/.local/bin/agy',
    });
    assert.deepEqual(posix, ['/Users/test/.local/bin/agy']);

    const win = collectAntigravityCandidatePaths({
      platform: 'win32',
      pathValue: 'C:\\Tools;C:\\Users\\Me\\.local\\bin',
      exists: (p) => p === 'C:\\Users\\Me\\.local\\bin\\agy.cmd',
    });
    assert.deepEqual(win, ['C:\\Users\\Me\\.local\\bin\\agy.cmd']);

    const directLaunch = buildAntigravityLaunch('/Users/test/.local/bin/agy', ANTIGRAVITY_ALLOWED_ARGS.acpPlain, 'darwin');
    assert.deepEqual(directLaunch, { command: '/Users/test/.local/bin/agy', args: ['acp'] });

    const cmdLaunch = buildAntigravityLaunch(
      'C:\\Program Files\\agy\\agy.cmd',
      ANTIGRAVITY_ALLOWED_ARGS.acpPlain,
      'win32',
      'C:\\Windows\\System32\\cmd.exe',
    );
    assert.equal(cmdLaunch.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(cmdLaunch.windowsVerbatimArguments, true);
    assert.equal(cmdLaunch.args[0], '/d');
  });

  it('Phase 6b: discovers Windows default %LOCALAPPDATA%\\agy\\bin\\agy.exe with ANTIGRAVITY_BIN > PATH > default priority and direct .exe launch', () => {
    const localAppData = 'C:\\Users\\Alice\\AppData\\Local';
    const defaultExe = 'C:\\Users\\Alice\\AppData\\Local\\agy\\bin\\agy.exe';
    const pathExe = 'C:\\Tools\\bin\\agy.exe';
    const envOverrideExe = 'D:\\Custom\\agy.exe';

    // 1. Only in Windows default install directory (%LOCALAPPDATA%\agy\bin\agy.exe)
    const fromDefault = findAntigravityBinary({
      platform: 'win32',
      env: { LOCALAPPDATA: localAppData },
      pathValue: 'C:\\Windows\\System32;C:\\Tools\\bin',
      exists: (p) => p === defaultExe,
    });
    assert.equal(fromDefault, defaultExe);

    // 2. Present in BOTH PATH and default dir → PATH takes priority
    const fromPath = findAntigravityBinary({
      platform: 'win32',
      env: { LOCALAPPDATA: localAppData },
      pathValue: 'C:\\Windows\\System32;C:\\Tools\\bin',
      exists: (p) => p === pathExe || p === defaultExe,
    });
    assert.equal(fromPath, pathExe);

    // 3. ANTIGRAVITY_BIN set alongside PATH and default dir → ANTIGRAVITY_BIN wins
    const fromEnv = findAntigravityBinary({
      platform: 'win32',
      env: { LOCALAPPDATA: localAppData, ANTIGRAVITY_BIN: envOverrideExe },
      pathValue: 'C:\\Tools\\bin',
      exists: (p) => p === envOverrideExe || p === pathExe || p === defaultExe,
    });
    assert.equal(fromEnv, envOverrideExe);

    // 4. Native Windows `.exe` launches directly (never via cmd.exe)
    const exeLaunch = buildAntigravityLaunch(
      defaultExe,
      ANTIGRAVITY_ALLOWED_ARGS.acpPlain,
      'win32',
      'C:\\Windows\\System32\\cmd.exe',
    );
    assert.deepEqual(exeLaunch, {
      command: defaultExe,
      args: ['acp'],
    });
    assert.equal(exeLaunch.windowsVerbatimArguments, undefined);
  });

  it('exposes the exact compliance allowlist for agy invocations', () => {
    assert.deepEqual(getAntigravityAcpArgs('plain'), ['acp']);
    assert.deepEqual(getAntigravityAcpArgs('skip_permissions'), [
      'acp',
      '--dangerously-skip-permissions',
    ]);
    assert.deepEqual(ANTIGRAVITY_ALLOWED_ARGS.version, ['--version']);
    assert.deepEqual(ANTIGRAVITY_ALLOWED_ARGS.models, ['models']);
    assert.deepEqual(ANTIGRAVITY_ALLOWED_ARGS.usage, ['-p', '/usage', '--output-format', 'json']);
  });
});

describe('AntigravityProcessManager — dual-process lifecycle and gates', () => {
  it('spawns lazily, deduplicates concurrent calls, and caps at 2 distinct profiles', async () => {
    const spawned: AntigravityProcessSpawnRequest[] = [];
    const manager = new AntigravityProcessManager({
      idleTimeoutMs: 0,
      findBinary: () => '/Users/test/.local/bin/agy',
      probeVersion: () => '1.5.21',
      isSafeMode: () => false,
      readClientVersion: async () => '0.69.0',
      createTransport: (req) => {
        spawned.push(req);
        return createFakeAcpTransport().transport;
      },
    });

    assert.equal(manager.activeProfileCount, 0);

    // Concurrent calls for `plain` spawn only once.
    const [p1, p2] = await Promise.all([
      manager.getClient('plain'),
      manager.getClient('plain'),
    ]);
    assert.equal(p1, p2);
    assert.equal(spawned.length, 1);
    assert.deepEqual(spawned[0].args, ANTIGRAVITY_ALLOWED_ARGS.acpPlain);

    // Requesting `skip_permissions` spawns the second dedicated process.
    const full = await manager.getClient('skip_permissions');
    assert.notEqual(full.client, p1.client);
    assert.equal(manager.activeProfileCount, 2);
    assert.equal(spawned.length, 2);
    assert.deepEqual(spawned[1].args, ANTIGRAVITY_ALLOWED_ARGS.acpSkipPermissions);

    // Subsequent calls reuse existing processes.
    assert.equal(await manager.getClient('plain'), p1);
    assert.equal(await manager.getClient('skip_permissions'), full);
    assert.equal(spawned.length, 2);

    await manager.disposeAll();
    assert.equal(manager.activeProfileCount, 0);
  });

  it('blocks spawn in recovery safe mode (fail closed)', async () => {
    let spawnCount = 0;
    const manager = new AntigravityProcessManager({
      findBinary: () => '/Users/test/.local/bin/agy',
      isSafeMode: () => true,
      createTransport: () => {
        spawnCount += 1;
        return createFakeAcpTransport().transport;
      },
    });

    await assert.rejects(manager.getClient('plain'), /recovery safe mode/i);
    assert.equal(spawnCount, 0);
    assert.equal(manager.activeProfileCount, 0);
  });

  it('tears down process and reports incompatible_version when protocolVersion is unsupported', async () => {
    const fake = createFakeAcpTransport({
      initResult: {
        protocolVersion: 99,
        agentInfo: { name: 'Antigravity ACP Server', version: '9.0.0' },
      },
    });
    const manager = new AntigravityProcessManager({
      idleTimeoutMs: 0,
      findBinary: () => '/Users/test/.local/bin/agy',
      isSafeMode: () => false,
      readClientVersion: async () => '0.69.0',
      createTransport: () => fake.transport,
    });

    await assert.rejects(manager.getClient('plain'), (err: unknown) => {
      assert.ok(err instanceof AntigravityProtocolVersionError);
      assert.ok(err.message.includes(ANTIGRAVITY_UNSUPPORTED_VERSION_MESSAGE));
      return true;
    });

    assert.equal(fake.closeCalled, 1);
    assert.equal(manager.activeProfileCount, 0);
    const avail = manager.getAvailability();
    assert.equal(avail.kind, 'incompatible_version');
  });

  it('clears crashed profile without affecting the other profile and respawns on next call', async () => {
    const fakes = new Map<string, ReturnType<typeof createFakeAcpTransport>>();
    let spawnCount = 0;
    const manager = new AntigravityProcessManager({
      idleTimeoutMs: 0,
      findBinary: () => '/Users/test/.local/bin/agy',
      isSafeMode: () => false,
      readClientVersion: async () => '0.69.0',
      createTransport: (req) => {
        spawnCount += 1;
        const fake = createFakeAcpTransport();
        fakes.set(`${req.profile}#${spawnCount}`, fake);
        return fake.transport;
      },
    });

    const plain1 = await manager.getClient('plain');
    const full1 = await manager.getClient('skip_permissions');
    assert.equal(manager.activeProfileCount, 2);

    // Crash only the `plain` process.
    fakes.get('plain#1')!.crash(new Error('SIGKILL'));
    assert.equal(manager.hasActiveProcess('plain'), false);
    assert.equal(manager.hasActiveProcess('skip_permissions'), true);

    // Next call to `plain` respawns; `skip_permissions` stays untouched.
    const plain2 = await manager.getClient('plain');
    assert.notEqual(plain2.client, plain1.client);
    assert.equal(await manager.getClient('skip_permissions'), full1);

    await manager.disposeAll();
  });

  it('closes idle process after idleTimeoutMs, but defers while a turn is active', async () => {
    const fake = createFakeAcpTransport();
    const manager = new AntigravityProcessManager({
      idleTimeoutMs: 40,
      findBinary: () => '/Users/test/.local/bin/agy',
      isSafeMode: () => false,
      readClientVersion: async () => '0.69.0',
      createTransport: () => fake.transport,
    });

    const managed = await manager.getClient('plain');
    const session = await managed.client.createSession('/tmp/work');

    // Start a turn that stays in-flight past the idle timeout.
    const turnPromise = managed.client.prompt(session.sessionId, [{ type: 'text', text: 'hi' }]);
    await new Promise((r) => setTimeout(r, 70));

    // Must still be alive because a turn is active!
    assert.equal(manager.hasActiveProcess('plain'), true);
    assert.equal(fake.closeCalled, 0);

    // Complete the turn.
    const promptReq = fake.sent.find((m) => m.method === 'session/prompt');
    assert.ok(promptReq);
    fake.emitServerMessage({
      jsonrpc: '2.0',
      id: promptReq.id,
      result: { stopReason: 'end_turn' },
    });
    await turnPromise;

    // Now that the process is idle, it should close automatically.
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(manager.hasActiveProcess('plain'), false);
    assert.equal(fake.closeCalled, 1);
  });

  it('accepts antigravity-acp in ServerDescendantLifecycleMessage contract', () => {
    const parsed = parseServerDescendantLifecycleMessage({
      channel: 'codepilot:server-lifecycle',
      version: 1,
      generation: 3,
      action: 'register',
      role: 'antigravity-acp',
      pid: 4242,
      startIdentity: 'agy_start_1234',
      executableBasename: path.basename('/Users/test/.local/bin/agy'),
      descendantsVerifiable: false,
    });
    assert.ok(parsed);
    assert.equal(parsed.role, 'antigravity-acp');
    assert.equal(parsed.descendantsVerifiable, false);
  });

  it('readCodePilotVersion resolves NEXT_PUBLIC_APP_VERSION or real package.json and fails closed instead of 0.0.0', async () => {
    assert.equal(
      await readCodePilotVersion({ env: { NEXT_PUBLIC_APP_VERSION: '1.2.3' }, searchDirs: [] }),
      '1.2.3',
    );
    const fromRepo = await readCodePilotVersion({ env: {} });
    assert.match(fromRepo, /^\d+\.\d+\.\d+/);
    assert.notEqual(fromRepo, '0.0.0');

    await assert.rejects(
      readCodePilotVersion({ env: { NEXT_PUBLIC_APP_VERSION: '0.0.0' }, searchDirs: [os.tmpdir()] }),
      /Unable to determine real CodePilot version/,
    );

    // Manager must fail before spawning when version resolution fails.
    let spawned = 0;
    const manager = new AntigravityProcessManager({
      findBinary: () => '/Users/test/.local/bin/agy',
      isSafeMode: () => false,
      readClientVersion: async () => {
        throw new Error('Unable to determine real CodePilot version');
      },
      createTransport: () => {
        spawned += 1;
        return createFakeAcpTransport().transport;
      },
    });
    await assert.rejects(manager.getClient('plain'), /Unable to determine real CodePilot version/);
    assert.equal(spawned, 0);
    assert.equal(manager.activeProfileCount, 0);
  });

  it('buildAntigravityAcpEnv preserves outbound proxy, adds loopback NO_PROXY, and normalizes Windows keys', () => {
    const posixEnv = buildAntigravityAcpEnv(
      { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'internal.local' },
      'darwin',
    );
    assert.equal(posixEnv.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.match(posixEnv.NO_PROXY ?? '', /internal\.local/);
    assert.match(posixEnv.NO_PROXY ?? '', /127\.0\.0\.1/);
    assert.match(posixEnv.no_proxy ?? '', /localhost/);
    assert.ok(posixEnv.PATH && posixEnv.PATH.length > 0);

    const winEnv = buildAntigravityAcpEnv(
      { https_proxy: 'http://proxy.corp:8080', HTTPS_PROXY: 'http://stale:1' },
      'win32',
    );
    assert.equal(winEnv.HTTPS_PROXY, 'http://proxy.corp:8080');
    assert.equal(winEnv.https_proxy, undefined);
    assert.match(winEnv.NO_PROXY ?? '', /127\.0\.0\.1/);
  });

  it('getAvailability skips spawning version probe during recovery safe mode', () => {
    let probed = 0;
    const manager = new AntigravityProcessManager({
      findBinary: () => '/Users/test/.local/bin/agy',
      isSafeMode: () => true,
      probeVersion: () => {
        probed += 1;
        return '1.5.21';
      },
    });
    const avail = manager.getAvailability();
    assert.deepEqual(avail, {
      kind: 'installed_idle',
      binary: '/Users/test/.local/bin/agy',
      version: null,
    });
    assert.equal(probed, 0);
  });
});
