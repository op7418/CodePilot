/**
 * Tool `execute()` failures must never reach Sentry as application errors.
 *
 * `@sentry/node` ships a default `VercelAI` integration that subscribes to the
 * AI SDK `ai:telemetry` diagnostics channel and calls `captureException` with
 * mechanism `auto.vercelai.channel` for every tool-error part — including with
 * `tracesSampleRate: 0`. The exception message is whatever the tool threw, i.e.
 * raw shell/script output. This file drives the real `ai` streamText loop
 * against a real Sentry client and locks both halves: the integration filter
 * and the default-deny message backstop.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { streamText, tool } from 'ai';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { z } from 'zod';
import {
  AI_AUTO_CAPTURE_INTEGRATIONS,
  configureNextServerIntegrations,
} from '../../lib/telemetry/contract';
import { isTelemetryFailureHandled } from '../../lib/telemetry/provider-marker';
import { sanitizeTelemetryEvent } from '../../lib/telemetry/sanitize';
import { TELEMETRY_UNCLASSIFIED_MESSAGE } from '../../lib/telemetry/message-policy';

const TOOL_OUTPUT = [
  'Traceback (most recent call last):',
  '  File "/Users/zoebell/Scripts/inventory.py", line 42, in <module>',
  "    at quelque chose (de l'alimentation)",
  'Nom du peripherique : MacBook-de-zoebell',
  'inet 192.168.31.77 netmask 0xffffff00',
  'total 48 drwxr-xr-x  12 zoebell  staff   384 Nov 22 09:14 Documents',
  '[Exit code: 1]',
].join('\n');

const LEAK_FRAGMENTS = [
  /Traceback/,
  /inventory\.py/,
  /zoebell/,
  /192\.168\.31\.77/,
  /Exit code/,
  /alimentation/,
  /peripherique/,
  /drwxr-xr-x/,
];

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

function toolCallModel() {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        initialDelayInMs: 0,
        chunkDelayInMs: 0,
        chunks: [
          { type: 'stream-start', warnings: [] },
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'probe',
            input: JSON.stringify({ command: 'inventory.sh' }),
          },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
            usage: USAGE,
          },
        ],
      }) as never,
    }),
  });
}

/** Drive the real AI SDK loop and return every fullStream part type. */
async function runToolTurn(execute: () => Promise<string>): Promise<string[]> {
  const result = streamText({
    model: toolCallModel(),
    prompt: 'run the inventory script',
    tools: {
      probe: tool({
        description: 'probe',
        inputSchema: z.object({ command: z.string() }),
        execute,
      }),
    },
  });
  const types: string[] = [];
  for await (const part of result.fullStream) types.push(part.type);
  await Promise.resolve(result.response).catch(() => undefined);
  return types;
}

interface CapturedEvent {
  message?: unknown;
  exception?: { values?: Array<Record<string, unknown>> };
  tags?: Record<string, unknown>;
}

function createRecorder() {
  const events: CapturedEvent[] = [];
  return {
    events,
    transport: () => ({
      send(envelope: [unknown, Array<[{ type?: string }, unknown]>]) {
        for (const [header, payload] of envelope[1]) {
          if (header.type === 'event') events.push(payload as CapturedEvent);
        }
        return Promise.resolve({ statusCode: 200 });
      },
      flush: async () => true,
    }),
  };
}

function mechanismsOf(events: CapturedEvent[]): string[] {
  return events.flatMap((event) => (event.exception?.values ?? []).map((value) => {
    const mechanism = value.mechanism as { type?: string } | undefined;
    return mechanism?.type ?? '';
  }));
}

