/**
 * Antigravity AgentRuntime driver.
 *
 * Bridges CodePilot's `AgentRuntime` SSE stream contract to an unmodified
 * user-installed `agy acp` subprocess managed by `AntigravityProcessManager`.
 *
 * Compliance invariants:
 * - Never injects custom system instructions, CodePilot MCP servers, tools, or CodePilot DB
 *   history into `agy`.
 * - Enforces U1 (`antigravity_account` only) and U2 (`gemini-*` models only).
 * - Routes per-session `session/update` notifications and
 *   `session/request_permission` callbacks strictly by `acpSessionId` so
 *   concurrent chats on the same `agy acp` process never cross-talk.
 * - Uses `SingleOwnerStreamWriter` so cancel/exit callbacks never write to a
 *   closed stream controller.
 */

import type { FileAttachment } from '@/types';
import type { AgentRuntime, RuntimeStreamOptions } from '@/lib/runtime/types';
import { SingleOwnerStreamWriter } from '@/lib/single-owner-stream-writer';
import { updateSessionTitle } from '@/lib/db';
import { isServerRecoverySafeMode } from '../server-recovery-safe-mode';
import type { AntigravityProcessProfile } from './args';
import {
  type AcpIncomingPermissionRequest,
  type AcpPermissionHandler,
  type AcpPermissionHandlerResult,
  AntigravityAcpClient,
  AntigravityProtocolVersionError,
  AntigravityRpcError,
} from './acp-client';
import { buildAntigravityPromptBlocks } from './attachments';
import { findAntigravityBinary } from './binary-discovery';
import {
  ANTIGRAVITY_PERMISSION_DENIED_TURN_NOTICE,
  antigravityRunEventToSseLine,
  buildAntigravityResultSseLine,
  createAntigravityMapperState,
  mapAntigravitySessionUpdate,
} from './event-mapper';
import {
  ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
  clearAntigravitySessionConfigOptions,
  getAntigravityThoughtLevelsForModel,
  isAllowedAntigravityModelId,
  recordAntigravitySessionConfigOptions,
} from './models';
import {
  handleAntigravityPermissionRequest,
  type AntigravityPermissionBridgeDeps,
} from './permission-bridge';
import {
  resolveAntigravityPermissionTarget,
  transitionAntigravitySessionPermission,
  type AcpModeId,
} from './permission-mode';
import {
  disposeAntigravityAcpProcesses,
  getAntigravityAcpClient,
} from './process-manager';
import type {
  AcpAvailableCommand,
  AcpConfigOption,
} from './types';

export interface ActiveAntigravityTurn {
  readonly abortController: AbortController;
  cancelRequested: boolean;
}

export interface AntigravityLiveSessionState {
  acpSessionId: string;
  cwd: string;
  profile: AntigravityProcessProfile;
  acpMode: AcpModeId;
  configOptions: readonly AcpConfigOption[];
  availableCommands: readonly AcpAvailableCommand[];
  activeTurn: ActiveAntigravityTurn | null;
}

const LIVE_SESSIONS_KEY = Symbol.for('codepilot.antigravity.live-sessions.v1');

function getGlobalLiveSessions(): Map<string, AntigravityLiveSessionState> {
  const holder = globalThis as typeof globalThis & {
    [LIVE_SESSIONS_KEY]?: Map<string, AntigravityLiveSessionState>;
  };
  if (!holder[LIVE_SESSIONS_KEY]) {
    holder[LIVE_SESSIONS_KEY] = new Map();
  }
  return holder[LIVE_SESSIONS_KEY]!;
}

/**
 * Per-client permission dispatcher so multiple concurrent chat sessions sharing
 * one `agy acp` process each receive only their own `session/request_permission`
 * requests without overwriting each other's handler.
 */
const clientPermissionDispatchers = new WeakMap<
  AntigravityAcpClient,
  Map<string, AcpPermissionHandler>
>();

function registerClientPermissionRoute(
  client: AntigravityAcpClient,
  acpSessionId: string,
  handler: AcpPermissionHandler,
): () => void {
  let routes = clientPermissionDispatchers.get(client);
  if (!routes) {
    routes = new Map<string, AcpPermissionHandler>();
    clientPermissionDispatchers.set(client, routes);
    client.onPermissionRequest(async (req: AcpIncomingPermissionRequest): Promise<AcpPermissionHandlerResult> => {
      const target = routes!.get(req.sessionId);
      if (!target) {
        throw new Error(`No active Antigravity permission handler for session ${req.sessionId}`);
      }
      return target(req);
    });
  }
  routes.set(acpSessionId, handler);
  return () => {
    if (routes!.get(acpSessionId) === handler) {
      routes!.delete(acpSessionId);
    }
  };
}

