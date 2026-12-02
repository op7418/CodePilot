/**
 * Antigravity permission mode resolution and cross-process transition planner.
 *
 * Verified against `agy` 1.5.21 real fixtures:
 *   - Request Approval (`default`)     → plain process + `session/set_mode("default")`
 *   - Auto Review (`auto_review`)      → plain process + `session/set_mode("auto")`
 *   - Read-only Plan (`mode === 'plan'`) → plain process + `session/set_mode("plan")`
 *   - Full Access (`full_access`)      → skip_permissions process profile (from ANTIGRAVITY_ALLOWED_ARGS)
 *
 * Plan mode ALWAYS takes precedence over permission_profile (PermissionBoundary #18).
 * Switching between the three plain modes uses `session/set_mode` in place.
 * Entering or leaving Full Access switches between the two `agy acp` process
 * profiles: `session/resume` on the target process, then `session/close` on the
 * previous process (verified bidirectionally in fixtures
 * `resume-across-flagged-and-plain-process.ndjson` and
 * `resume-plain-to-skip-permissions.ndjson`). Switching is forbidden mid-turn.
 */

import { decodeComposerAccessLevel } from '@/lib/composer-access-level';
import type { AntigravityProcessProfile } from './args';
import type { AcpSessionOpenResult } from './types';

export type AcpModeId = 'default' | 'accept-edits' | 'auto' | 'plan' | string;

export interface AntigravityPermissionTarget {
  readonly profile: AntigravityProcessProfile;
  readonly acpMode: AcpModeId;
}

export function resolveAntigravityPermissionTarget(input: {
  readonly mode?: string | null;
  readonly permissionProfile?: string | null;
  readonly permissionMode?: string | null;
  readonly bypassPermissions?: boolean;
}): AntigravityPermissionTarget {
  // Explicit `mode: 'plan'` or wire `permissionMode: 'plan'` always wins.
  if (input.mode === 'plan' || input.permissionMode === 'plan') {
    return { profile: 'plain', acpMode: 'plan' };
  }

  if (input.permissionProfile !== undefined && input.permissionProfile !== null && input.permissionProfile !== '') {
    const decoded = decodeComposerAccessLevel(input.mode ?? 'code', input.permissionProfile);
    if (decoded.level === 'read_only') {
      return { profile: 'plain', acpMode: 'plan' };
    }
    if (decoded.level === 'full_access') {
      return { profile: 'skip_permissions', acpMode: 'default' };
    }
    if (decoded.level === 'auto_review') {
      return { profile: 'plain', acpMode: 'auto' };
    }
    return { profile: 'plain', acpMode: 'default' };
  }

  if (input.bypassPermissions || input.permissionMode === 'bypassPermissions') {
    return { profile: 'skip_permissions', acpMode: 'default' };
  }
  if (input.permissionMode === 'auto') {
    return { profile: 'plain', acpMode: 'auto' };
  }
  return { profile: 'plain', acpMode: 'default' };
}

export interface AntigravityModeSwitchClient {
  resumeSession(sessionId: string, cwd: string): Promise<AcpSessionOpenResult>;
  closeSession(sessionId: string): Promise<void>;
  setMode(sessionId: string, modeId: AcpModeId): Promise<void>;
}

export interface AntigravitySessionPlacement {
  readonly acpSessionId: string;
  readonly cwd: string;
  readonly profile: AntigravityProcessProfile;
  readonly acpMode: AcpModeId;
  readonly activeTurn: boolean;
}

export interface AntigravityModeSwitchResult {
  readonly profile: AntigravityProcessProfile;
  readonly acpMode: AcpModeId;
  readonly switchedProcess: boolean;
  readonly resumedOpen?: AcpSessionOpenResult;
}

/**
 * Execute a permission-mode transition for an existing Antigravity ACP session.
 * Rejects mid-turn switches; performs in-place `session/set_mode` within the
 * plain process, or cross-process `session/resume` + old-process `session/close`
 * when entering or leaving Full Access.
 */
export async function transitionAntigravitySessionPermission(args: {
  readonly current: AntigravitySessionPlacement;
  readonly target: AntigravityPermissionTarget;
  readonly getClient: (profile: AntigravityProcessProfile) => Promise<AntigravityModeSwitchClient>;
}): Promise<AntigravityModeSwitchResult> {
  const { current, target, getClient } = args;

  if (current.activeTurn) {
    throw new Error('Cannot switch Antigravity permission level while a turn is in progress.');
  }

  if (current.profile === target.profile) {
    if (target.profile === 'plain' && current.acpMode !== target.acpMode) {
      const client = await getClient('plain');
      await client.setMode(current.acpSessionId, target.acpMode);
    }
    return {
      profile: target.profile,
      acpMode: target.acpMode,
      switchedProcess: false,
    };
  }

  // Cross-process handoff (plain <-> skip_permissions):
  // 1. Resume on target process FIRST so the session stays intact if resume fails.
  const targetClient = await getClient(target.profile);
  const resumedOpen = await targetClient.resumeSession(current.acpSessionId, current.cwd);

  // 2. Apply mode on plain process when leaving skip_permissions into auto/plan.
  if (target.profile === 'plain' && target.acpMode !== 'default') {
    await targetClient.setMode(current.acpSessionId, target.acpMode);
  }

  // 3. Best-effort close on the old process so only one process holds the session.
  try {
    const oldClient = await getClient(current.profile);
    await oldClient.closeSession(current.acpSessionId);
  } catch (err) {
    console.warn('[antigravity.permission-mode] failed to close previous process session:', err);
  }

  return {
    profile: target.profile,
    acpMode: target.acpMode,
    switchedProcess: true,
    resumedOpen,
  };
}