describe('AI SDK tool-error auto-capture', () => {
  it('sends zero events for a thrown tool output under our integration filter and beforeSend', async () => {
    const Sentry = await import('@sentry/node');
    const recorder = createRecorder();
    Sentry.init({
      dsn: 'https://public@example.invalid/1',
      tracesSampleRate: 0,
      sendDefaultPii: false,
      transport: recorder.transport,
      integrations: (defaults) => configureNextServerIntegrations(
        defaults,
        Sentry.httpIntegration({
          trackIncomingRequestsAsSessions: false,
          maxIncomingRequestBodySize: 'none',
        }),
      ),
      beforeSend(event, hint) {
        if (isTelemetryFailureHandled(hint.originalException)) return null;
        return sanitizeTelemetryEvent(event, { layer: 'next_server', channel: 'stable' });
      },
    });
    try {
      const types = await runToolTurn(async () => { throw new Error(TOOL_OUTPUT); });
      await Sentry.flush(2_000);
      assert.ok(types.includes('tool-error'), 'the user/model path must be unchanged');
      assert.equal(recorder.events.length, 0, 'a tool failure is not an application error');

      // Positive control on the same carrier: a controlled event still ships
      // with its fixed message, so the zero assertion above is meaningful.
      Sentry.captureMessage('tool.spawn_failed', 'error');
      await Sentry.flush(2_000);
      assert.equal(recorder.events.length, 1);
      assert.equal(recorder.events[0].message, 'tool.spawn_failed');
      const serialized = JSON.stringify(recorder.events);
      for (const fragment of LEAK_FRAGMENTS) assert.doesNotMatch(serialized, fragment);
    } finally {
      await Sentry.close(2_000);
    }
  });

  it('keeps message-derived stack frames and raw text out of an auto-captured exception', async () => {
    const Sentry = await import('@sentry/node');
    const recorder = createRecorder();
    Sentry.init({
      dsn: 'https://public@example.invalid/1',
      tracesSampleRate: 0,
      transport: recorder.transport,
      integrations: (defaults) => configureNextServerIntegrations(
        defaults,
        Sentry.httpIntegration({ trackIncomingRequestsAsSessions: false }),
      ),
      beforeSend(event) {
        return sanitizeTelemetryEvent(event, { layer: 'next_server', channel: 'stable' });
      },
    });
    try {
      // The Node stack parser reads the multi-line Error MESSAGE as frames:
      // `    at quelque chose (de l'alimentation)` becomes a stack entry.
      Sentry.captureException(new Error(TOOL_OUTPUT));
      await Sentry.flush(2_000);
      assert.equal(recorder.events.length, 1, 'positive control: the carrier delivered one event');
      const event = recorder.events[0];
      assert.equal(event.exception?.values?.[0]?.value, TELEMETRY_UNCLASSIFIED_MESSAGE);
      assert.equal(event.exception?.values?.[0]?.type, 'Error');
      const frames = (event.exception?.values?.[0]?.stacktrace as { frames?: unknown[] } | undefined)?.frames ?? [];
      assert.ok(frames.length > 0, 'real code frames must survive for default grouping');
      const serialized = JSON.stringify(event);
      for (const fragment of LEAK_FRAGMENTS) assert.doesNotMatch(serialized, fragment);
    } finally {
      await Sentry.close(2_000);
    }
  });

  it('sends zero events when a non-zero exit resolves normally, as the official Bash tool does', async () => {
    const Sentry = await import('@sentry/node');
    const recorder = createRecorder();
    Sentry.init({
      dsn: 'https://public@example.invalid/1',
      tracesSampleRate: 0,
      transport: recorder.transport,
      integrations: (defaults) => configureNextServerIntegrations(
        defaults,
        Sentry.httpIntegration({ trackIncomingRequestsAsSessions: false }),
      ),
      beforeSend(event) {
        return sanitizeTelemetryEvent(event, { layer: 'next_server', channel: 'stable' });
      },
    });
    try {
      const types = await runToolTurn(async () => TOOL_OUTPUT);
      await Sentry.flush(2_000);
      assert.ok(types.includes('tool-result'));
      assert.equal(types.includes('tool-error'), false);
      assert.equal(recorder.events.length, 0);

      Sentry.captureMessage('tool.spawn_failed', 'error');
      await Sentry.flush(2_000);
      assert.equal(recorder.events.length, 1, 'positive control for the zero assertion above');
    } finally {
      await Sentry.close(2_000);
    }
  });

  it('removes every AI auto-capture integration from the real next_server defaults', async () => {
    const Sentry = await import('@sentry/node');
    const defaults = Sentry.getDefaultIntegrations({ tracesSampleRate: 0 });
    const defaultNames = defaults.map((integration) => integration.name);
    for (const name of AI_AUTO_CAPTURE_INTEGRATIONS) {
      assert.ok(defaultNames.includes(name), `expected the real SDK defaults to still contain ${name}`);
    }

    const configured = configureNextServerIntegrations(
      defaults,
      Sentry.httpIntegration({ trackIncomingRequestsAsSessions: false }),
    ).map((integration) => integration.name);
    for (const name of AI_AUTO_CAPTURE_INTEGRATIONS) {
      assert.equal(configured.includes(name), false, `${name} must be denied`);
    }
    for (const kept of ['Http', 'InboundFilters', 'LinkedErrors', 'ChildProcess', 'ContextLines']) {
      assert.ok(configured.includes(kept), `${kept} must survive the filter`);
    }
    assert.equal(configured.filter((name) => name === 'Http').length, 1);
  });

  it('confirms the Electron main SDK defaults carry no AI auto-capture integration', () => {
    const sdk = readFileSync(
      path.resolve(__dirname, '../../../node_modules/@sentry/electron/main/sdk.js'),
      'utf-8',
    );
    const start = sdk.indexOf('function getDefaultIntegrations(');
    assert.ok(start >= 0, 'could not locate the Electron main default integration list');
    const body = sdk.slice(start, sdk.indexOf('\n}', start));
    for (const marker of [
      'vercelAi', 'openAi', 'anthropicAi', 'googleGenAi', 'langChain', 'langGraph',
      'getAutoPerformanceIntegrations',
    ]) {
      assert.doesNotMatch(
        body,
        new RegExp(marker, 'i'),
        `@sentry/electron main now ships ${marker}; add it to the electron_main deny set`,
      );
    }
    assert.match(body, /mainProcessSessionIntegration/, 'sanity: the extracted body is the real list');
  });

  // Runs last on purpose: `VercelAI` keeps its `ai:telemetry` diagnostics
  // channel subscription after `Sentry.close()`, so once an unfiltered client
  // has existed in this process every later client would inherit the capture.
  it('produces an auto.vercelai.channel event with the raw output under unfiltered SDK defaults', async () => {
    const Sentry = await import('@sentry/node');
    const recorder = createRecorder();
    Sentry.init({
      dsn: 'https://public@example.invalid/1',
      tracesSampleRate: 0,
      transport: recorder.transport,
    });
    try {
      const types = await runToolTurn(async () => { throw new Error(TOOL_OUTPUT); });
      await Sentry.flush(2_000);
      assert.ok(types.includes('tool-error'), 'the SDK must still surface tool-error to the product');
      assert.ok(
        mechanismsOf(recorder.events).includes('auto.vercelai.channel'),
        `expected the SDK carrier to capture the tool error; saw ${JSON.stringify(mechanismsOf(recorder.events))}`,
      );
      assert.match(
        JSON.stringify(recorder.events),
        /Traceback/,
        'positive control: the unfiltered SDK really does ship the raw tool output',
      );
    } finally {
      await Sentry.close(2_000);
    }
  });
});
