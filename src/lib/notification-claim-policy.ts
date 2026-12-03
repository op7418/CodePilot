import { validateLocalRouteRequest } from './local-request-guard';

export type LocalNotificationConsumer = 'electron-main' | 'renderer';

type PolicyFailure = { ok: false; status: number; error: string };

export function validateNotificationConsumerRequest(
  request: Request,
  channel: unknown,
): { ok: true; consumer: 'electron-main' } | PolicyFailure {
  const common = validateLocalRouteRequest(request, {
    requireJson: true,
    requireOrigin: false,
    enforceAppToken: true,
    nonLoopbackError: 'Notification consumers must use loopback.',
  });
  if (!common.ok) return common;
  if (channel !== 'electron-native') {
    return { ok: false, status: 400, error: 'Unsupported notification channel.' };
  }

  const declaredConsumer = request.headers.get('x-codepilot-consumer');
  const origin = request.headers.get('origin');
  if (declaredConsumer !== 'electron-main' || origin) {
    return { ok: false, status: 403, error: 'electron-native is owned by Electron Main.' };
  }
  return { ok: true, consumer: 'electron-main' };
}

/** Same-origin browser boundary for the Settings "test notification" action. */
export function validateRendererNotificationTestRequest(
  request: Request,
): { ok: true; consumer: 'renderer' } | PolicyFailure {
  const declaredConsumer = request.headers.get('x-codepilot-consumer');
  const common = validateLocalRouteRequest(request, {
    requireJson: true,
    requireOrigin: true,
    allowFetchSiteNone: false,
    enforceAppToken: true,
    nonLoopbackError: 'Notification consumers must use loopback.',
  });
  if (!common.ok) return common;

  if (declaredConsumer) {
    return { ok: false, status: 403, error: 'Renderer requests cannot impersonate Electron Main.' };
  }
  return { ok: true, consumer: 'renderer' };
}
