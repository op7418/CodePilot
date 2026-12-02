/**
 * Antigravity ACP (Agent Client Protocol) v1 JSON-RPC client and session
 * state machine.
 *
 * Transport-agnostic: production wires stdio of a spawned `agy acp` child
 * process via `AntigravityBoundedNdjsonReader`; contract tests wire an
 * in-memory fixture transport without spawning any binary.
 */

import {
  ANTIGRAVITY_ACP_PROTOCOL_VERSION,
  ANTIGRAVITY_AUTH_REQUIRED_CODE,
  ANTIGRAVITY_CLIENT_CAPABILITIES,
  ANTIGRAVITY_CLIENT_INFO_NAME,
  ANTIGRAVITY_CLIENT_INFO_TITLE,
  ANTIGRAVITY_UNSUPPORTED_VERSION_MESSAGE,
  type AcpConfigOption,
  type AcpInitializeParams,
  type AcpInitializeResult,
  type AcpJsonRpcId,
  type AcpJsonRpcMessage,
  type AcpJsonRpcNotification,
  type AcpJsonRpcRequest,
  type AcpJsonRpcResponse,
  type AcpModeOption,
  type AcpModelOption,
  type AcpPermissionOption,
  type AcpPermissionOutcome,
  type AcpPromptBlock,
  type AcpPromptResult,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionOpenResult,
  type AcpSessionUpdate,
  type AcpSessionUpdateNotificationParams,
  type AcpSetConfigOptionResult,
  type AcpTierInfo,
  type AcpToolCallPayload,
  type AcpUsage,
} from './types';

/**
 * Sentinel returned by a server-request handler when the client intentionally
 * withholds a JSON-RPC response (for example, `session/request_permission`
 * abandoned after `session/cancel` was sent).
 */
export const ACP_SUPPRESS_RESPONSE = Symbol('ACP_SUPPRESS_RESPONSE');

export interface AntigravityAcpTransport {
  send(message: string): void | Promise<void>;
  onMessage(handler: (line: string) => void): () => void;
  /**
   * Subscribe to transport death (process exit, frame cap violation, I/O error).
   * Contract: if the transport is already closed when `onClose` is registered,
   * it MUST invoke `handler` synchronously so exit-before-attach races fail fast.
   */
  onClose?(handler: (reason?: Error) => void): () => void;
  close(): Promise<void>;
}

export interface AntigravityClientOptions {
  /** Real CodePilot package version reported in `clientInfo.version`. */
  version: string;
  /** Default timeout for control RPCs in ms. Default 30_000. 0 disables timeout. */
  requestTimeoutMs?: number;
  /** Optional diagnostic hook when an unparseable line is dropped (content-free). */
  onMalformedLine?: (bytes: number) => void;
  /** Optional hook invoked on wire activity so process manager can refresh idle timers. */
  onActivity?: () => void;
}

export interface AntigravityRequestOptions {
  signal?: AbortSignal;
  /** Per-call timeout override in ms. Pass 0 to disable timeout (used for turns). */
  timeoutMs?: number;
}

export class AntigravityRequestAbortedError extends Error {
  readonly code = 'ANTIGRAVITY_RPC_ABORTED' as const;

  constructor(method: string) {
    super(`Antigravity ACP RPC aborted: ${method}`);
    this.name = 'AbortError';
  }
}

export class AntigravityRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(args: { code: number; message: string; data?: unknown }) {
    super(args.message);
    this.name = 'AntigravityRpcError';
    this.code = args.code;
    this.data = args.data;
  }

  get isAuthRequired(): boolean {
    return (
      this.code === ANTIGRAVITY_AUTH_REQUIRED_CODE
      || /authentication\s+required/i.test(this.message)
    );
  }
}

export class AntigravityProtocolVersionError extends Error {
  readonly code = 'ANTIGRAVITY_PROTOCOL_VERSION_UNSUPPORTED' as const;
  readonly protocolVersion: unknown;
  readonly agentInfo: unknown;

