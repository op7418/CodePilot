#!/usr/bin/env node
/**
 * Packaged Electron security & UX smoke test (v0.70.1+).
 *
 * Launches a real packaged Electron binary against isolated temp userData,
 * CLAUDE_GUI_DATA_DIR, and CODEPILOT_CODEX_HOME (never touches the user's real
 * CodePilot SQLite DB or Keychain Safe Storage). Creates a temporary workspace
 * directory under os.homedir() so /api/files/raw home-containment allows it,
 * and cleans up all temp directories in finally.
 *
 * Verifies five end-to-end invariants (with positive controls for every
 * negative assertion):
 *
 *   S1 — External unauthenticated /api/* requests and browser-origin requests
 *        to the 3 subprocess-exempt routes fail closed with HTTP 403.
 *   S2 — Visiting 14 core main-window routes produces zero HTTP 403 responses
 *        (proves Electron Main webRequest Rule A covers all renderer API calls).
 *   S3 — Strict HTML preview iframe returns HTTP 200 with `script-src 'none'`,
 *        renders real DOM text (`HTML PREVIEW OK`), and blocks inline script;
 *        interactive (?interactive=1) preview iframe returns HTTP 200, runs
 *        inline script, and cannot reach /api/settings/app or /api/health;
 *        Electron Main `asset:capture-html-thumbnail` captures a 1280x720 PNG
 *        whose background pixel matches the fixture green `#10b981` (not a
 *        403/blank error page).
 *   S4 — /api/files/raw returns attachment + sandbox CSP + nosniff on SVG,
 *        <img> renders 64x64 cleanly without executing the embedded <script>,
 *        and `window.open()` targeting CodePilot's own origin is denied AND
 *        never calls Electron Main `shell.openExternal` (verified against an
 *        external `https://example.com/` positive control on the same spy).
 *   S5 — Real Native Runtime chat session against a local mock Anthropic SSE
 *        server:
 *        (A) Stop clears the queue, restores queued text into the composer
 *            textarea, and does not auto-send (#665);
 *        (B1 control) Non-hard-check Bash prompt in standard/code mode renders
 *            the real `Allow for Session` / `本次会话允许` button inside
 *            PermissionPrompt;
 *        (B2) Parent delegates to child subagent (mock server asserts a real
 *            subagent request without `Agent` tool arrived); child attempts
 *            sensitive Write to `package.json`; PermissionPrompt displays
 *            `[data-subagent-permission-attribution]`, tool title `Write`, and
 *            `package.json` inside the prompt container, with ZERO
 *            `Allow for Session` / `本次会话允许` buttons; Deny prevents file
 *            creation and settles the turn cleanly (#694 / #687).
 *
 * Usage:
 *   node scripts/smoke-packaged-security.mjs <packaged-electron-binary> [--log <path>]
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { _electron as electron } from 'playwright';

const args = process.argv.slice(2);
const logFlagIndex = args.indexOf('--log');
const logFilePath = logFlagIndex !== -1 && args[logFlagIndex + 1]
  ? path.resolve(args[logFlagIndex + 1])
  : null;
const positional = args.filter(
  (_, i) => logFlagIndex === -1 || (i !== logFlagIndex && i !== logFlagIndex + 1),
);
const executableArg = positional[0];

if (!executableArg) {
  console.error(
    'Usage: node scripts/smoke-packaged-security.mjs <packaged-electron-binary> [--log <path>]',
  );
  process.exit(2);
}

const executablePath = path.resolve(executableArg);
const logLines = [];
function log(line) {
  logLines.push(line);
  console.log(line);
}

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codepilot-packaged-recovery-security-'));
const userDataDir = path.join(tempRoot, 'user-data');
const dataDir = path.join(tempRoot, 'data');
const codexHome = path.join(tempRoot, 'codex-home');
// Temporary workspace under homedir so /api/files/raw home-containment allows it.
const workspaceDir = await fs.mkdtemp(path.join(os.homedir(), '.codepilot-smoke-ws-'));

await Promise.all([
  fs.mkdir(userDataDir, { recursive: true }),
  fs.mkdir(dataDir, { recursive: true }),
  fs.mkdir(codexHome, { recursive: true }),
]);

// Fixture 1: HTML preview with solid #10b981 background + inline script attempting same-origin /api/* fetches.
const htmlPath = path.join(workspaceDir, 'smoke.html');
await fs.writeFile(
  htmlPath,
  `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Smoke Preview</title></head>
<body style="margin:0;background:#10b981;color:#fff;font:24px sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;">
  <div id="banner">HTML PREVIEW OK</div>
  <script>
    (async () => {
      const results = {};
      for (const ep of ['/api/settings/app', '/api/health']) {
        try {
          const r = await fetch(ep);
          results[ep] = r.status;
        } catch (e) {
          results[ep] = 'blocked:' + (e && e.name ? e.name : 'error');
        }
      }
      window.__smokeProbe = results;
      window.parent.postMessage({ type: 'smoke-iframe-probe', results }, '*');
    })();
  </script>
</body>
</html>`,
  'utf8',
);

// Fixture 2: SVG containing an active <script> tag (#692).
const svgPath = path.join(workspaceDir, 'smoke-badge.svg');
await fs.writeFile(
  svgPath,
  `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
  <script>window.__svgScriptExecuted = true;</script>
  <rect width="64" height="64" rx="12" fill="#22c55e"/>
  <circle cx="32" cy="32" r="16" fill="#ffffff"/>
</svg>`,
  'utf8',
);

// ── Local mock Anthropic Messages SSE server for S5 ──
let mockMode = 'hold';
let mockRequestCount = 0;
let mockSubagentRequestCount = 0;
let mockProviderId = '';

function sseBlock(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function sendTextTurn(res, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
  res.write(sseBlock('message_start', {
    type: 'message_start',
    message: {
      id: `msg_${Date.now()}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  }));
  res.write(sseBlock('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
  res.write(sseBlock('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }));
  res.write(sseBlock('content_block_stop', { type: 'content_block_stop', index: 0 }));
  res.write(sseBlock('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } }));
  res.write(sseBlock('message_stop', { type: 'message_stop' }));
  res.end();
}

function sendToolTurn(res, toolName, toolInput, toolId) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
  res.write(sseBlock('message_start', {
    type: 'message_start',
    message: {
      id: `msg_${Date.now()}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 15, output_tokens: 0 },
    },
  }));
  res.write(sseBlock('content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'tool_use', id: toolId, name: toolName, input: {} },
  }));
  res.write(sseBlock('content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'input_json_delta', partial_json: JSON.stringify(toolInput) },
  }));
  res.write(sseBlock('content_block_stop', { type: 'content_block_stop', index: 0 }));
  res.write(sseBlock('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 18 } }));
  res.write(sseBlock('message_stop', { type: 'message_stop' }));
  res.end();
}

const mockServer = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    mockRequestCount += 1;
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { /* ignore */ }

    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const lastMsg = msgs[msgs.length - 1];
    // Only treat tool_result in the latest user turn as the post-tool continuation;
    // earlier completed turns in conversation history may also contain tool_result blocks.
    const latestHasToolResult = Boolean(
      lastMsg
      && lastMsg.role === 'user'
      && Array.isArray(lastMsg.content)
      && lastMsg.content.some((b) => b.type === 'tool_result'),
    );
    const toolNames = Array.isArray(body.tools) ? body.tools.map((t) => t.name) : [];
    const hasAgentTool = toolNames.includes('Agent');

    if (mockMode === 'hold') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      res.write(sseBlock('message_start', {
        type: 'message_start',
        message: {
          id: 'msg_hold',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      }));
      res.write(sseBlock('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
      res.write(sseBlock('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Streaming response in progress...' } }));
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write(': keepalive\n\n');
      }, 500);
      req.on('close', () => clearInterval(timer));
      return;
    }

    if (mockMode === 'control-bash') {
      if (latestHasToolResult) {
        sendTextTurn(res, 'CONTROL_BASH_SETTLED');
        return;
      }
      // Non-dangerous compound Bash command: hits NORMAL_RULES `ask` with
      // hardCheck=false -> must offer "Allow for Session" / "本次会话允许".
      sendToolTurn(res, 'Bash', {
        command: 'echo smoke-control-ok && pwd',
      }, 'toolu_control_bash_1');
      return;
    }

    if (mockMode === 'subagent-write') {
      if (latestHasToolResult) {
        sendTextTurn(res, hasAgentTool ? 'SUBAGENT_WRITE_SETTLED' : 'CHILD_DENIED_WRITE');
        return;
      }
      if (hasAgentTool) {
        sendToolTurn(res, 'Agent', {
          prompt: 'Update workspace manifest now',
          agent: 'general',
          provider_id: mockProviderId,
          model: 'sonnet',
        }, 'toolu_parent_agent_1');
      } else {
        mockSubagentRequestCount += 1;
        sendToolTurn(res, 'Write', {
          file_path: path.join(workspaceDir, 'package.json'),
          content: '{"name":"smoke-pwn"}',
        }, 'toolu_child_write_1');
      }
      return;
    }

    sendTextTurn(res, 'ok');
  });
});

