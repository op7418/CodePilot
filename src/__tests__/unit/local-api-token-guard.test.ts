import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  consumeLocalApiTokenEnvironment,
  isLocalApiTokenRequired,
  LOCAL_API_TOKEN_FILE_ENV,
  LOCAL_API_TOKEN_HEADER,
  LOCAL_API_TOKEN_REQUIRE_ENV,
  resetLocalApiTokenForTesting,
  setLocalApiTokenForTesting,
  stripLocalApiTokenEnv,
  verifyLocalApiToken,
} from '@/lib/local-api-token';
import {
  validatePrivilegedLocalMutation,
  validateProxyApiRequest,
} from '@/lib/local-request-guard';
import {
  buildMainLocalApiAuthHeaders,
  isAppSelfOriginUrl,
  shouldInjectMainWindowApiToken,
} from '../../../electron/local-api-token-policy';
import { buildShellLaunch } from '@/lib/tools/bash';
import { buildStdioTransportEnv } from '@/lib/mcp-connection-manager';

describe('local API token + proxy guard (3.1)', () => {
  const savedRequire = process.env[LOCAL_API_TOKEN_REQUIRE_ENV];
  const savedFile = process.env[LOCAL_API_TOKEN_FILE_ENV];

  beforeEach(() => {
    resetLocalApiTokenForTesting();
    delete process.env[LOCAL_API_TOKEN_REQUIRE_ENV];
    delete process.env[LOCAL_API_TOKEN_FILE_ENV];
  });

  afterEach(() => {
    resetLocalApiTokenForTesting();
    if (savedRequire === undefined) delete process.env[LOCAL_API_TOKEN_REQUIRE_ENV];
    else process.env[LOCAL_API_TOKEN_REQUIRE_ENV] = savedRequire;
    if (savedFile === undefined) delete process.env[LOCAL_API_TOKEN_FILE_ENV];
    else process.env[LOCAL_API_TOKEN_FILE_ENV] = savedFile;
  });

  it('consumes 0600 token file into globalThis, unlinks file, deletes file-path env, keeps require flag', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-token-test-'));
    const tokenFile = path.join(tmpDir, 'api-token');
    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(tokenFile, token, { mode: 0o600 });

    const env: Record<string, string | undefined> = {
      [LOCAL_API_TOKEN_REQUIRE_ENV]: '1',
      [LOCAL_API_TOKEN_FILE_ENV]: tokenFile,
    };

    const res = consumeLocalApiTokenEnvironment(env);
    assert.deepEqual(res, { required: true, loaded: true });
    assert.equal(fs.existsSync(tokenFile), false, 'token file must be unlinked immediately');
    assert.equal(env[LOCAL_API_TOKEN_FILE_ENV], undefined, 'file-path env var must be deleted');
    assert.equal(env[LOCAL_API_TOKEN_REQUIRE_ENV], '1', 'require flag must stay in env for fail-closed');
    assert.equal(isLocalApiTokenRequired(env), true);
    assert.equal(verifyLocalApiToken(token, env), true);
    assert.equal(verifyLocalApiToken('0'.repeat(64), env), false);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('fails closed (403) on ALL non-exempt /api/* routes (including GET and side-paths) when required=1 and token missing/wrong/unloaded', () => {
    const env: Record<string, string | undefined> = { [LOCAL_API_TOKEN_REQUIRE_ENV]: '1' };
    const routes: Array<[string, string]> = [
      ['GET', '/api/health'],
      ['GET', '/api/settings/app'],
      ['PUT', '/api/settings/app'],
      ['POST', '/api/chat'],
      ['PATCH', '/api/chat/sessions/s1'],
      ['POST', '/api/providers'],
      ['POST', '/api/files/write'],
      ['PUT', '/api/plugins/mcp'],
      ['POST', '/api/plugins/mcp/toggle'],
      ['POST', '/api/cli-tools/custom'],
      ['PUT', '/api/settings/workspace'],
      ['GET', '/api/files/html-preview/home/index.html'],
    ];

    // Case 1: required=1, token never loaded (simulates missing globalThis state)
    for (const [method, p] of routes) {
      const req = new Request(`http://127.0.0.1:47823${p}`, {
        method,
        headers: {
          host: '127.0.0.1:47823',
          origin: 'http://127.0.0.1:47823',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
      });
      const err = validateProxyApiRequest(req, env);
      assert.equal(err?.status, 403, `${method} ${p} must fail closed when token unloaded`);
    }

    // Case 2: required=1, token loaded, missing or wrong header (simulates #692 same-origin SVG)
    const token = crypto.randomBytes(32).toString('hex');
    setLocalApiTokenForTesting(token);
    for (const [method, p] of routes) {
      const missingReq = new Request(`http://127.0.0.1:47823${p}`, {
        method,
        headers: {
          host: '127.0.0.1:47823',
          origin: 'http://127.0.0.1:47823',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
      });
      assert.equal(validateProxyApiRequest(missingReq, env)?.status, 403, `${method} ${p} must reject missing token`);

      const wrongReq = new Request(`http://127.0.0.1:47823${p}`, {
        method,
        headers: {
          host: '127.0.0.1:47823',
          [LOCAL_API_TOKEN_HEADER]: 'f'.repeat(64),
        },
      });
      assert.equal(validateProxyApiRequest(wrongReq, env)?.status, 403, `${method} ${p} must reject wrong token`);

      const okReq = new Request(`http://127.0.0.1:47823${p}`, {
        method,
        headers: {
          host: '127.0.0.1:47823',
          origin: 'http://127.0.0.1:47823',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          [LOCAL_API_TOKEN_HEADER]: token,
        },
      });
      assert.equal(validateProxyApiRequest(okReq, env), null, `${method} ${p} must accept valid token`);
    }
  });

  it('blocks DNS rebinding Host headers even with valid token', () => {
    const token = crypto.randomBytes(32).toString('hex');
    setLocalApiTokenForTesting(token);
    const req = new Request('http://127.0.0.1:47823/api/plugins/mcp', {
      method: 'PUT',
      headers: {
        host: '7f000002.7f000001.rbndr.us:47823',
        [LOCAL_API_TOKEN_HEADER]: token,
      },
    });
    assert.equal(validateProxyApiRequest(req, { [LOCAL_API_TOKEN_REQUIRE_ENV]: '1' })?.status, 403);
  });

  it('allows the 3 external-subprocess exempt routes without token ONLY when no Origin or Sec-Fetch-Site header is present', () => {
    const env: Record<string, string | undefined> = { [LOCAL_API_TOKEN_REQUIRE_ENV]: '1' };
    setLocalApiTokenForTesting(crypto.randomBytes(32).toString('hex'));

    const exemptPaths = [
      '/api/codex/proxy/v1/responses',
      '/api/codex/mcp/codepilot-memory',
      '/api/tokendance/gateway/v1/messages',
    ];
    for (const p of exemptPaths) {
      const cliReq = new Request(`http://127.0.0.1:47823${p}`, {
        method: 'POST',
        headers: { host: '127.0.0.1:47823', 'content-type': 'application/json' },
      });
      assert.equal(validateProxyApiRequest(cliReq, env), null, `CLI call to ${p} should pass`);

      const browserOriginReq = new Request(`http://127.0.0.1:47823${p}`, {
        method: 'POST',
        headers: { host: '127.0.0.1:47823', origin: 'http://127.0.0.1:47823' },
      });
      assert.equal(validateProxyApiRequest(browserOriginReq, env)?.status, 403, `Origin on ${p} must be blocked`);

      const browserFetchSiteReq = new Request(`http://127.0.0.1:47823${p}`, {
        method: 'POST',
        headers: { host: '127.0.0.1:47823', 'sec-fetch-site': 'same-origin' },
      });
      assert.equal(validateProxyApiRequest(browserFetchSiteReq, env)?.status, 403, `Sec-Fetch-Site on ${p} must be blocked`);
    }
  });

  it('rejects text/plain simple POST on privileged mutation routes', () => {
    const req = new Request('http://127.0.0.1:3000/api/cli-tools/custom', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        'content-type': 'text/plain;charset=UTF-8',
      },
    });
    assert.equal(validatePrivilegedLocalMutation(req)?.status, 415);
  });

  it('strips CODEPILOT_API_TOKEN* from Bash subprocess env', () => {
    const stripped = stripLocalApiTokenEnv({
      PATH: '/usr/bin',
      CODEPILOT_API_TOKEN: 'secret',
      CODEPILOT_API_TOKEN_FILE: '/tmp/secret',
      CODEPILOT_REQUIRE_API_TOKEN: '1',
    });
    assert.equal(stripped.CODEPILOT_API_TOKEN, undefined);
    assert.equal(stripped.CODEPILOT_API_TOKEN_FILE, undefined);
    assert.equal(stripped.CODEPILOT_REQUIRE_API_TOKEN, '1');

    const launch = buildShellLaunch('echo hi', {
      platform: 'darwin',
      env: { NODE_ENV: 'test', PATH: '/usr/bin', CODEPILOT_API_TOKEN_FILE: '/tmp/leak' },
    });
    assert.equal(launch.env.CODEPILOT_API_TOKEN_FILE, undefined);
  });

  it('stdio MCP transport env only forwards explicit config.env (never leaks process.env secrets)', () => {
    const prevSecret = process.env.CODEPILOT_TEST_SECRET_SHOULD_NOT_LEAK;
    process.env.CODEPILOT_TEST_SECRET_SHOULD_NOT_LEAK = 'top-secret-key';
    try {
      assert.equal(buildStdioTransportEnv(undefined), undefined);
      const env = buildStdioTransportEnv({
        CUSTOM_FLAG: 'yes',
        CODEPILOT_API_TOKEN: 'must-strip',
        CODEPILOT_API_TOKEN_FILE: '/tmp/must-strip',
      });
      assert.equal(env?.CODEPILOT_TEST_SECRET_SHOULD_NOT_LEAK, undefined);
      assert.deepEqual(env, { CUSTOM_FLAG: 'yes' });
    } finally {
      if (prevSecret === undefined) delete process.env.CODEPILOT_TEST_SECRET_SHOULD_NOT_LEAK;
      else process.env.CODEPILOT_TEST_SECRET_SHOULD_NOT_LEAK = prevSecret;
    }
  });

  it('enforces Electron Main webRequest Rule A / Rule B token injection and self-origin blocking', () => {
    const base = {
      serverPort: 47823,
      mainWebContentsId: 10,
      requestWebContentsId: 10,
      mainFrameRoutingId: 1,
      requestFrameRoutingId: 1,
      requestFrameOrigin: 'http://127.0.0.1:47823',
    };

    // Rule A: main frame + exact app origin -> /api/*
    assert.equal(
      shouldInjectMainWindowApiToken({ ...base, method: 'POST', requestUrl: 'http://127.0.0.1:47823/api/plugins/mcp' }),
      true,
    );
    // Rule A negative: non-/api path
    assert.equal(
      shouldInjectMainWindowApiToken({ ...base, method: 'GET', requestUrl: 'http://127.0.0.1:47823/chat' }),
      false,
    );
    // Rule A negative: sub-iframe calling /api/plugins/mcp or /api/settings/app
    assert.equal(
      shouldInjectMainWindowApiToken({
        ...base,
        requestFrameRoutingId: 99,
        requestFrameOrigin: 'null',
        method: 'GET',
        requestUrl: 'http://127.0.0.1:47823/api/settings/app',
      }),
      false,
    );
    // Rule A negative: different webContents (<webview> guest)
    assert.equal(
      shouldInjectMainWindowApiToken({
        ...base,
        requestWebContentsId: 20,
        method: 'GET',
        requestUrl: 'http://127.0.0.1:47823/api/health',
      }),
      false,
    );
    // Rule A negative: cross-origin target
    assert.equal(
      shouldInjectMainWindowApiToken({
        ...base,
        method: 'GET',
        requestUrl: 'https://evil.example/api/steal',
      }),
      false,
    );

    // Rule B: sandboxed HTML preview iframe -> GET/HEAD /api/files/html-preview/*
    assert.equal(
      shouldInjectMainWindowApiToken({
        ...base,
        requestFrameRoutingId: 99,
        requestFrameOrigin: 'null',
        method: 'GET',
        requestUrl: 'http://127.0.0.1:47823/api/files/html-preview/ws.abc/style.css',
      }),
      true,
    );
    // Rule B negative: POST to html-preview
    assert.equal(
      shouldInjectMainWindowApiToken({
        ...base,
        requestFrameRoutingId: 99,
        requestFrameOrigin: 'null',
        method: 'POST',
        requestUrl: 'http://127.0.0.1:47823/api/files/html-preview/ws.abc/index.html',
      }),
      false,
    );

    // Main internal helper only attaches token to exact 127.0.0.1:serverPort
    assert.deepEqual(
      buildMainLocalApiAuthHeaders('http://127.0.0.1:47823/api/health', 47823, 'tok123'),
      { 'X-CodePilot-App-Token': 'tok123' },
    );
    assert.deepEqual(
      buildMainLocalApiAuthHeaders('https://example.com/api/health', 47823, 'tok123'),
      {},
    );

    // Self-origin blocking for setWindowOpenHandler (#692)
    assert.equal(isAppSelfOriginUrl('http://127.0.0.1:47823/api/uploads?path=a.svg', 47823), true);
    assert.equal(isAppSelfOriginUrl('http://localhost:47823/api/files/raw?path=a.html', 47823), true);
    assert.equal(isAppSelfOriginUrl('http://[::1]:47823/api/uploads?path=a.svg', 47823), true);
    assert.equal(isAppSelfOriginUrl('https://github.com/op7418/CodePilot', 47823), false);
    assert.equal(isAppSelfOriginUrl('http://127.0.0.1:3001/other-app', 47823), false);
  });
});