  constructor(detail: string, meta?: { protocolVersion?: unknown; agentInfo?: unknown }) {
    super(`${ANTIGRAVITY_UNSUPPORTED_VERSION_MESSAGE} (${detail})`);
    this.name = 'AntigravityProtocolVersionError';
    this.protocolVersion = meta?.protocolVersion;
    this.agentInfo = meta?.agentInfo;
  }
}

export type AcpServerRequestHandler<TParams = unknown, TResult = unknown> = (
  params: TParams,
  context: { id: AcpJsonRpcId; method: string },
) => Promise<TResult | typeof ACP_SUPPRESS_RESPONSE> | TResult | typeof ACP_SUPPRESS_RESPONSE;

export interface AcpIncomingPermissionRequest {
  requestId: AcpJsonRpcId;
  sessionId: string;
  toolCall: AcpToolCallPayload;
  options: AcpPermissionOption[];
  /** Aborted if the session is cancelled or the transport closes while awaiting a decision. */
  signal: AbortSignal;
}

export type AcpPermissionHandlerResult = AcpPermissionOutcome | 'cancelled';

export type AcpPermissionHandler = (
  request: AcpIncomingPermissionRequest,
) => Promise<AcpPermissionHandlerResult> | AcpPermissionHandlerResult;

export type AcpSessionStatus =
  | 'idle'
  | 'running'
  | 'awaiting_permission'
  | 'cancelling'
  | 'closed';

export interface AcpSessionSnapshot {
  readonly sessionId: string;
  readonly cwd: string;
  readonly status: AcpSessionStatus;
  readonly title: string | null;
  readonly currentModeId: string | null;
  readonly currentModelId: string | null;
  readonly availableModels: readonly AcpModelOption[];
  readonly availableModes: readonly AcpModeOption[];
  readonly configOptions: readonly AcpConfigOption[];
  readonly tier: AcpTierInfo | null;
  readonly contextUsage: Readonly<{ used: number; size: number }> | null;
  readonly lastTurn: Readonly<{ stopReason: string; usage?: AcpUsage }> | null;
  readonly activeTurnCount: number;
  readonly pendingPermissionIds: readonly AcpJsonRpcId[];
  readonly toolCalls: readonly AcpToolCallPayload[];
}

interface PendingClientRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  method: string;
  signal?: AbortSignal;
  abortHandler?: () => void;
}

interface PendingPermissionEntry {
  requestId: AcpJsonRpcId;
  sessionId: string;
  controller: AbortController;
  suppressed: boolean;
}

interface MutableSessionState {
  sessionId: string;
  cwd: string;
  status: AcpSessionStatus;
  title: string | null;
  currentModeId: string | null;
  currentModelId: string | null;
  availableModels: AcpModelOption[];
  availableModes: AcpModeOption[];
  configOptions: AcpConfigOption[];
  tier: AcpTierInfo | null;
  contextUsage: { used: number; size: number } | null;
  lastTurn: { stopReason: string; usage?: AcpUsage } | null;
  activeTurnCount: number;
  pendingPermissionIds: Set<AcpJsonRpcId>;
  toolCalls: Map<string, AcpToolCallPayload>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isValidRpcId(value: unknown): value is AcpJsonRpcId {
  return typeof value === 'number' || typeof value === 'string';
}

function validateInitializeResult(raw: unknown): AcpInitializeResult {
  if (!isPlainObject(raw)) {
    throw new AntigravityProtocolVersionError('initialize result is not an object');
  }
  const protocolVersion = raw.protocolVersion;
  const agentInfo = raw.agentInfo;
  if (protocolVersion !== ANTIGRAVITY_ACP_PROTOCOL_VERSION) {
    throw new AntigravityProtocolVersionError(
      `unsupported protocolVersion: ${String(protocolVersion)}`,
      { protocolVersion, agentInfo },
    );
  }
  if (
    !isPlainObject(agentInfo)
    || typeof agentInfo.name !== 'string'
    || agentInfo.name.trim().length === 0
    || typeof agentInfo.version !== 'string'
    || agentInfo.version.trim().length === 0
  ) {
    throw new AntigravityProtocolVersionError(
      'missing or invalid agentInfo',
      { protocolVersion, agentInfo },
    );
  }
  return raw as unknown as AcpInitializeResult;
}

function mergeToolCall(
  existing: AcpToolCallPayload | undefined,
  incoming: AcpToolCallPayload,
): AcpToolCallPayload {
  if (!existing) return { ...incoming };
  return {
    ...existing,
    ...incoming,
    content: incoming.content ?? existing.content,
    locations: incoming.locations ?? existing.locations,
    rawInput: incoming.rawInput ?? existing.rawInput,
    rawOutput: incoming.rawOutput ?? existing.rawOutput,
  };
}

export class AntigravityAcpClient {
  private nextId = 1;
  private readonly pending = new Map<AcpJsonRpcId, PendingClientRequest>();
  private readonly notificationHandlers = new Map<string, Set<(params: unknown) => void>>();
  private readonly anyNotificationHandlers = new Set<(method: string, params: unknown) => void>();
  private readonly sessionUpdateHandlers = new Map<string, Set<(update: AcpSessionUpdate) => void>>();
  private readonly anySessionUpdateHandlers = new Set<(sessionId: string, update: AcpSessionUpdate) => void>();
  private readonly serverRequestHandlers = new Map<string, AcpServerRequestHandler>();
  private readonly closeListeners = new Set<(reason: Error) => void>();
  private readonly sessions = new Map<string, MutableSessionState>();
  private readonly pendingPermissions = new Map<string, PendingPermissionEntry>();