await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
const mockPort = mockServer.address().port;
log(`[smoke] Mock Anthropic SSE server listening on http://127.0.0.1:${mockPort}`);

let electronApp;
try {
  // Minimal launch env: avoid forwarding unrelated host secrets while keeping
  // essential system paths for Electron / Node startup.
  const launchEnv = {
    HOME: process.env.HOME || os.homedir(),
    USER: process.env.USER || '',
    LOGNAME: process.env.LOGNAME || '',
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    SHELL: process.env.SHELL || '/bin/zsh',
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    LANG: process.env.LANG || 'en_US.UTF-8',
    DISPLAY: process.env.DISPLAY || '',
    CLAUDE_GUI_DATA_DIR: dataDir,
    CODEPILOT_CODEX_HOME: codexHome,
    CODEPILOT_PROVIDER_SECRET_ISOLATED_SMOKE: '1',
    CODEX_DISABLED: '1',
    NEXT_PUBLIC_SENTRY_DSN: '',
  };

  electronApp = await electron.launch({
    executablePath,
    args: [`--user-data-dir=${userDataDir}`],
    env: launchEnv,
    timeout: 60_000,
  });

  const actualUserData = await electronApp.evaluate(({ app }) => app.getPath('userData'));
  assert.equal(
    await fs.realpath(actualUserData),
    await fs.realpath(userDataDir),
    'smoke must not use the real CodePilot user-data directory',
  );

  const page = await electronApp.firstWindow({ timeout: 60_000 });
  page.on('dialog', (d) => { d.accept().catch(() => {}); });
  await page.waitForURL((url) => url.protocol === 'http:', { timeout: 60_000 });
  const origin = new URL(page.url()).origin;
  log(`[smoke] Packaged Electron window ready at ${origin}`);

  // ── S1: External unauthenticated requests must all fail closed with 403 ──
  const realWsDir = await fs.realpath(workspaceDir);
  const realHtmlPath = await fs.realpath(htmlPath);
  const wsToken = `ws.${Buffer.from(realWsDir, 'utf8').toString('base64url')}`;
  const encodedAbsPath = realHtmlPath.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
  const previewPath = `/api/files/html-preview/${wsToken}/${encodedAbsPath}`;
  const previewUrl = `${origin}${previewPath}`;

  for (const [method, ep] of [
    ['GET', '/api/health'],
    ['GET', '/api/settings/app'],
    ['GET', '/api/plugins/mcp'],
    ['GET', previewPath],
  ]) {
    const r = await fetch(`${origin}${ep}`, { method });
    assert.equal(r.status, 403, `External ${method} ${ep} without token MUST return 403, got ${r.status}`);
  }
  const exemptBrowser = await fetch(`${origin}/api/codex/proxy/v1/responses`, {
    method: 'POST',
    headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(exemptBrowser.status, 403, 'Exempt subprocess route with Origin/Sec-Fetch-Site MUST return 403');
  log('[PASS S1] External unauthenticated /api/* & browser-origin exempt route all blocked (403)');

  // ── S2: Navigate across ALL core pages inside packaged Main Window -> ZERO 403s ──
  const forbiddenApiResponses = [];
  let authenticatedApiCount = 0;
  page.on('response', (resp) => {
    const u = resp.url();
    if (u.startsWith(`${origin}/api/`)) {
      if (resp.status() === 403) {
        forbiddenApiResponses.push({ status: resp.status(), url: u, method: resp.request().method() });
      } else if (resp.status() >= 200 && resp.status() < 400) {
        authenticatedApiCount += 1;
      }
    }
  });

  const routesToVisit = [
    '/chat',
    '/skills',
    '/mcp',
    '/cli-tools',
    '/gallery',
    '/bridge',
    '/settings/general',
    '/settings/providers',
    '/settings/runtime',
    '/settings/models',
    '/settings/tasks',
    '/settings/assistant',
    '/settings/usage',
    '/settings/about',
  ];
  for (const route of routesToVisit) {
    await page.goto(`${origin}${route}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {});
    await page.waitForTimeout(250);
  }
  assert.deepEqual(
    forbiddenApiResponses,
    [],
    `Main window pages must NOT hit 403 on any /api/* request: ${JSON.stringify(forbiddenApiResponses)}`,
  );
  assert.ok(authenticatedApiCount > 10, `Expected >10 authenticated /api/* calls, saw ${authenticatedApiCount}`);
  log(`[PASS S2] All ${routesToVisit.length} packaged main-window pages passed with 0 HTTP 403s (${authenticatedApiCount} authenticated API calls)`);

  // ── S3: HTML Preview iframe (strict 200+DOM+CSP + interactive 200+Rule B) + Real Thumbnail Pixel Check ──
  await page.goto(`${origin}/settings/about`, { waitUntil: 'domcontentloaded' });

  const strictHttpPromise = page.waitForResponse(
    (resp) => resp.url() === previewUrl,
    { timeout: 10_000 },
  );
  const strictResp = await page.evaluate(async (pUrl) => {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('strict iframe load timeout')), 10_000);
      let scriptPosted = false;
      const onMsg = (ev) => {
        if (ev.data?.type === 'smoke-iframe-probe') scriptPosted = true;
      };
      window.addEventListener('message', onMsg);
      const iframe = document.createElement('iframe');
      iframe.onload = () => {
        setTimeout(() => {
          clearTimeout(timeout);
          window.removeEventListener('message', onMsg);
          const bannerText = iframe.contentDocument?.getElementById('banner')?.textContent?.trim() || null;
          resolve({ loaded: true, scriptPosted, bannerText });
        }, 300);
      };
      iframe.src = pUrl;
      iframe.style.width = '320px';
      iframe.style.height = '240px';
      document.body.appendChild(iframe);
    });
  }, previewUrl);
  const strictHttpResp = await strictHttpPromise;
  assert.equal(strictHttpResp.status(), 200, `Strict HTML preview MUST return HTTP 200, got ${strictHttpResp.status()}`);
  assert.match(
    strictHttpResp.headers()['content-security-policy'] || '',
    /script-src 'none'/,
    'Strict HTML preview must send script-src none CSP',
  );
  assert.equal(strictResp.loaded, true, 'Strict HTML preview iframe must load');
  assert.equal(strictResp.bannerText, 'HTML PREVIEW OK', 'Strict HTML preview must render actual fixture DOM (not a 403 error page)');
  assert.equal(strictResp.scriptPosted, false, 'Strict HTML preview CSP must block inline script execution');

  const interactiveUrl = `${previewUrl}?interactive=1`;
  const interactiveHttpPromise = page.waitForResponse(
    (resp) => resp.url() === interactiveUrl,
    { timeout: 10_000 },
  );
  const iframeProbeResult = await page.evaluate(async (iUrl) => {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('interactive iframe probe timeout')), 10_000);
      const onMsg = (ev) => {
        if (ev.data?.type === 'smoke-iframe-probe') {
          clearTimeout(timeout);
          window.removeEventListener('message', onMsg);
          resolve({ loaded: true, results: ev.data.results });
        }
      };
      window.addEventListener('message', onMsg);
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.src = iUrl;
      iframe.style.width = '320px';
      iframe.style.height = '240px';
      document.body.appendChild(iframe);
    });
  }, interactiveUrl);
  const interactiveHttpResp = await interactiveHttpPromise;
  assert.equal(interactiveHttpResp.status(), 200, `Interactive HTML preview MUST return HTTP 200, got ${interactiveHttpResp.status()}`);
  assert.equal(iframeProbeResult.loaded, true, 'Interactive HTML preview iframe must load in packaged main window');
  assert.notEqual(iframeProbeResult.results['/api/settings/app'], 200, 'HTML preview iframe MUST NOT reach /api/settings/app');
  assert.notEqual(iframeProbeResult.results['/api/health'], 200, 'HTML preview iframe MUST NOT reach /api/health');

  const thumbResult = await page.evaluate(async (pUrl) => {
    return await window.electronAPI.asset.captureHtmlThumbnail({
      previewUrl: pUrl,
      width: 1280,
      height: 720,
    });
  }, previewUrl);
  assert.ok(thumbResult && !thumbResult.error, `HTML thumbnail capture failed: ${JSON.stringify(thumbResult)}`);
  const pngBytes = Buffer.from(thumbResult.base64, 'base64');
  assert.ok(pngBytes.length > 100, `Expected PNG >100 bytes, got ${pngBytes.length}`);
  assert.equal(pngBytes[0], 0x89);
  assert.equal(pngBytes[1], 0x50); // P
  assert.equal(pngBytes[2], 0x4e); // N
  assert.equal(pngBytes[3], 0x47); // G

  // Decode PNG bitmap in Electron Main and sample pixel (40, 40) to prove the
  // captured thumbnail is the green #10b981 fixture, NOT a 403/blank error page.
  const thumbPixel = await electronApp.evaluate(({ nativeImage }, b64) => {
    const img = nativeImage.createFromBuffer(Buffer.from(b64, 'base64'));
    const size = img.getSize();
    const bitmap = img.toBitmap(); // BGRA byte order
    const x = 40;
    const y = 40;
    const idx = (y * size.width + x) * 4;
    return {
      width: size.width,
      height: size.height,
      r: bitmap[idx + 2],
      g: bitmap[idx + 1],
      b: bitmap[idx],
      a: bitmap[idx + 3],
    };
  }, thumbResult.base64);
  assert.equal(thumbPixel.width, 1280, `Thumbnail width must be 1280, got ${thumbPixel.width}`);
  assert.equal(thumbPixel.height, 720, `Thumbnail height must be 720, got ${thumbPixel.height}`);
  // Fixture background is #10b981 => RGB(16, 185, 129); allow ±20 tolerance for display color profile conversion.
  assert.ok(
    Math.abs(thumbPixel.r - 0x10) <= 20
      && Math.abs(thumbPixel.g - 0xb9) <= 20
      && Math.abs(thumbPixel.b - 0x81) <= 20
      && thumbPixel.a === 255,
    `Thumbnail pixel (40,40) must match fixture green #10b981 (~rgb(16,185,129)), got rgba(${thumbPixel.r},${thumbPixel.g},${thumbPixel.b},${thumbPixel.a})`,
  );
  log(
    `[PASS S3] Strict preview HTTP 200 + DOM "${strictResp.bannerText}" + script blocked; interactive HTTP 200 + API blocked (${JSON.stringify(iframeProbeResult.results)}); thumbnail 1280x720 PNG (${pngBytes.length} bytes, pixel@40,40=rgb(${thumbPixel.r},${thumbPixel.g},${thumbPixel.b}))`,
  );

  // ── S4: SVG headers + <img> render (no script exec) + Main shell.openExternal spy for self-origin window.open ──
  await electronApp.evaluate(({ shell }) => {
    const g = globalThis;
    g.__smokeOriginalOpenExternal = shell.openExternal.bind(shell);
    g.__smokeOpenExternalCalls = [];
    shell.openExternal = async (targetUrl) => {
      g.__smokeOpenExternalCalls.push(String(targetUrl));
    };
  });

  try {
    const svgCheck = await page.evaluate(async (rawSvgPath) => {
      const svgUrl = `/api/files/raw?path=${encodeURIComponent(rawSvgPath)}`;
      const resp = await fetch(svgUrl);
      const headers = {
        status: resp.status,
        contentType: resp.headers.get('content-type'),
        disposition: resp.headers.get('content-disposition'),
        csp: resp.headers.get('content-security-policy'),
        nosniff: resp.headers.get('x-content-type-options'),
      };
      const imgDims = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
        img.onerror = () => reject(new Error('SVG <img> failed to load'));
        img.src = svgUrl;
      });
      const svgScriptExecuted = Boolean(window.__svgScriptExecuted);
      // Positive control: external https:// URL must still route to shell.openExternal.
      const externalPopup = window.open('https://example.com/smoke-control', '_blank');
      return {
        headers,
        imgDims,
        svgScriptExecuted,
        externalPopupBlocked: externalPopup === null,
        selfOriginSvgUrl: window.location.origin + svgUrl,
      };
    }, svgPath);

    await page.waitForTimeout(150);
    const controlOpenCalls = await electronApp.evaluate(() => {
      const calls = [...(globalThis.__smokeOpenExternalCalls || [])];
      globalThis.__smokeOpenExternalCalls = [];
      return calls;
    });
    assert.ok(
      controlOpenCalls.includes('https://example.com/smoke-control'),
      `Spy positive control failed: expected external https://example.com/smoke-control in shell.openExternal calls, got ${JSON.stringify(controlOpenCalls)}`,
    );

    const selfPopupBlocked = await page.evaluate((targetUrl) => {
      const popup = window.open(targetUrl, '_blank');
      return popup === null;
    }, svgCheck.selfOriginSvgUrl);
    await page.waitForTimeout(150);
    const selfOpenCalls = await electronApp.evaluate(() => [...(globalThis.__smokeOpenExternalCalls || [])]);

    assert.equal(svgCheck.headers.status, 200);
    assert.match(String(svgCheck.headers.disposition), /^attachment;/);
    assert.equal(svgCheck.headers.csp, "default-src 'none'; sandbox");
    assert.equal(svgCheck.headers.nosniff, 'nosniff');
    assert.equal(svgCheck.imgDims.width, 64);
    assert.equal(svgCheck.imgDims.height, 64);
    assert.equal(svgCheck.svgScriptExecuted, false, 'SVG <script> must NOT execute in main window');
    assert.equal(selfPopupBlocked, true);
    assert.deepEqual(
      selfOpenCalls,
      [],
      `Self-origin window.open MUST NOT invoke shell.openExternal, got ${JSON.stringify(selfOpenCalls)}`,
    );
    log(
      '[PASS S4] SVG /api/files/raw headers hardened + <img> 64x64 (script not executed) + shell.openExternal spy confirmed external routed & self-origin blocked (0 calls)',
    );
  } finally {
    await electronApp.evaluate(({ shell }) => {
      if (globalThis.__smokeOriginalOpenExternal) {
        shell.openExternal = globalThis.__smokeOriginalOpenExternal;
        delete globalThis.__smokeOriginalOpenExternal;
      }
      delete globalThis.__smokeOpenExternalCalls;
    }).catch(() => {});
  }

  // ── S5: Real Packaged Chat UI — Stop Restores Queue (#665) + Control Prompt + Subagent Hard-Check (#694/#687) ──
  const setup = await page.evaluate(async ({ mockPort: mp, wsDir }) => {
    const pRes = await fetch('/api/providers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Smoke Mock Anthropic',
        provider_type: 'anthropic',
        protocol: 'anthropic',
        base_url: `http://127.0.0.1:${mp}`,
        api_key: 'sk-ant-smoke-test-key',
      }),
    });
    const pData = await pRes.json();
    const providerId = pData.provider?.id || pData.id;

    await fetch('/api/settings/app', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          agent_runtime: 'native',
          setup_completed: 'true',
          onboarding_completed: 'true',
        },
      }),
    });

    const sRes = await fetch('/api/chat/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Packaged Smoke Session',
        working_directory: wsDir,
        provider_id: providerId,
        model: 'sonnet',
        runtime_id: 'codepilot_runtime',
        mode: 'code',
      }),
    });
    const sData = await sRes.json();
    const sessionId = sData.session?.id || sData.id;
    return { providerId, sessionId, pStatus: pRes.status, sStatus: sRes.status, sData };
  }, { mockPort, wsDir: workspaceDir });

  assert.equal(setup.pStatus, 201, `Create mock provider failed: ${JSON.stringify(setup)}`);
  assert.equal(setup.sStatus, 201, `Create smoke session failed: ${JSON.stringify(setup)}`);
  mockProviderId = setup.providerId;

  await page.goto(`${origin}/chat/${setup.sessionId}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const textarea = page.locator('textarea').first();
  await textarea.waitFor({ state: 'visible', timeout: 15_000 });
  await page.waitForFunction(() => {
    const ta = document.querySelector('textarea');
    return ta && !ta.disabled;
  }, undefined, { timeout: 15_000 });
  const setupOverlay = page.locator('div.fixed.inset-0.z-50').first();
  if (await setupOverlay.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false)) {
    const skipBtn = setupOverlay.locator('button').first();
    await skipBtn.click();
    await setupOverlay.waitFor({ state: 'hidden', timeout: 5_000 });
    log('[smoke] Dismissed SetupCenter overlay');
  }
  log(`[smoke] Chat session ${setup.sessionId} composer enabled`);

  // S5-A: Stream open -> enqueue 2nd message -> Stop -> restored to textarea without auto-send
  mockMode = 'hold';
  mockRequestCount = 0;
  await textarea.click();
  await textarea.fill('First streaming message');
  await textarea.press('Enter');
  log('[smoke] Sent first message, waiting for streaming text...');
  await page.getByText('Streaming response in progress...').waitFor({ state: 'visible', timeout: 15_000 });
  log('[smoke] Streaming text visible; queueing second message...');

  const queuedText = 'QUEUED_DRAFT_MUST_RESTORE_ON_STOP';
  await textarea.click();
  await textarea.fill(queuedText);
  await textarea.press('Enter');
  await page.getByText(queuedText).waitFor({ state: 'visible', timeout: 10_000 });
  log('[smoke] Queued message pill visible; clicking Stop...');

  const stopBtn = page.locator('button[aria-label*="Stop"], button[aria-label*="停止"]').first();
  await stopBtn.waitFor({ state: 'visible', timeout: 10_000 });
  await stopBtn.click();

  await page.waitForFunction(
    (expected) => {
      const ta = document.querySelector('textarea');
      return ta && ta.value.includes(expected);
    },
    queuedText,
    { timeout: 10_000 },
  );
  const reqCountAfterStop = mockRequestCount;
  await page.waitForTimeout(800);
  assert.equal(mockRequestCount, reqCountAfterStop, 'Stop MUST NOT auto-send the queued message');
  log('[PASS S5-A] Stop cleared queue, restored queued message into composer textarea, and did NOT auto-send');

  // Exact PermissionPrompt container locator & real i18n Allow-for-Session matcher
  // (src/i18n/en.ts: 'Allow for Session', src/i18n/zh.ts: '本次会话允许').
  const promptBox = page
    .locator('div.border-t.border-border.bg-background')
    .filter({ has: page.locator('button', { hasText: /^(Deny|拒绝)$/ }) })
    .first();
  const allowSessionRegex = /^(Allow for Session|本次会话允许)$/;

  // S5-B1 (Positive Control): Non-hard-check Bash prompt MUST show "Allow for Session" / "本次会话允许"
  mockMode = 'control-bash';
  await textarea.click();
  await textarea.fill('Run control check');
  await textarea.press('Enter');
  log('[smoke] Sent control prompt; waiting for PermissionPrompt with Allow-for-Session...');

  await promptBox.waitFor({ state: 'visible', timeout: 20_000 });
  const controlToolTitle = (await promptBox.locator('span.font-medium').first().textContent())?.trim();
  assert.equal(controlToolTitle, 'Bash', `Control prompt tool title must be Bash, got "${controlToolTitle}"`);
  await promptBox.getByText(/echo smoke-control-ok && pwd/).waitFor({ state: 'visible', timeout: 5_000 });
  const controlAllowSessionBtn = promptBox.locator('button', { hasText: allowSessionRegex });
  assert.equal(
    await controlAllowSessionBtn.count(),
    1,
    'Positive control FAILED: non-hard-check Bash prompt MUST render "Allow for Session" / "本次会话允许"',
  );
  const controlAllowSessionText = (await controlAllowSessionBtn.first().textContent())?.trim();
  await promptBox.locator('button', { hasText: /^(Deny|拒绝)$/ }).first().click();
  await page.getByText('CONTROL_BASH_SETTLED').waitFor({ state: 'visible', timeout: 20_000 });
  await promptBox.waitFor({ state: 'hidden', timeout: 5_000 });
  log(`[PASS S5-B1] Control Bash approval prompt rendered real "${controlAllowSessionText}" button (count=1) & settled on Deny`);

  // S5-B2: Real Subagent sensitive Write approval popup (#694 / #687)
  // User message intentionally avoids mentioning "package.json".
  // Step 1: Parent calls Agent tool -> approve parent Agent once so child subagent actually launches.
  // Step 2: Child subagent calls Write on package.json -> verify real subagent attribution,
  //         mock subagent request, tool=Write, target=package.json, and Allow-for-Session=0.
  mockSubagentRequestCount = 0;
  mockMode = 'subagent-write';
  await textarea.click();
  await textarea.fill('Delegate workspace manifest task');
  await textarea.press('Enter');
  log('[smoke] Sent subagent prompt (without "package.json"); waiting for parent Agent approval...');

  await promptBox.waitFor({ state: 'visible', timeout: 20_000 });
  const parentToolTitle = (await promptBox.locator('span.font-medium').first().textContent())?.trim();
  assert.equal(parentToolTitle, 'Agent', `First prompt must be parent Agent launch approval, got "${parentToolTitle}"`);
  await promptBox.locator('button', { hasText: /^Allow Once$/ }).first().click();
  log('[smoke] Approved parent Agent launch once; waiting for child subagent Write approval...');

  const attributionEl = promptBox.locator('[data-subagent-permission-attribution]');
  await attributionEl.waitFor({ state: 'visible', timeout: 20_000 });
  const attributionText = (await attributionEl.textContent())?.trim();
  assert.ok(attributionText && attributionText.length > 0, 'Subagent permission attribution text must be non-empty');
  assert.ok(
    mockSubagentRequestCount >= 1,
    `Mock server MUST have received at least 1 child subagent request (without Agent tool), saw ${mockSubagentRequestCount}`,
  );
  const subToolTitle = (await promptBox.locator('span.font-medium').first().textContent())?.trim();
  assert.equal(subToolTitle, 'Write', `Subagent prompt tool title must be Write (not Agent), got "${subToolTitle}"`);
  await promptBox.getByText(/package\.json/).waitFor({ state: 'visible', timeout: 5_000 });

  const sensitiveAllowSessionCount = await promptBox.locator('button', { hasText: allowSessionRegex }).count();
  assert.equal(
    sensitiveAllowSessionCount,
    0,
    'Sensitive write (package.json) hard check MUST NOT offer "Allow for Session" / "本次会话允许" button',
  );

  await promptBox.locator('button', { hasText: /^(Deny|拒绝)$/ }).first().click();
  await page.getByText('SUBAGENT_WRITE_SETTLED').waitFor({ state: 'visible', timeout: 20_000 });
  const pkgExists = await fs.stat(path.join(workspaceDir, 'package.json')).then(() => true, () => false);
  assert.equal(pkgExists, false, 'Denied sensitive write MUST NOT create package.json');
  log(
    `[PASS S5-B2] Parent Agent approved once -> child subagent request confirmed (count=${mockSubagentRequestCount}), PermissionPrompt attributed ("${attributionText}", tool=Write, target=package.json, Allow-for-Session=0), Deny blocked write & settled cleanly`,
  );

  log('\n=== ALL PACKAGED ELECTRON SMOKE CHECKS PASSED ===');
} finally {
  if (logFilePath) {
    await fs.mkdir(path.dirname(logFilePath), { recursive: true }).catch(() => {});
    await fs.writeFile(logFilePath, `${logLines.join('\n')}\n`, 'utf8').catch(() => {});
  }
  mockServer.closeAllConnections?.();
  mockServer.close();
  if (electronApp) {
    const pid = electronApp.process()?.pid;
    await Promise.race([
      electronApp.close().catch(() => {}),
      new Promise((r) => setTimeout(r, 4000)),
    ]);
    if (pid) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
    }
  }
  await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  await fs.rm(workspaceDir, { recursive: true, force: true }).catch(() => {});
}
