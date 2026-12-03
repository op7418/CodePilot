/**
 * Pure security policies for Electron Main's per-launch local API token
 * injection and same-app-origin external-link blocking.
 *
 * Kept free of Electron runtime imports so unit tests can exercise every
 * branch directly under Node.
 */

export const ELECTRON_LOCAL_API_TOKEN_HEADER = 'X-CodePilot-App-Token';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export interface MainWindowTokenInjectionInput {
  requestUrl: string;
  method: string;
  serverPort: number | null;
  mainWebContentsId: number | null;
  requestWebContentsId?: number;
  mainFrameRoutingId: number | null;
  requestFrameRoutingId?: number | null;
  requestFrameOrigin?: string | null;
}

/**
 * Decide whether Electron Main should attach `X-CodePilot-App-Token` to a
 * request observed in the main window's session `webRequest.onBeforeSendHeaders`.
 *
 * - Rule A (App renderer requests):
 *   1. `webContentsId === mainWebContentsId`
 *   2. Main frame only (`requestFrameRoutingId === mainFrameRoutingId`)
 *   3. Initiator frame origin === `http://127.0.0.1:${serverPort}`
 *   4. Target URL origin === `http://127.0.0.1:${serverPort}` and pathname starts with `/api/`
 *
 * - Rule B (Sandboxed HTML preview iframe & its relative subresources):
 *   1. `webContentsId === mainWebContentsId` (any frame; sandboxed iframe has opaque origin)
 *   2. Method is `GET` or `HEAD`
 *   3. Target URL origin === `http://127.0.0.1:${serverPort}` and pathname starts with `/api/files/html-preview/`
 *
 * All other requests (sub-iframes calling any other `/api/*`, `<webview>`
 * guests, cross-origin URLs) NEVER receive the token.
 */
export function shouldInjectMainWindowApiToken(
  input: MainWindowTokenInjectionInput,
): boolean {
  if (
    !input.serverPort
    || input.mainWebContentsId == null
    || input.requestWebContentsId !== input.mainWebContentsId
  ) {
    return false;
  }

  const expectedOrigin = `http://127.0.0.1:${input.serverPort}`;
  let targetUrl: URL;
  try {
    targetUrl = new URL(input.requestUrl);
  } catch {
    return false;
  }

  if (targetUrl.origin !== expectedOrigin) return false;
  if (!targetUrl.pathname.startsWith('/api/')) return false;

  const upperMethod = input.method.toUpperCase();

  // Rule A: main frame + exact app origin -> any /api/*
  if (
    input.mainFrameRoutingId != null
    && input.requestFrameRoutingId === input.mainFrameRoutingId
    && input.requestFrameOrigin === expectedOrigin
  ) {
    return true;
  }

  // Rule B: sandboxed HTML preview iframe -> GET/HEAD /api/files/html-preview/*
  if (
    (upperMethod === 'GET' || upperMethod === 'HEAD')
    && targetUrl.pathname.startsWith('/api/files/html-preview/')
  ) {
    return true;
  }

  return false;
}

/**
 * Only attach the local API token to Electron Main's own outbound calls when
 * the target URL strictly matches `http://127.0.0.1:${serverPort}`.
 */
export function buildMainLocalApiAuthHeaders(
  targetUrl: string,
  serverPort: number | null,
  token: string | null,
): Record<string, string> {
  if (!serverPort || !token) return {};
  try {
    const parsed = new URL(targetUrl);
    if (parsed.origin !== `http://127.0.0.1:${serverPort}`) return {};
    return { [ELECTRON_LOCAL_API_TOKEN_HEADER]: token };
  } catch {
    return {};
  }
}

/**
 * Returns true if `targetUrl` points at CodePilot's own local server origin
 * (`127.0.0.1`, `localhost`, or `[::1]` on `serverPort`).
 *
 * Used by `setWindowOpenHandler` to forbid handing self-origin URLs (such as
 * `/api/uploads?...svg` or `/api/files/raw?...html`) to the system browser.
 */
export function isAppSelfOriginUrl(
  targetUrl: string,
  serverPort: number | null,
): boolean {
  if (!serverPort) return false;
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const effectivePort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    return (
      effectivePort === String(serverPort)
      && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}