  private unsubscribeMessage: (() => void) | null = null;
  private unsubscribeClose: (() => void) | null = null;
  private initializeResult: AcpInitializeResult | null = null;
  private initializePromise: Promise<AcpInitializeResult> | null = null;
  private closed = false;
  private closeReason: Error | null = null;
  private readonly defaultTimeoutMs: number;

  constructor(
    private readonly transport: AntigravityAcpTransport,
    private readonly opts: AntigravityClientOptions,
  ) {
    this.defaultTimeoutMs = opts.requestTimeoutMs ?? 30_000;
  }

  get initialized(): boolean {
    return this.initializeResult !== null;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get serverInfo(): AcpInitializeResult | null {
    return this.initializeResult;
  }

  get pendingRequestCount(): number {
    return this.pending.size;
  }

  hasActiveTurns(): boolean {
    for (const session of this.sessions.values()) {
      if (session.activeTurnCount > 0 || session.pendingPermissionIds.size > 0) {
        return true;
      }
    }
    return false;
  }

  hasActiveWork(): boolean {
    return this.pending.size > 0 || this.pendingPermissions.size > 0 || this.hasActiveTurns();
  }

  onClose(handler: (reason: Error) => void): () => void {
    if (this.closed) {
      handler(this.closeReason ?? new Error('Antigravity ACP connection closed'));
      return () => { /* already closed */ };
    }
    this.closeListeners.add(handler);
    return () => {
      this.closeListeners.delete(handler);
    };
  }

  private attach(): void {
    if (this.unsubscribeMessage) return;
    this.unsubscribeMessage = this.transport.onMessage((line) => this.handleLine(line));
    if (this.transport.onClose) {
      this.unsubscribeClose = this.transport.onClose((reason) => this.handleClose(reason));
    }
  }

  private handleClose(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    const error = reason ?? new Error('Antigravity ACP connection closed');
    this.closeReason = error;

    for (const [id, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      if (pending.signal && pending.abortHandler) {
        pending.signal.removeEventListener('abort', pending.abortHandler);
      }
      this.pending.delete(id);
      pending.reject(error);
    }

    for (const [key, entry] of this.pendingPermissions) {
      entry.suppressed = true;
      this.pendingPermissions.delete(key);
      const session = this.sessions.get(entry.sessionId);
      session?.pendingPermissionIds.delete(entry.requestId);
      entry.controller.abort(error);
    }

    for (const listener of [...this.closeListeners]) {
      try { listener(error); } catch { /* isolate subscriber errors */ }
    }
  }

  // ── ACP lifecycle & session operations ───────────────────────────

  async initialize(options: AntigravityRequestOptions = {}): Promise<AcpInitializeResult> {
    if (this.initializeResult) return this.initializeResult;
    if (this.initializePromise) return this.initializePromise;

    this.attach();
    const params: AcpInitializeParams = {
      protocolVersion: ANTIGRAVITY_ACP_PROTOCOL_VERSION,
      clientCapabilities: ANTIGRAVITY_CLIENT_CAPABILITIES,
      clientInfo: {
        name: ANTIGRAVITY_CLIENT_INFO_NAME,
        title: ANTIGRAVITY_CLIENT_INFO_TITLE,
        version: this.opts.version,
      },
    };

    const run = (async () => {
      const raw = await this.request<unknown>('initialize', params, options);
      const validated = validateInitializeResult(raw);
      this.initializeResult = validated;
      return validated;
    })();

    this.initializePromise = run;
    try {
      return await run;
    } catch (err) {
      if (this.initializePromise === run) {
        this.initializePromise = null;
      }
      throw err;
    }
  }

  async createSession(
    cwd: string,
    options: AntigravityRequestOptions = {},
  ): Promise<AcpSessionOpenResult> {
    const result = await this.request<AcpSessionOpenResult>(
      'session/new',
      { cwd, mcpServers: [] },
      options,
    );
    this.upsertSessionFromOpenResult(cwd, result);
    return result;
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options: AntigravityRequestOptions = {},
  ): Promise<AcpSessionOpenResult> {
    const result = await this.request<AcpSessionOpenResult>(
      'session/resume',
      { sessionId, cwd, mcpServers: [] },
      options,
    );
    this.upsertSessionFromOpenResult(cwd, result);
    return result;
  }

  async closeSession(
    sessionId: string,
    options: AntigravityRequestOptions = {},
  ): Promise<void> {
    this.suppressPendingPermissionsForSession(sessionId, 'session_closed');
    await this.request<Record<string, never>>('session/close', { sessionId }, options);
    const session = this.sessions.get(sessionId);
    if (session) {
      session.status = 'closed';
      session.activeTurnCount = 0;
    }
  }

  async prompt(
    sessionId: string,
    prompt: AcpPromptBlock[],
    options: AntigravityRequestOptions = {},
  ): Promise<AcpPromptResult> {
    const session = this.ensureSessionRecord(sessionId, '');
    session.activeTurnCount += 1;
    session.toolCalls.clear();
    session.status = 'running';

    try {
      // Turns can run long tool executions or wait for user approval; default
      // to no RPC timeout unless the caller explicitly supplies one.
      const result = await this.request<AcpPromptResult>(
        'session/prompt',
        { sessionId, prompt },
        { ...options, timeoutMs: options.timeoutMs ?? 0 },
      );
      session.lastTurn = {
        stopReason: result.stopReason,
        ...(result.usage ? { usage: result.usage } : {}),
      };
      return result;
    } finally {
      session.activeTurnCount = Math.max(0, session.activeTurnCount - 1);
      this.suppressPendingPermissionsForSession(sessionId, 'turn_ended');
      // `closeSession()` may have transitioned `session.status` while awaiting.
      if ((session.status as AcpSessionStatus) !== 'closed') {
        session.status = session.activeTurnCount > 0 ? 'running' : 'idle';
      }
    }
  }

  async cancelSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session && (session.activeTurnCount > 0 || session.pendingPermissionIds.size > 0)) {
      session.status = 'cancelling';
    }
    this.suppressPendingPermissionsForSession(sessionId, 'session_cancelled');
    await this.notify('session/cancel', { sessionId });
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
    options: AntigravityRequestOptions = {},
  ): Promise<AcpSetConfigOptionResult> {
    const result = await this.request<AcpSetConfigOptionResult>(
      'session/set_config_option',
      { sessionId, configId, value },
      options,
    );
    const session = this.sessions.get(sessionId);
    if (session && Array.isArray(result?.configOptions)) {
      this.applyConfigOptions(session, result.configOptions);
    }
    return result;
  }