function getCurrentConfigValue(
  configOptions: readonly AcpConfigOption[],
  id: string,
): string | undefined {
  return configOptions.find((o) => o.id === id)?.currentValue;
}

async function syncModelAndEffortIfNeeded(args: {
  client: AntigravityAcpClient;
  chatSessionId: string;
  acpSessionId: string;
  requestedModel?: string;
  requestedEffort?: string;
  currentConfigOptions: readonly AcpConfigOption[];
}): Promise<readonly AcpConfigOption[]> {
  let configOptions = args.currentConfigOptions;
  const requestedModel = args.requestedModel?.trim();

  if (requestedModel) {
    if (!isAllowedAntigravityModelId(requestedModel)) {
      throw new Error(`Antigravity 运行时仅支持 Gemini 模型，已拒绝 "${requestedModel}"。`);
    }

    const modelOption = configOptions.find((o) => o.id === 'model' || o.category === 'model');
    const isBaseModelOption = Boolean(
      modelOption?.options.some((opt) => opt.value === requestedModel),
    );
    const currentBaseModel = modelOption?.currentValue;

    if (isBaseModelOption) {
      if (currentBaseModel !== requestedModel) {
        const res = await args.client.setConfigOption(args.acpSessionId, 'model', requestedModel);
        if (Array.isArray(res.configOptions) && res.configOptions.length > 0) {
          configOptions = res.configOptions;
          recordAntigravitySessionConfigOptions(args.chatSessionId, configOptions);
        }
      }
    } else if (!currentBaseModel || !requestedModel.startsWith(`${currentBaseModel}-`)) {
      // Variant model ID (e.g. `gemini-4-carbon-low` from `agy models`) — use `session/set_model`.
      await args.client.setModel(args.acpSessionId, requestedModel);
    }
  }

  const requestedEffort = args.requestedEffort?.trim();
  if (requestedEffort && configOptions.length > 0) {
    const activeModel = getCurrentConfigValue(configOptions, 'model');
    if (activeModel) {
      const thought = getAntigravityThoughtLevelsForModel(configOptions, activeModel);
      if (
        thought
        && thought.levels.includes(requestedEffort)
        && thought.currentValue !== requestedEffort
      ) {
        const res = await args.client.setConfigOption(
          args.acpSessionId,
          'thought_level',
          requestedEffort,
        );
        if (Array.isArray(res.configOptions) && res.configOptions.length > 0) {
          configOptions = res.configOptions;
          recordAntigravitySessionConfigOptions(args.chatSessionId, configOptions);
        }
      }
    }
  }

  return configOptions;
}

