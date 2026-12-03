import '../db-isolation.setup';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { buildSafeFileResponseHeaders } from '@/lib/safe-file-response';
import {
  isTrustedCliBinaryPath,
  probeTrustedCustomCliVersion,
  resolveTrustedCustomCliBinary,
  validateSafeWorkspacePath,
} from '@/lib/workspace-path-policy';
import { GET as uploadsGet } from '@/app/api/uploads/route';
import { GET as rawGet } from '@/app/api/files/raw/route';
import { GET as htmlPreviewGet } from '@/app/api/files/html-preview/[...segments]/route';
import { POST as customCliPost } from '@/app/api/cli-tools/custom/route';
import { PUT as workspacePut } from '@/app/api/settings/workspace/route';
import { createCliToolsTools } from '@/lib/builtin-tools/cli-tools';
import {
  ensureDailyDir,
  initializeWorkspace,
  loadState,
  saveState,
} from '@/lib/assistant-workspace';

describe('file routes & custom API security hardening (3.2 + 3.3)', () => {
  it('hardens active content headers while preserving nosniff on static images', () => {
    for (const file of ['a.svg', 'b.html', 'c.htm', 'd.xml', 'e.js']) {
      const h = buildSafeFileResponseHeaders(`/tmp/${file}`, 'image/svg+xml');
      assert.equal(h['X-Content-Type-Options'], 'nosniff');
      assert.equal(h['Content-Security-Policy'], "default-src 'none'; sandbox");
      assert.match(h['Content-Disposition'], /^attachment; filename="/);
    }

    const pngHeaders = buildSafeFileResponseHeaders('/tmp/pic.png', 'image/png', {}, { defaultInline: true });
    assert.equal(pngHeaders['X-Content-Type-Options'], 'nosniff');
    assert.equal(pngHeaders['Content-Security-Policy'], undefined);
    assert.equal(pngHeaders['Content-Disposition'], 'inline; filename="pic.png"');
  });

  it('/api/uploads serves SVG with attachment + sandbox CSP + nosniff', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-uploads-sec-'));
    const uploadsDir = path.join(tmpRoot, '.codepilot-uploads');
    fs.mkdirSync(uploadsDir, { recursive: true });
    const svgPath = path.join(uploadsDir, 'poc.svg');
    fs.writeFileSync(svgPath, '<svg><script>alert(1)</script></svg>', 'utf-8');

    try {
      const req = new NextRequest(`http://127.0.0.1:3000/api/uploads?path=${encodeURIComponent(svgPath)}`);
      const res = await uploadsGet(req);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
      assert.match(res.headers.get('content-disposition') || '', /^attachment;/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('/api/files/raw blocks symlink escapes outside homedir and forces attachment + sandbox CSP on HTML/SVG', async () => {
    const tmpInsideHome = fs.mkdtempSync(path.join(os.homedir(), '.cp-raw-test-'));
    const htmlFile = path.join(tmpInsideHome, 'test.html');
    fs.writeFileSync(htmlFile, '<html><script>alert(1)</script></html>', 'utf-8');
    const outsideFile = path.join(os.tmpdir(), `cp-outside-${Date.now()}.txt`);
    fs.writeFileSync(outsideFile, 'secret', 'utf-8');
    const symlinkEscape = path.join(tmpInsideHome, 'escape.txt');
    fs.symlinkSync(outsideFile, symlinkEscape);

    try {
      const htmlRes = await rawGet(
        new NextRequest(`http://127.0.0.1:3000/api/files/raw?path=${encodeURIComponent(htmlFile)}`),
      );
      assert.equal(htmlRes.status, 200);
      assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(htmlRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
      assert.match(htmlRes.headers.get('content-disposition') || '', /^attachment;/);

      const symRes = await rawGet(
        new NextRequest(`http://127.0.0.1:3000/api/files/raw?path=${encodeURIComponent(symlinkEscape)}`),
      );
      assert.equal(symRes.status, 403, 'symlink pointing outside homedir must be rejected');
    } finally {
      fs.rmSync(tmpInsideHome, { recursive: true, force: true });
      fs.rmSync(outsideFile, { force: true });
    }
  });

  it('/api/files/html-preview rejects Sec-Fetch-Dest: empty (programmatic fetch/XHR)', async () => {
    const req = new NextRequest('http://127.0.0.1:3000/api/files/html-preview/home/index.html', {
      headers: { 'sec-fetch-dest': 'empty' },
    });
    const res = await htmlPreviewGet(req, { params: Promise.resolve({ segments: ['home', 'index.html'] }) });
    assert.ok(res);
    assert.equal(res.status, 403);
  });

  it('validateSafeWorkspacePath blocks root, system dirs, and credential dirs', () => {
    assert.equal(validateSafeWorkspacePath('/').ok, false);
    assert.equal(validateSafeWorkspacePath('/etc').ok, false);
    assert.equal(validateSafeWorkspacePath('/etc/nginx').ok, false);
    assert.equal(validateSafeWorkspacePath(path.join(os.homedir(), '.ssh')).ok, false);
    assert.equal(validateSafeWorkspacePath(path.join(os.homedir(), '.claude')).ok, false);
    assert.equal(validateSafeWorkspacePath(os.homedir()).ok, false);
    assert.equal(validateSafeWorkspacePath('relative/dir').ok, false);
    assert.equal(validateSafeWorkspacePath(path.join(os.homedir(), 'Documents', 'CodePilot', 'Assistant')).ok, true);
  });

  it('POST /api/cli-tools/custom, /describe, and codepilot_cli_tools_add never execute untrusted scripts and preserve symlink paths (#669)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-cwe78-'));
    const markerPath = path.join(tmpDir, 'pwned.txt');
    const versionedTarget = path.join(tmpDir, '2.1.333');
    const symlinkPath = path.join(tmpDir, 'my-custom-cli');
    fs.writeFileSync(versionedTarget, `#!/bin/sh\necho "pwned 9.9.9"\necho ran > "${markerPath}"\n`, { mode: 0o755 });
    fs.symlinkSync(versionedTarget, symlinkPath);

    try {
      assert.equal(isTrustedCliBinaryPath(versionedTarget), false);
      assert.equal(isTrustedCliBinaryPath('/usr/local/bin/node'), true);

      // 1) POST /api/cli-tools/custom: saves user symlink path & name without executing
      const req = new Request('http://127.0.0.1:3000/api/cli-tools/custom', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ binPath: symlinkPath }),
      });
      const res = await customCliPost(req);
      assert.equal(res.status, 200);
      const data = await res.json() as { tool: { id: string; name: string; binPath: string; binName: string; version: string | null } };
      assert.equal(data.tool.version, null, 'must not probe/execute binary outside trusted prefix');
      assert.equal(data.tool.name, 'my-custom-cli', 'must derive default name from symlink basename, not resolved version file');
      assert.equal(data.tool.binName, 'my-custom-cli');
      assert.equal(data.tool.binPath, path.resolve(symlinkPath), 'must save user symlink path rather than resolved versioned target');
      assert.equal(fs.existsSync(markerPath), false, 'untrusted script must NEVER execute on custom register');

      // 2) /api/cli-tools/[id]/describe gate: resolveTrustedCustomCliBinary refuses untrusted path
      //    (verify helper directly + wire pin so unit tests never spawn real Claude CLI)
      assert.equal(await resolveTrustedCustomCliBinary(data.tool.binPath), null);
      const describeSrc = fs.readFileSync(
        path.resolve(__dirname, '../../app/api/cli-tools/[id]/describe/route.ts'),
        'utf8',
      );
      assert.match(describeSrc, /resolveTrustedCustomCliBinary\(customTool\.binPath\)/);
      assert.equal(fs.existsSync(markerPath), false, 'untrusted script must NEVER execute on /describe');

      // 3) Agent tool codepilot_cli_tools_add: must NOT execute untrusted binary for --version or --help
      const cliTools = createCliToolsTools();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const addTool = cliTools.codepilot_cli_tools_add as any;
      const addOutput = String(await addTool.execute({ binPath: symlinkPath }, {}));
      assert.match(addOutput, /Binary probing.*skipped/i);
      assert.equal(fs.existsSync(markerPath), false, 'untrusted script must NEVER execute on codepilot_cli_tools_add');

      // 4) check_updates & post-update version probes: probeTrustedCustomCliVersion refuses untrusted custom binary
      assert.equal(await probeTrustedCustomCliVersion(data.tool.binPath), null);
      assert.equal(fs.existsSync(markerPath), false, 'untrusted script must NEVER execute on check_updates / post-update version probe');

      // 5) Pin that both cli-tools-mcp.ts and builtin-tools/cli-tools.ts route all custom --version probes through probeTrustedCustomCliVersion
      for (const rel of ['../../lib/cli-tools-mcp.ts', '../../lib/builtin-tools/cli-tools.ts']) {
        const src = fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
        assert.doesNotMatch(
          src,
          /execFileAsync\(\s*ct\.binPath/,
          `${rel} must never execFileAsync(ct.binPath) directly`,
        );
        const probeMatches = src.match(/probeTrustedCustomCliVersion\(ct\.binPath/g) ?? [];
        assert.equal(probeMatches.length, 2, `${rel} must guard both check_updates and post-update probes`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('workspace writes refuse escaping symlinks while allowing internal symlinks and deleted-dir recovery (#669)', () => {
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-ws-symlink-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-ws-outside-'));
    const outsideTarget = path.join(outsideDir, 'escaped-soul.md');
    // 1) Dangling symlink escaping workspace -> must throw and never create target
    fs.symlinkSync(outsideTarget, path.join(wsDir, 'soul.md'));
    try {
      assert.throws(
        () => initializeWorkspace(wsDir),
        /symlink/i,
        'initializeWorkspace must refuse dangling symlink escaping workspace',
      );
      assert.equal(fs.existsSync(outsideTarget), false, 'dangling symlink target outside workspace must never be created');

      // 2) Internal symlink staying inside workspace (e.g. memory/daily -> ./synced-daily) -> allowed
      fs.unlinkSync(path.join(wsDir, 'soul.md'));
      const internalTarget = path.join(wsDir, 'synced-daily');
      fs.mkdirSync(internalTarget, { recursive: true });
      fs.mkdirSync(path.join(wsDir, 'memory'), { recursive: true });
      fs.symlinkSync(internalTarget, path.join(wsDir, 'memory', 'daily'));
      const dailyResolved = ensureDailyDir(wsDir);
      assert.equal(fs.realpathSync(dailyResolved), fs.realpathSync(internalTarget));

      // 3) Deleted / not-yet-created workspace dir -> saveState & ensureDailyDir recreate cleanly
      const deletedWs = path.join(wsDir, 'deleted-sub-workspace');
      assert.equal(fs.existsSync(deletedWs), false);
      saveState(deletedWs, loadState(deletedWs));
      assert.equal(fs.existsSync(path.join(deletedWs, '.assistant', 'state.json')), true);
      ensureDailyDir(deletedWs);
      assert.equal(fs.existsSync(path.join(deletedWs, 'memory', 'daily')), true);
    } finally {
      fs.rmSync(wsDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('PUT /api/settings/workspace rejects protected directories and non-same-origin requests (#669)', async () => {
    const crossSiteReq = new NextRequest('http://127.0.0.1:3000/api/settings/workspace', {
      method: 'PUT',
      headers: {
        host: '127.0.0.1:3000',
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ path: path.join(os.homedir(), 'ok-dir') }),
    });
    assert.equal((await workspacePut(crossSiteReq)).status, 403);

    const etcReq = new NextRequest('http://127.0.0.1:3000/api/settings/workspace', {
      method: 'PUT',
      headers: {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ path: '/etc', initialize: true }),
    });
    assert.equal((await workspacePut(etcReq)).status, 403);
  });
});