  async setMode(
    sessionId: string,
    modeId: string,
    options: AntigravityRequestOptions = {},
  ): Promise<void> {
    await this.request<Record<string, never>>(
      'session/set_mode',
      { sessionId, modeId },
      options,
    );
    const session = this.sessions.get(sessionId);
    if (session) {
      session.currentModeId = modeId;
    }
  }

  async setModel(
    sessionId: string,
    modelId: string,
    options: AntigravityRequestOptions = {},
  ): Promise<void> {
    await this.request<Record<string, never>>(
      'session/set_model',
      { sessionId, modelId },
      options,
    );
    const session = this.sessions.get(sessionId);
    if (session) {
      session.currentModelId = modelId;
    }
  }

  getSessionState(sessionId: string): AcpSessionSnapshot | null {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    return {
      sessionId: s.sessionId,
      cwd: s.cwd,
      status: s.status,
      title: s.title,
      currentModeId: s.currentModeId,
      currentModelId: s.currentModelId,
      availableModels: [...s.availableModels],
      availableModes: [...s.availableModes],
      configOptions: s.configOptions.map((opt) => ({
        ...opt,
        options: [...opt.options],
      })),
      tier: s.tier ? { ...s.tier } : null,
      contextUsage: s.contextUsage ? { ...s.contextUsage } : null,
      lastTurn: s.lastTurn
        ? {
            stopReason: s.lastTurn.stopReason,
            ...(s.lastTurn.usage ? { usage: { ...s.lastTurn.usage } } : {}),
          }
        : null,
      activeTurnCount: s.activeTurnCount,
      pendingPermissionIds: [...s.pendingPermissionIds],
      toolCalls: [...s.toolCalls.values()].map((tc) => ({ ...tc })),
    };
  }