function formatAntigravityError(err: unknown): string {
  if (err instanceof AntigravityProtocolVersionError) {
    return err.message;
  }
  if (err instanceof AntigravityRpcError) {
    if (err.isAuthRequired) {
      return 'Antigravity 尚未登录，请在终端运行 `agy` 完成登录后重试。';
    }
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

export interface AntigravityRuntimeDeps {
  getClient?: (profile: AntigravityProcessProfile) => Promise<AntigravityAcpClient>;
  isAvailable?: () => boolean;
  disposeProcesses?: () => Promise<void>;
  updateTitle?: (chatSessionId: string, title: string) => boolean;
  liveSessions?: Map<string, AntigravityLiveSessionState>;
  permissionDeps?: AntigravityPermissionBridgeDeps;
}

export function createAntigravityRuntime(deps: AntigravityRuntimeDeps = {}): AgentRuntime {
  const getClient: (profile: AntigravityProcessProfile) => Promise<AntigravityAcpClient> =
    deps.getClient ?? (async (profile) => (await getAntigravityAcpClient(profile)).client);
  const checkAvailable = deps.isAvailable ?? (() => {
    if (isServerRecoverySafeMode()) return false;
    return findAntigravityBinary() !== null;
  });
  const disposeAll = deps.disposeProcesses ?? disposeAntigravityAcpProcesses;
  const persistTitle = deps.updateTitle ?? ((chatSessionId: string, title: string) => {
    try {
      return updateSessionTitle(chatSessionId, title, 'generated', {
        expectOrigin: ['placeholder', 'fallback', 'generated'],
      });
    } catch {
      return false;
    }
  });
  const liveSessions = deps.liveSessions ?? getGlobalLiveSessions();

  function cancelSessionTurn(chatSessionId: string): void {
    const live = liveSessions.get(chatSessionId);
    if (!live?.activeTurn) return;
    live.activeTurn.cancelRequested = true;
    if (!live.activeTurn.abortController.signal.aborted) {
      live.activeTurn.abortController.abort(new Error('Antigravity turn cancelled'));
    }
    const { acpSessionId, profile } = live;
    void (async () => {
      try {
        const client = await getClient(profile);
        await client.cancelSession(acpSessionId);
      } catch (err) {
        console.debug('[antigravity.runtime] session/cancel failed (best-effort):', err);
      }
    })();
  }

  return {
    id: 'antigravity_runtime',
    displayName: 'Antigravity',
    description: 'Run user-installed Antigravity CLI (agy) via ACP',

    stream(options: RuntimeStreamOptions): ReadableStream<string> {
      const chatSessionId = options.sessionId;
      const writer = new SingleOwnerStreamWriter<string>();
      const turnAbortController = new AbortController();

      const onParentAbort = () => {
        cancelSessionTurn(chatSessionId);
      };
      if (options.abortController) {
        if (options.abortController.signal.aborted) {
          turnAbortController.abort(options.abortController.signal.reason);
        } else {
          options.abortController.signal.addEventListener('abort', onParentAbort, { once: true });
        }
      }

      return new ReadableStream<string>({
        start(controller) {
          writer.attach(controller);
          const unsubscribers: Array<() => void> = [];

          const finishStream = (errorMessage?: string) => {
            for (const unsub of unsubscribers.splice(0)) {
              try { unsub(); } catch { /* ignore */ }
            }
            if (options.abortController) {
              options.abortController.signal.removeEventListener('abort', onParentAbort);
            }
            const live = liveSessions.get(chatSessionId);
            if (live?.activeTurn?.abortController === turnAbortController) {
              live.activeTurn = null;
            }
            if (errorMessage) {
              writer.enqueue(`data: ${JSON.stringify({ type: 'error', data: errorMessage })}\n\n`);
            }
            writer.enqueue(`data: ${JSON.stringify({ type: 'done', data: '' })}\n\n`);
            writer.close();
          };

          void (async () => {
            try {
              // Policy U1: only `antigravity_account` is allowed on Antigravity Runtime.
              const requestedProviderId = (options.providerId ?? options.sessionProviderId ?? '').trim();
              if (requestedProviderId && requestedProviderId !== ANTIGRAVITY_ACCOUNT_PROVIDER_ID) {
                throw new Error(
                  `Antigravity 运行时仅支持自带账号（${ANTIGRAVITY_ACCOUNT_PROVIDER_ID}），不支持服务商 "${requestedProviderId}"。`,
                );
              }

              // Policy U2: only `gemini-*` models are allowed.
              if (options.model && !isAllowedAntigravityModelId(options.model)) {
                throw new Error(
                  `Antigravity 运行时仅支持 Gemini 模型，已拒绝 "${options.model}"。`,
                );
              }

              // Build verbatim user prompt + attachments BEFORE touching `agy` so
              // unsupported attachments (e.g. audio) fail fast without spawning.
              const runtimeOpts = options.runtimeOptions ?? {};
              const files = Array.isArray(runtimeOpts.files)
                ? (runtimeOpts.files as FileAttachment[])
                : undefined;
              const promptBlocks = buildAntigravityPromptBlocks(options.prompt, files);

              const targetPermission = resolveAntigravityPermissionTarget({
                mode: typeof runtimeOpts.mode === 'string' ? runtimeOpts.mode : undefined,
                permissionProfile:
                  typeof runtimeOpts.permissionProfile === 'string'
                    ? runtimeOpts.permissionProfile
                    : undefined,
                permissionMode: options.permissionMode,
                bypassPermissions: options.bypassPermissions,
              });

              const cwd = options.workingDirectory?.trim() || process.cwd();
              let live = liveSessions.get(chatSessionId);
              let client: AntigravityAcpClient;

              if (!live) {
                client = await getClient(targetPermission.profile);
                const opened = await client.createSession(cwd);
                if (opened.configOptions && opened.configOptions.length > 0) {
                  recordAntigravitySessionConfigOptions(chatSessionId, opened.configOptions);
                }
                if (targetPermission.profile === 'plain' && targetPermission.acpMode !== 'default') {
                  await client.setMode(opened.sessionId, targetPermission.acpMode);
                }
                live = {
                  acpSessionId: opened.sessionId,
                  cwd,
                  profile: targetPermission.profile,
                  acpMode: targetPermission.acpMode,
                  configOptions: opened.configOptions ?? [],
                  availableCommands: [],
                  activeTurn: null,
                };
                liveSessions.set(chatSessionId, live);
              } else {
                const switched = await transitionAntigravitySessionPermission({
                  current: {
                    acpSessionId: live.acpSessionId,
                    cwd: live.cwd,
                    profile: live.profile,
                    acpMode: live.acpMode,
                    activeTurn: live.activeTurn !== null,
                  },
                  target: targetPermission,
                  getClient: (profile) => getClient(profile),
                });
                live.profile = switched.profile;
                live.acpMode = switched.acpMode;
                if (switched.resumedOpen?.configOptions && switched.resumedOpen.configOptions.length > 0) {
                  live.configOptions = switched.resumedOpen.configOptions;
                  recordAntigravitySessionConfigOptions(chatSessionId, live.configOptions);
                }
                client = await getClient(live.profile);
              }

              live.configOptions = await syncModelAndEffortIfNeeded({
                client,
                chatSessionId,
                acpSessionId: live.acpSessionId,
                requestedModel: options.model,
                requestedEffort: options.effort,
                currentConfigOptions: live.configOptions,
              });

              const acpSessionId = live.acpSessionId;
              const mapperState = createAntigravityMapperState();
              const activeTurn: ActiveAntigravityTurn = {
                abortController: turnAbortController,
                cancelRequested: turnAbortController.signal.aborted,
              };
              live.activeTurn = activeTurn;

              if (activeTurn.cancelRequested) {
                finishStream();
                return;
              }

              options.onRuntimeStatusChange?.('running');

              unsubscribers.push(
                client.onSessionUpdate(acpSessionId, (update) => {
                  const mapped = mapAntigravitySessionUpdate(chatSessionId, update, mapperState);
                  for (const item of mapped) {
                    switch (item.kind) {
                      case 'runtime':
                        writer.enqueue(antigravityRunEventToSseLine(item.event));
                        break;
                      case 'thinking':
                        writer.enqueue(
                          `data: ${JSON.stringify({ type: 'thinking', data: item.text })}\n\n`,
                        );
                        break;
                      case 'session_title':
                        persistTitle(chatSessionId, item.title);
                        break;
                      case 'config_options':
                        live!.configOptions = item.configOptions;
                        recordAntigravitySessionConfigOptions(chatSessionId, item.configOptions);
                        break;
                      case 'current_mode':
                        live!.acpMode = item.modeId;
                        break;
                      case 'available_commands':
                        // Recorded silently in v1 (not rendered in UI).
                        live!.availableCommands = item.commands;
                        break;
                    }
                  }
                }),
              );

              unsubscribers.push(
                registerClientPermissionRoute(client, acpSessionId, async (req) => {
                  return handleAntigravityPermissionRequest({
                    chatSessionId,
                    acpSessionId,
                    jsonRpcId: req.requestId,
                    params: {
                      sessionId: req.sessionId,
                      toolCall: req.toolCall,
                      options: req.options,
                    },
                    emitSse: (line) => { writer.enqueue(line); },
                    abortSignal: turnAbortController.signal,
                    onUserDecision: (decision) => {
                      if (decision === 'deny' || decision === 'timeout') {
                        mapperState.sawUserPermissionDenial = true;
                      }
                    },
                    deps: deps.permissionDeps,
                  });
                }),
              );

              // Re-check abort right before sending `session/prompt` to close races.
              if (turnAbortController.signal.aborted) {
                await client.cancelSession(acpSessionId);
                finishStream();
                return;
              }

              const promptResult = await client.prompt(acpSessionId, promptBlocks);

              // Verified `agy` 1.5.21 behavior (`tool-permission-deny.ndjson`):
              // after a user denies a tool permission, `agy` terminates the turn
              // with `end_turn` and emits no model text. Surface an explicit
              // human-readable notice instead of an empty reply or error.
              if (
                mapperState.sawUserPermissionDenial
                && !mapperState.sawAssistantText
                && promptResult.stopReason !== 'cancelled'
              ) {
                writer.enqueue(
                  `data: ${JSON.stringify({
                    type: 'text',
                    data: ANTIGRAVITY_PERMISSION_DENIED_TURN_NOTICE,
                  })}\n\n`,
                );
              }

              writer.enqueue(buildAntigravityResultSseLine(promptResult, mapperState));
              options.onRuntimeStatusChange?.('idle');
              finishStream();
            } catch (err) {
              options.onRuntimeStatusChange?.('idle');
              finishStream(formatAntigravityError(err));
            }
          })();
        },

        cancel() {
          writer.cancel();
          cancelSessionTurn(chatSessionId);
        },
      });
    },

    interrupt(sessionId: string): void {
      cancelSessionTurn(sessionId);
    },

    isAvailable(): boolean {
      return checkAvailable();
    },

    dispose(): void {
      for (const [chatId] of liveSessions) {
        clearAntigravitySessionConfigOptions(chatId);
      }
      liveSessions.clear();
      void disposeAll();
    },
  };
}

export const antigravityRuntime: AgentRuntime = createAntigravityRuntime();
