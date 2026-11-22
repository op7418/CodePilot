import { buildNormalizedFingerprint } from './contract';
import { telemetryToolClass, telemetryToolSpawnCode } from './diagnostics';
import { isTelemetryFailureHandled } from './provider-marker';
import { createKeyedTelemetryBudget } from './report-budget';

/**
 * The native `tool-error` boundary reports exactly one class of failure: the
 * tool could not launch a process at all. Everything else a tool can throw —
 * script output, file-operation errno, MCP errors, validation, cancellation —
 * is a product-visible outcome, not an application fault, and stays at zero
 * events.
 */
export interface ToolSpawnFailure {
  toolClass: string;
  spawnCode: string;
}

const TOOL_SPAWN_CATEGORY = 'TOOL_SPAWN_FAILED';

function ownValue(error: object, key: string): unknown {
  try {
    return Object.getOwnPropertyDescriptor(error, key)?.value;
  } catch {
    return undefined;
  }
}

/**
 * Recognize a Node system error raised while launching a child process.
 * `syscall` is `spawn <binary>` for async spawn and `spawnSync <binary>` for
 * the sync variants; file-operation errno carries `open`/`mkdir`/… instead.
 */
export function describeToolSpawnFailure(
  error: unknown,
  toolName: unknown,
): ToolSpawnFailure | null {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return null;
  const syscall = ownValue(error as object, 'syscall');
  if (typeof syscall !== 'string' || !syscall.startsWith('spawn')) return null;
  return {
    toolClass: telemetryToolClass(toolName),
    spawnCode: telemetryToolSpawnCode(ownValue(error as object, 'code')),
  };
}

const budgetState = globalThis as typeof globalThis & {
  __codepilotToolSpawnReportBudget?: ReturnType<typeof createKeyedTelemetryBudget>;
};
export const toolSpawnReportBudget = budgetState.__codepilotToolSpawnReportBudget
  ??= createKeyedTelemetryBudget({ maxEntries: 64 });

/**
 * Fire-and-forget normalized report. Only enum dimensions leave the process:
 * never the error message, command, path, tool input or tool output. The
 * caller's user-visible tool error is untouched.
 */
export function reportToolSpawnFailure(error: unknown, toolName: unknown): void {
  try {
    if (isTelemetryFailureHandled(error)) return;
    const described = describeToolSpawnFailure(error, toolName);
    if (!described) return;
    if (process.env.NODE_ENV !== 'development') {
      if (process.env.NODE_ENV !== 'production') return;
      if (process.env.NEXT_PUBLIC_CODEPILOT_CHANNEL !== 'stable') return;
      const budget = toolSpawnReportBudget.take(`${described.toolClass}:${described.spawnCode}`);
      if (!budget.allowed) return;
      import('@sentry/node').then((Sentry) => {
        if (!Sentry.isInitialized()) return;
        Sentry.withScope((scope) => {
          scope.setTag('error.category', TOOL_SPAWN_CATEGORY);
          scope.setTag('error.outcome', 'product_fault');
          scope.setTag('error.runtime', 'codepilot_runtime');
          scope.setTag('runtime.id', 'codepilot_runtime');
          scope.setTag('grouping.strategy', 'normalized');
          scope.setTag('tool.class', described.toolClass);
          scope.setTag('tool.spawn_code', described.spawnCode);
          if (budget.suppressed) scope.setExtras({ telemetrySuppressedCount: budget.suppressed });
          scope.setFingerprint([
            ...buildNormalizedFingerprint({
              category: TOOL_SPAWN_CATEGORY,
              layer: 'next_server',
              runtimeId: 'codepilot_runtime',
            }),
            described.toolClass,
            described.spawnCode,
          ]);
          Sentry.captureMessage('tool.spawn_failed', 'error');
        });
      }).catch(() => { /* telemetry cannot affect the agent loop */ });
    }
  } catch {
    // Telemetry must never throw into the tool-error branch.
  }
}