  // ── Low-level JSON-RPC primitives ────────────────────────────────

  request<TResult>(
    method: string,
    params?: unknown,
    options: AntigravityRequestOptions = {},
  ): Promise<TResult> {
    if (!this.unsubscribeMessage) this.attach();
    if (this.closed) {
      return Promise.reject(this.closeReason ?? new Error('Antigravity ACP connection closed'));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new AntigravityRequestAbortedError(method));
    }

    this.opts.onActivity?.();

    return new Promise<TResult>((resolve, reject) => {
      const id = this.nextId++;
      const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
      const cleanup = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.signal && entry.abortHandler) {
          entry.signal.removeEventListener('abort', entry.abortHandler);
        }
        this.pending.delete(id);
      };

      const abortHandler = options.signal
        ? () => {
            if (!this.pending.has(id)) return;
            cleanup();
            reject(new AntigravityRequestAbortedError(method));
          }
        : undefined;

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              cleanup();
              reject(new Error(`Antigravity ACP RPC timeout: ${method} (>${timeoutMs}ms)`));
            }, timeoutMs)
          : null;

      this.pending.set(id, {
        resolve: (value) => resolve(value as TResult),
        reject,
        timer,
        method,
        signal: options.signal,
        abortHandler,
      });

      if (options.signal && abortHandler) {
        options.signal.addEventListener('abort', abortHandler, { once: true });
        if (options.signal.aborted) {
          abortHandler();
          return;
        }
      }

      const message: AcpJsonRpcRequest = {
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      };

      void Promise.resolve(this.transport.send(JSON.stringify(message))).catch((err) => {
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  async notify(method: string, params?: unknown): Promise<void> {
    if (!this.unsubscribeMessage) this.attach();
    if (this.closed) {
      throw this.closeReason ?? new Error('Antigravity ACP connection closed');
    }
    this.opts.onActivity?.();
    const message: AcpJsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    await this.transport.send(JSON.stringify(message));
  }

  onNotification(method: string, handler: (params: unknown) => void): () => void {
    let set = this.notificationHandlers.get(method);
    if (!set) {
      set = new Set();
      this.notificationHandlers.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  onAnyNotification(handler: (method: string, params: unknown) => void): () => void {
    this.anyNotificationHandlers.add(handler);
    return () => {
      this.anyNotificationHandlers.delete(handler);
    };
  }

  onSessionUpdate(
    sessionId: string,
    handler: (update: AcpSessionUpdate) => void,
  ): () => void {
    let set = this.sessionUpdateHandlers.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionUpdateHandlers.set(sessionId, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) {
        this.sessionUpdateHandlers.delete(sessionId);
      }
    };
  }

  onAnySessionUpdate(
    handler: (sessionId: string, update: AcpSessionUpdate) => void,
  ): () => void {
    this.anySessionUpdateHandlers.add(handler);
    return () => {
      this.anySessionUpdateHandlers.delete(handler);
    };
  }

  onServerRequest<TParams = unknown, TResult = unknown>(
    method: string,
    handler: AcpServerRequestHandler<TParams, TResult>,
  ): () => void {
    this.serverRequestHandlers.set(method, handler as AcpServerRequestHandler);
    return () => {
      if (this.serverRequestHandlers.get(method) === (handler as AcpServerRequestHandler)) {
        this.serverRequestHandlers.delete(method);
      }
    };
  }

  /**
   * Register the high-level permission handler for `session/request_permission`.
   *
   * Tracks pending permissions in the session state machine and automatically
   * suppresses sending a response if `cancelSession(sessionId)` or transport
   * close occurs while the user decision is pending.
   *
   * Never auto-approves on its own — every decision comes from `handler`.
   */
  onPermissionRequest(handler: AcpPermissionHandler): () => void {
    return this.onServerRequest<AcpRequestPermissionParams, AcpRequestPermissionResult>(
      'session/request_permission',
      async (params, { id }) => {
        const sessionId = params.sessionId;
        const key = this.permissionKey(sessionId, id);
        const controller = new AbortController();
        const entry: PendingPermissionEntry = {
          requestId: id,
          sessionId,
          controller,
          suppressed: false,
        };
        this.pendingPermissions.set(key, entry);

        const session = this.ensureSessionRecord(sessionId, '');
        session.pendingPermissionIds.add(id);
        if (params.toolCall?.toolCallId) {
          session.toolCalls.set(
            params.toolCall.toolCallId,
            mergeToolCall(session.toolCalls.get(params.toolCall.toolCallId), params.toolCall),
          );
        }
        if (session.status !== 'closed' && session.status !== 'cancelling') {
          session.status = 'awaiting_permission';
        }

        try {
          const decision = await handler({
            requestId: id,
            sessionId,
            toolCall: params.toolCall,
            options: params.options,
            signal: controller.signal,
          });
          if (entry.suppressed || this.closed || decision === 'cancelled') {
            return ACP_SUPPRESS_RESPONSE;
          }
          return { outcome: decision };
        } catch (err) {
          if (entry.suppressed || this.closed || controller.signal.aborted) {
            return ACP_SUPPRESS_RESPONSE;
          }
          throw err;
        } finally {
          this.pendingPermissions.delete(key);
          session.pendingPermissionIds.delete(id);
          if (
            session.status === 'awaiting_permission'
            && session.pendingPermissionIds.size === 0
          ) {
            session.status = session.activeTurnCount > 0 ? 'running' : 'idle';
          }
        }
      },
    );
  }

  async dispose(): Promise<void> {
    this.unsubscribeMessage?.();
    this.unsubscribeMessage = null;
    this.unsubscribeClose?.();
    this.unsubscribeClose = null;
    this.handleClose(new Error('Antigravity ACP client disposed'));
    await this.transport.close();
  }

  // ── Session state machine helpers ────────────────────────────────

  private permissionKey(sessionId: string, requestId: AcpJsonRpcId): string {
    return `${sessionId}:${String(requestId)}`;
  }

  private suppressPendingPermissionsForSession(sessionId: string, reason: string): void {
    const session = this.sessions.get(sessionId);
    for (const [key, entry] of this.pendingPermissions) {
      if (entry.sessionId !== sessionId) continue;
      entry.suppressed = true;
      this.pendingPermissions.delete(key);
      session?.pendingPermissionIds.delete(entry.requestId);
      entry.controller.abort(reason);
    }
  }

  private ensureSessionRecord(sessionId: string, cwd: string): MutableSessionState {
    let existing = this.sessions.get(sessionId);
    if (!existing) {
      existing = {
        sessionId,
        cwd,
        status: 'idle',
        title: null,
        currentModeId: null,
        currentModelId: null,
        availableModels: [],
        availableModes: [],
        configOptions: [],
        tier: null,
        contextUsage: null,
        lastTurn: null,
        activeTurnCount: 0,
        pendingPermissionIds: new Set(),
        toolCalls: new Map(),
      };
      this.sessions.set(sessionId, existing);
    } else if (cwd && !existing.cwd) {
      existing.cwd = cwd;
    }
    return existing;
  }

  private upsertSessionFromOpenResult(cwd: string, result: AcpSessionOpenResult): void {
    const session = this.ensureSessionRecord(result.sessionId, cwd);
    session.cwd = cwd;
    session.status = 'idle';
    if (result.models) {
      session.availableModels = [...result.models.availableModels];
      session.currentModelId = result.models.currentModelId;
    }
    if (result.modes) {
      session.availableModes = [...result.modes.availableModes];
      session.currentModeId = result.modes.currentModeId;
    }
    if (result.configOptions) {
      this.applyConfigOptions(session, result.configOptions);
    }
    if (result._meta?.antigravity?.tier) {
      session.tier = { ...result._meta.antigravity.tier };
    }
  }

  private applyConfigOptions(
    session: MutableSessionState,
    configOptions: AcpConfigOption[],
  ): void {
    session.configOptions = configOptions.map((opt) => ({
      ...opt,
      options: [...opt.options],
    }));
    const modeOption = configOptions.find((opt) => opt.id === 'mode');
    if (modeOption && typeof modeOption.currentValue === 'string') {
      session.currentModeId = modeOption.currentValue;
    }
  }

  private applySessionUpdate(sessionId: string, update: AcpSessionUpdate): void {
    const session = this.ensureSessionRecord(sessionId, '');
    switch (update.sessionUpdate) {
      case 'session_info_update': {
        if (typeof update.title === 'string') {
          session.title = update.title;
        }
        break;
      }
      case 'usage_update': {
        if (typeof update.used === 'number' && typeof update.size === 'number') {
          session.contextUsage = { used: update.used, size: update.size };
        }
        break;
      }
      case 'config_option_update': {
        if (Array.isArray(update.configOptions)) {
          this.applyConfigOptions(session, update.configOptions as AcpConfigOption[]);
        }
        break;
      }
      case 'current_mode_update': {
        if (typeof update.currentModeId === 'string') {
          session.currentModeId = update.currentModeId;
        }
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const payload = update as AcpToolCallPayload;
        if (typeof payload.toolCallId === 'string' && payload.toolCallId.length > 0) {
          session.toolCalls.set(
            payload.toolCallId,
            mergeToolCall(session.toolCalls.get(payload.toolCallId), payload),
          );
        }
        break;
      }
      default:
        break;
    }
  }

  // ── Wire-level message router ────────────────────────────────────

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    this.opts.onActivity?.();

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const bytes = Buffer.byteLength(trimmed, 'utf8');
      this.opts.onMalformedLine?.(bytes);
      console.warn('[antigravity.acp] malformed JSON-RPC line', { bytes });
      return;
    }

    if (!isPlainObject(parsed)) {
      const bytes = Buffer.byteLength(trimmed, 'utf8');
      this.opts.onMalformedLine?.(bytes);
      console.warn('[antigravity.acp] non-object JSON-RPC frame ignored', { bytes });
      return;
    }

    const msg = parsed as unknown as AcpJsonRpcMessage;
    const hasId = 'id' in parsed && isValidRpcId(parsed.id);

    if (hasId && ('result' in parsed || 'error' in parsed)) {
      this.routeResponse(msg as AcpJsonRpcResponse);
      return;
    }

    if (
      hasId
      && typeof parsed.method === 'string'
      && !('result' in parsed)
      && !('error' in parsed)
    ) {
      this.routeServerRequest(msg as AcpJsonRpcRequest);
      return;
    }

    if (!hasId && typeof parsed.method === 'string') {
      this.routeNotification(msg as AcpJsonRpcNotification);
      return;
    }

    console.warn('[antigravity.acp] unsupported JSON-RPC frame shape');
  }

  private routeResponse(message: AcpJsonRpcResponse): void {
    const pending = this.pending.get(message.id);
    if (!pending) return;

    this.pending.delete(message.id);
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.signal && pending.abortHandler) {
      pending.signal.removeEventListener('abort', pending.abortHandler);
    }

    if ('error' in message) {
      pending.reject(
        new AntigravityRpcError({
          code: message.error.code,
          message: message.error.message,
          data: message.error.data,
        }),
      );
      return;
    }

    pending.resolve(message.result);
  }

  private routeServerRequest(message: AcpJsonRpcRequest): void {
    const handler = this.serverRequestHandlers.get(message.method);
    if (!handler) {
      console.warn('[antigravity.acp] server request with no handler', { method: message.method });
      void this.sendResponse(message.id, {
        error: { code: -32601, message: `No handler registered for ${message.method}` },
      });
      return;
    }

    void (async () => {
      try {
        const result = await handler(message.params, {
          id: message.id,
          method: message.method,
        });
        if (result === ACP_SUPPRESS_RESPONSE || this.closed) return;
        await this.sendResponse(message.id, { result });
      } catch (err) {
        if (this.closed) return;
        if (err instanceof AntigravityRpcError) {
          await this.sendResponse(message.id, {
            error: {
              code: err.code,
              message: err.message,
              ...(err.data !== undefined ? { data: err.data } : {}),
            },
          });
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          await this.sendResponse(message.id, {
            error: { code: -32603, message: msg },
          });
        }
      }
    })();
  }

  private async sendResponse(
    id: AcpJsonRpcId,
    body: { result: unknown } | { error: { code: number; message: string; data?: unknown } },
  ): Promise<void> {
    if (this.closed) return;
    this.opts.onActivity?.();
    await this.transport.send(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
  }

  private routeNotification(message: AcpJsonRpcNotification): void {
    if (message.method === 'session/update' && isPlainObject(message.params)) {
      const params = message.params as unknown as AcpSessionUpdateNotificationParams;
      if (typeof params.sessionId === 'string' && isPlainObject(params.update)) {
        this.applySessionUpdate(params.sessionId, params.update);
        const perSession = this.sessionUpdateHandlers.get(params.sessionId);
        if (perSession && perSession.size > 0) {
          for (const handler of perSession) {
            try {
              handler(params.update);
            } catch (err) {
              console.warn('[antigravity.acp] session update handler threw', {
                sessionUpdate: params.update.sessionUpdate,
                err,
              });
            }
          }
        }
        if (this.anySessionUpdateHandlers.size > 0) {
          for (const handler of this.anySessionUpdateHandlers) {
            try {
              handler(params.sessionId, params.update);
            } catch (err) {
              console.warn('[antigravity.acp] wildcard session update handler threw', {
                sessionUpdate: params.update.sessionUpdate,
                err,
              });
            }
          }
        }
      }
    }

    const handlers = this.notificationHandlers.get(message.method);
    if (handlers && handlers.size > 0) {
      for (const handler of handlers) {
        try {
          handler(message.params);
        } catch (err) {
          console.warn('[antigravity.acp] notification handler threw', {
            method: message.method,
            err,
          });
        }
      }
    }

    if (this.anyNotificationHandlers.size > 0) {
      for (const handler of this.anyNotificationHandlers) {
        try {
          handler(message.method, message.params);
        } catch (err) {
          console.warn('[antigravity.acp] wildcard notification handler threw', {
            method: message.method,
            err,
          });
        }
      }
    }
  }
}
