import {
  LOCAL_API_TOKEN_HEADER,
  isLocalApiTokenRequired,
  verifyLocalApiToken,
} from './local-api-token';

export const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface LocalRequestGuardError {
  readonly status: 400 | 403 | 415;
  readonly error: string;
}

/**
 * Resolve the effective destination URL using the `Host` header when present
 * (Next dev can canonicalize `request.url` to `localhost` even when Electron
 * loaded `127.0.0.1`). Returns `null` if the host is malformed or not loopback.
 */
export function resolveLoopbackTargetUrl(request: Request): URL | null {
  try {
    const requestUrl = new URL(request.url);
    const requestHost = request.headers.get('host')?.trim();
    if (requestHost && (/[\s/@\\]/.test(requestHost))) {
      return null;
    }
    const targetUrl = requestHost
      ? new URL(`${requestUrl.protocol}//${requestHost}`)
      : requestUrl;
    if (targetUrl.username || targetUrl.password) return null;
    if (!LOOPBACK_HOSTNAMES.has(targetUrl.hostname.toLowerCase())) {
      return null;
    }
    return targetUrl;
  } catch {
    return null;
  }
}

export function hasJsonContentType(request: Request): boolean {
  const contentType = request.headers.get('content-type')
    ?.split(';', 1)[0]
    .trim()
    .toLowerCase();
  return contentType === 'application/json';
}

/**
 * Minimal exemption list for endpoints invoked directly by external child
 * processes (Codex app-server / Claude CLI) that cannot receive the Electron
 * App Token. Each exempted route enforces an independent browser-blocking
 * defense: any request carrying `Origin` or `Sec-Fetch-Site` is rejected.
 */
export function isExternalSubprocessExemptPath(pathname: string): boolean {
  return (
    pathname === '/api/codex/proxy/v1/responses'
    || pathname.startsWith('/api/codex/proxy/v1/responses/')
    || pathname.startsWith('/api/codex/mcp/')
    || pathname.startsWith('/api/tokendance/gateway/')
  );
}

/**
 * Global `/api/*` guard enforced by Next.js 16 `src/proxy.ts`.
 *
 * 1. All `/api/*` requests must target a loopback `Host` (blocks DNS rebinding).
 * 2. The 3 external-subprocess endpoints reject any browser-originated headers
 *    (`Origin` or `Sec-Fetch-Site`) so neither cross-site pages nor same-origin
 *    SVG scripts can call them.
 * 3. All other `/api/*` routes (including GET) require a valid per-launch
 *    `X-CodePilot-App-Token` whenever `CODEPILOT_REQUIRE_API_TOKEN=1` (fail-closed).
 * 4. State-changing methods additionally enforce same-origin `Origin` and
 *    `Sec-Fetch-Site` checks when those headers are present.
 */
export function validateProxyApiRequest(
  request: Request,
  env: Record<string, string | undefined> = process.env,
): LocalRequestGuardError | null {
  const targetUrl = resolveLoopbackTargetUrl(request);
  if (!targetUrl) {
    return { status: 403, error: 'Local API requests require a loopback host.' };
  }

  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return { status: 403, error: 'Invalid request URL.' };
  }

  if (isExternalSubprocessExemptPath(pathname)) {
    if (request.headers.get('origin') || request.headers.get('sec-fetch-site')) {
      return { status: 403, error: 'Browser requests are not allowed on internal subprocess endpoints.' };
    }
    return null;
  }

  if (isLocalApiTokenRequired(env)) {
    const token = request.headers.get(LOCAL_API_TOKEN_HEADER);
    if (!verifyLocalApiToken(token, env)) {
      return { status: 403, error: 'Missing or invalid local API token.' };
    }
  }

  if (MUTATION_METHODS.has(request.method.toUpperCase())) {
    const originHeader = request.headers.get('origin');
    if (originHeader) {
      try {
        if (new URL(originHeader).origin !== targetUrl.origin) {
          return { status: 403, error: 'Cross-origin requests are not allowed.' };
        }
      } catch {
        return { status: 403, error: 'Invalid request origin.' };
      }
    }
    const fetchSite = request.headers.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return { status: 403, error: 'Cross-site requests are not allowed.' };
    }
  }

  return null;
}

export interface SameOriginRequestOptions {
  requireJson?: boolean;
  requireOrigin?: boolean;
  allowFetchSiteNone?: boolean;
  allowMissingOriginWithValidToken?: boolean;
  enforceAppToken?: boolean;
  nonLoopbackError?: string;
}

/**
 * Shared route-level guard consolidating same-origin / loopback / JSON / App
 * Token checks across privileged mutation routes and existing policies.
 */
export function validateLocalRouteRequest(
  request: Request,
  options: SameOriginRequestOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; target: URL } | { ok: false; status: 400 | 403 | 415; error: string } {
  const {
    requireJson = false,
    requireOrigin = false,
    allowFetchSiteNone = true,
    allowMissingOriginWithValidToken = false,
    enforceAppToken = true,
    nonLoopbackError = 'Local API requests require a loopback host.',
  } = options;

  if (requireJson && !hasJsonContentType(request)) {
    return { ok: false, status: 415, error: 'Content-Type must be application/json.' };
  }

  const target = resolveLoopbackTargetUrl(request);
  if (!target) {
    return { ok: false, status: 403, error: nonLoopbackError };
  }

  const tokenRequired = enforceAppToken && isLocalApiTokenRequired(env);
  const tokenValid = verifyLocalApiToken(request.headers.get(LOCAL_API_TOKEN_HEADER), env);
  if (tokenRequired && !tokenValid) {
    return { ok: false, status: 403, error: 'Missing or invalid local API token.' };
  }

  const originHeader = request.headers.get('origin');
  if (originHeader) {
    try {
      if (new URL(originHeader).origin !== target.origin) {
        return { ok: false, status: 403, error: 'Cross-origin requests are not allowed.' };
      }
    } catch {
      return { ok: false, status: 403, error: 'A valid same-origin request is required.' };
    }
  } else if (requireOrigin && !(allowMissingOriginWithValidToken && tokenRequired && tokenValid)) {
    return { ok: false, status: 403, error: 'A same-origin request is required.' };
  }

  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite) {
    const allowed = fetchSite === 'same-origin' || (allowFetchSiteNone && fetchSite === 'none');
    if (!allowed) {
      return { ok: false, status: 403, error: 'Cross-site requests are not allowed.' };
    }
  }

  return { ok: true, target };
}

/**
 * Defense-in-depth guard for privileged local mutation route handlers
 * (`/api/plugins/mcp*`, `/api/cli-tools/custom`, `/api/settings/workspace`,
 * `/api/skills/marketplace/*`).
 */
export function validatePrivilegedLocalMutation(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): LocalRequestGuardError | null {
  const result = validateLocalRouteRequest(
    request,
    {
      requireJson: true,
      requireOrigin: true,
      allowFetchSiteNone: false,
      allowMissingOriginWithValidToken: true,
      enforceAppToken: true,
    },
    env,
  );
  return result.ok ? null : { status: result.status, error: result.error };
}
