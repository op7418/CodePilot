/**
 * Antigravity AgentRuntime driver registration.
 *
 * Phase 2 registers the driver so runtime discovery, routing validation, and
 * model selection recognize `antigravity_runtime`. Phase 3 wires full ACP
 * streaming event mapping and the permission approval bridge into `stream()`.
 */

import type { AgentRuntime } from '@/lib/runtime/types';
import { isServerRecoverySafeMode } from '../server-recovery-safe-mode';
import { findAntigravityBinary } from './binary-discovery';
import { disposeAntigravityAcpProcesses } from './process-manager';

class AntigravityAgentRuntime implements AgentRuntime {
  readonly id = 'antigravity_runtime';
  readonly displayName = 'Antigravity';
  readonly description = 'Run user-installed Antigravity CLI (agy) via ACP';

  stream(): ReadableStream<string> {
    return new ReadableStream<string>({
      start(controller) {
        controller.enqueue(
          `data: ${JSON.stringify({
            type: 'error',
            data: 'Antigravity Runtime turn execution is not wired yet (Phase 3).',
          })}\n\n`,
        );
        controller.close();
      },
    });
  }

  interrupt(): void {
    // Wired to `session/cancel` in Phase 3.
  }

  isAvailable(): boolean {
    if (isServerRecoverySafeMode()) return false;
    return findAntigravityBinary() !== null;
  }

  dispose(): void {
    void disposeAntigravityAcpProcesses();
  }
}

export const antigravityRuntime: AgentRuntime = new AntigravityAgentRuntime();
