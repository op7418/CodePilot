/**
 * Antigravity ACP (Agent Client Protocol) v1 types and constants.
 *
 * Shapes are grounded in the captured `agy` 1.5.21 fixtures under
 * `src/__tests__/fixtures/antigravity-acp/`.
 */

export const ANTIGRAVITY_ACP_PROTOCOL_VERSION = 1 as const;
export const ANTIGRAVITY_CLIENT_INFO_NAME = 'codepilot' as const;
export const ANTIGRAVITY_CLIENT_INFO_TITLE = 'CodePilot' as const;
export const ANTIGRAVITY_AUTH_REQUIRED_CODE = -32000 as const;
export const ANTIGRAVITY_UNSUPPORTED_VERSION_MESSAGE =
  'CodePilot 尚未适配这个版本的 agy' as const;

export const ANTIGRAVITY_CLIENT_CAPABILITIES = Object.freeze({
  fs: Object.freeze({
    readTextFile: false as const,
    writeTextFile: false as const,
  }),
  terminal: false as const,
});

// ── JSON-RPC 2.0 wire shapes ────────────────────────────────────────

export type AcpJsonRpcId = number | string;

export interface AcpJsonRpcRequest {
  jsonrpc: '2.0';
  id: AcpJsonRpcId;
  method: string;
  params?: unknown;
}

export interface AcpJsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface AcpJsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export type AcpJsonRpcResponse =
  | { jsonrpc?: '2.0'; id: AcpJsonRpcId; result: unknown }
  | { jsonrpc?: '2.0'; id: AcpJsonRpcId; error: AcpJsonRpcErrorObject };

export type AcpJsonRpcMessage =
  | AcpJsonRpcRequest
  | AcpJsonRpcNotification
  | AcpJsonRpcResponse;

// ── Initialize handshake ────────────────────────────────────────────

export interface AcpClientInfo {
  name: typeof ANTIGRAVITY_CLIENT_INFO_NAME;
  title: typeof ANTIGRAVITY_CLIENT_INFO_TITLE;
  version: string;
}

export interface AcpInitializeParams {
  protocolVersion: typeof ANTIGRAVITY_ACP_PROTOCOL_VERSION;
  clientCapabilities: {
    fs: {
      readTextFile: false;
      writeTextFile: false;
    };
    terminal: false;
  };
  clientInfo: AcpClientInfo;
}

export interface AcpAgentInfo {
  name: string;
  version: string;
}

export interface AcpAuthMethod {
  id: string;
  name?: string;
  description?: string;
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: {
    image?: boolean;
    audio?: boolean;
    embeddedContext?: boolean;
  };
  sessionCapabilities?: Record<string, unknown>;
  auth?: Record<string, unknown>;
  _meta?: {
    antigravity?: {
      tier?: boolean;
    };
  };
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: AcpAgentCapabilities;
  agentInfo: AcpAgentInfo;
  authMethods?: AcpAuthMethod[];
}

// ── Session open / config / models / modes ──────────────────────────

export interface AcpModelOption {
  modelId: string;
  name: string;
}

export interface AcpModeOption {
  id: string;
  name: string;
  description?: string;
}

export interface AcpConfigOptionValue {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue: string;
  options: AcpConfigOptionValue[];
}

export interface AcpTierInfo {
  name: string;
  id: string;
  upgradeUri?: string;
}

export interface AcpSessionOpenResult {
  sessionId: string;
  models?: {
    availableModels: AcpModelOption[];
    currentModelId: string;
  };
  modes?: {
    currentModeId: string;
    availableModes: AcpModeOption[];
  };
  configOptions?: AcpConfigOption[];
  _meta?: {
    antigravity?: {
      tier?: AcpTierInfo;
    };
  };
}

export interface AcpSetConfigOptionResult {
  configOptions: AcpConfigOption[];
}

// ── Prompt & turn results ───────────────────────────────────────────

export type AcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'resource_link'; uri: string; name?: string; mimeType?: string }
  | { type: 'resource'; resource: { uri: string; mimeType?: string; text: string } };

export interface AcpUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface AcpPromptResult {
  stopReason: string;
  usage?: AcpUsage;
}

// ── Tool calls & permissions ────────────────────────────────────────

export interface AcpToolCallLocation {
  path: string;
}

export type AcpToolCallContentItem =
  | { type: 'diff'; path: string; oldText?: string; newText: string }
  | { type: 'content'; content: { type: string; text?: string } }
  | { type: string; [key: string]: unknown };

export interface AcpToolCallPayload {
  toolCallId: string;
  name?: string;
  args?: Record<string, unknown>;
  status?: string;
  kind?: string;
  title?: string;
  locations?: AcpToolCallLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: AcpToolCallContentItem[];
  sessionUpdate?: string;
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind: 'allow_once' | 'reject_once' | string;
}

export interface AcpRequestPermissionParams {
  sessionId: string;
  toolCall: AcpToolCallPayload;
  options: AcpPermissionOption[];
}

export interface AcpPermissionOutcome {
  outcome: 'selected';
  optionId: string;
}

export interface AcpRequestPermissionResult {
  outcome: AcpPermissionOutcome;
}

// ── Session update notifications ────────────────────────────────────

export interface AcpAvailableCommand {
  name: string;
  description?: string;
  input?: Record<string, unknown>;
}

export type AcpKnownSessionUpdate =
  | { sessionUpdate: 'available_commands_update'; availableCommands: AcpAvailableCommand[] }
  | { sessionUpdate: 'usage_update'; used: number; size: number }
  | { sessionUpdate: 'session_info_update'; title?: string }
  | { sessionUpdate: 'agent_thought_chunk'; content: { type: string; text?: string } }
  | { sessionUpdate: 'agent_message_chunk'; content: { type: string; text?: string } }
  | { sessionUpdate: 'user_message_chunk'; content: { type: string; text?: string } }
  | ({ sessionUpdate: 'tool_call' } & AcpToolCallPayload)
  | ({ sessionUpdate: 'tool_call_update' } & AcpToolCallPayload)
  | { sessionUpdate: 'config_option_update'; configOptions: AcpConfigOption[] }
  | { sessionUpdate: 'current_mode_update'; currentModeId: string };

export interface AcpUnknownSessionUpdate {
  sessionUpdate: string;
  [key: string]: unknown;
}

export type AcpSessionUpdate = AcpKnownSessionUpdate | AcpUnknownSessionUpdate;

export function getAcpUpdateText(
  update: AcpSessionUpdate,
  kind: 'agent_message_chunk' | 'agent_thought_chunk' | 'user_message_chunk',
): string | null {
  if (update.sessionUpdate !== kind) return null;
  const content = (update as { content?: unknown }).content;
  if (!content || typeof content !== 'object') return null;
  const text = (content as { text?: unknown }).text;
  return typeof text === 'string' ? text : null;
}

export interface AcpSessionUpdateNotificationParams {
  sessionId: string;
  update: AcpSessionUpdate;
}

// ── Availability status ─────────────────────────────────────────────

export type AntigravityAvailability =
  | { kind: 'unknown' }
  | { kind: 'not_installed' }
  | { kind: 'installed_idle'; binary: string; version: string | null }
  | { kind: 'ready'; binary: string; version: string; agentName: string }
  | {
      kind: 'incompatible_version';
      binary: string;
      reason: string;
      protocolVersion?: unknown;
      agentVersion?: string;
    }
  | { kind: 'spawn_failed'; binary?: string; reason: string };
