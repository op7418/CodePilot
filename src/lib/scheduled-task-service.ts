import { parseInterval, getNextCronTime, ensureSchedulerRunning } from '@/lib/task-scheduler';
import { isRuntimeId } from '@/lib/runtime/runtime-id';
import { isRuntimeCallSceneAllowed } from '@/lib/runtime/runtime-catalog';
import {
  createScheduledTask,
  deleteScheduledTask,
  deleteTask,
  getSession,
  listScheduledTasks,
} from '@/lib/db';
import type { ScheduledTask } from '@/types';

export interface ScheduleTaskServiceInput {
  name?: string;
  prompt?: string;
  schedule_type?: string;
  schedule_value?: string;
  kind?: string;
  priority?: string;
  notify_on_complete?: unknown;
  session_id?: string;
  origin_session_id?: string;
  working_directory?: string;
  source?: unknown;
}

export type ScheduleTaskServiceResult =
  | { ok: true; task: ScheduledTask }
  | { ok: false; status: 400 | 500; error: string; code?: string };

export function createScheduledTaskFromInput(
  body: ScheduleTaskServiceInput,
): ScheduleTaskServiceResult {
  const {
    name,
    prompt,
    schedule_type,
    schedule_value,
    kind,
    priority,
    notify_on_complete,
    session_id,
    origin_session_id,
    working_directory,
  } = body;

  if (!name || !prompt || !schedule_type || !schedule_value) {
    return { ok: false, status: 400, error: 'Missing required fields' };
  }

  if (body.source !== undefined) {
    return {
      ok: false,
      status: 400,
      error:
        'source field is not accepted on this route — it is reserved for the system-injected heartbeat task and is set internally.',
    };
  }

  if (kind !== 'reminder' && kind !== 'ai_task') {
    return {
      ok: false,
      status: 400,
      error: "kind must be 'reminder' or 'ai_task'",
    };
  }

  let next_run: string;
  const now = new Date();
  if (schedule_type === 'once') {
    next_run = new Date(schedule_value).toISOString();
  } else if (schedule_type === 'interval') {
    const ms = parseInterval(schedule_value);
    next_run = new Date(now.getTime() + ms).toISOString();
  } else if (schedule_type === 'cron') {
    const cronNext = getNextCronTime(schedule_value);
    if (!cronNext) {
      return {
        ok: false,
        status: 400,
        error: `Cron expression "${schedule_value}" has no valid occurrence within 4 years`,
      };
    }
    next_run = cronNext.toISOString();
  } else {
    return { ok: false, status: 400, error: 'Invalid schedule_type' };
  }

  const notifyFlag: 0 | 1 =
    notify_on_complete === false || notify_on_complete === 0 || notify_on_complete === '0'
      ? 0
      : 1;

  if (kind === 'ai_task') {
    const candidateSessionId =
      typeof origin_session_id === 'string' && origin_session_id.trim()
        ? origin_session_id.trim()
        : typeof session_id === 'string' && session_id.trim()
          ? session_id.trim()
          : '';
    if (candidateSessionId) {
      const originSession = getSession(candidateSessionId);
      if (
        originSession
        && (
          (isRuntimeId(originSession.runtime_pin)
            && !isRuntimeCallSceneAllowed(originSession.runtime_pin, 'scheduled_task'))
          || originSession.provider_id === 'antigravity_account'
        )
      ) {
        return {
          ok: false,
          status: 400,
          error: 'Antigravity 运行时暂不支持定时任务。',
          code: 'RUNTIME_CALL_SCENE_UNSUPPORTED',
        };
      }
    }
  }

  const normalizedPriority: ScheduledTask['priority'] =
    priority === 'low' || priority === 'urgent' ? priority : 'normal';

  const task = createScheduledTask({
    name,
    prompt,
    schedule_type,
    schedule_value,
    kind,
    next_run,
    status: 'active',
    priority: normalizedPriority,
    notify_on_complete: notifyFlag,
    consecutive_errors: 0,
    permanent: 0,
    session_id: session_id || undefined,
    origin_session_id: origin_session_id || undefined,
    working_directory: working_directory || undefined,
  });

  ensureSchedulerRunning();
  return { ok: true, task };
}

export function listVisibleScheduledTasks(options?: {
  status?: string;
  source?: string | null;
}): ScheduledTask[] {
  const allTasks = listScheduledTasks(options?.status ? { status: options.status } : undefined);
  const sourceParam = options?.source ?? null;
  if (sourceParam === 'assistant_heartbeat') {
    return allTasks.filter((t) => t.source === 'assistant_heartbeat');
  }
  if (sourceParam !== 'all') {
    return allTasks.filter((t) => t.source !== 'assistant_heartbeat');
  }
  return allTasks;
}

export function deleteScheduledOrRegularTask(id: string): boolean {
  if (deleteScheduledTask(id)) return true;
  return deleteTask(id);
}
