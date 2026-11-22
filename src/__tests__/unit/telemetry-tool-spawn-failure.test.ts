/**
 * The native `tool-error` boundary owns exactly one reportable class: the tool
 * could not launch a process. Everything else a tool can throw stays at zero
 * events, and the reported event carries only enum dimensions.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { MediaUserActionError } from '../../lib/media-error';
import { prepareMediaFailureForRethrow } from '../../lib/telemetry/media-failure';
import { sanitizeTelemetryEvent } from '../../lib/telemetry/sanitize';
import { isTelemetryFailureHandled } from '../../lib/telemetry/provider-marker';
import {
  describeToolSpawnFailure,
  reportToolSpawnFailure,
  toolSpawnReportBudget,
} from '../../lib/telemetry/tool-spawn-failure';

function spawnError(code: string, binary = 'bash'): NodeJS.ErrnoException {
  return Object.assign(new Error(`spawn ${binary} ${code}`), {
    errno: -1,
    code,
    syscall: `spawn ${binary}`,
    path: binary,
  });
}

function fileError(code: string, syscall: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: operation failed, ${syscall} '/Users/zoebell/secret.md'`), {
    errno: -1,
    code,
    syscall,
    path: '/Users/zoebell/secret.md',
  });
}

describe('tool spawn failure classification', () => {
  it('recognizes only process-launch errno, never file or protocol failures', () => {
    assert.deepEqual(describeToolSpawnFailure(spawnError('EPERM'), 'Bash'),
      { toolClass: 'bash', spawnCode: 'eperm' });
    assert.deepEqual(describeToolSpawnFailure(
      Object.assign(new Error('spawnSync rg ENOENT'), { code: 'ENOENT', syscall: 'spawnSync rg' }), 'Grep'),
      { toolClass: 'grep', spawnCode: 'enoent' });

    for (const error of [
      fileError('ENOENT', 'open'),
      fileError('EPERM', 'mkdir'),
      fileError('ENOSPC', 'write'),
      new Error('McpError: MCP error -32603: upstream exploded'),
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
      'spawn EPERM as a bare string',
      null,
    ]) {
      assert.equal(describeToolSpawnFailure(error, 'Bash'), null, String(error));
    }
  });

  it('collapses user-defined tool names into fixed buckets', () => {
    const cases: Array<[unknown, string]> = [
      ['Read', 'read'], ['Write', 'write'], ['Edit', 'edit'], ['Bash', 'bash'],
      ['Glob', 'glob'], ['Grep', 'grep'], ['Skill', 'skill'], ['Agent', 'agent'],
      ['mcp__customer-crm__exportContacts', 'mcp'],
      ['codepilot_cli_tools_install', 'codepilot'],
      ['SomeThirdPartyTool', 'other'],
      [undefined, 'unknown'],
      ['', 'unknown'],
    ];
    for (const [name, expected] of cases) {
      assert.equal(describeToolSpawnFailure(spawnError('EACCES'), name)?.toolClass, expected, String(name));
    }
    assert.equal(describeToolSpawnFailure(spawnError('EWEIRDCUSTOM'), 'Bash')?.spawnCode, 'other');
  });
});

describe('tool spawn failure reporting through the real Sentry carrier', () => {
  const env = process.env as Record<string, string | undefined>;
  let previous: { nodeEnv?: string; channel?: string };

  beforeEach(() => {
    previous = { nodeEnv: env.NODE_ENV, channel: env.NEXT_PUBLIC_CODEPILOT_CHANNEL };
    env.NODE_ENV = 'production';
    env.NEXT_PUBLIC_CODEPILOT_CHANNEL = 'stable';
    toolSpawnReportBudget.reset();
  });

  afterEach(() => {
    if (previous.nodeEnv === undefined) delete env.NODE_ENV; else env.NODE_ENV = previous.nodeEnv;
    if (previous.channel === undefined) delete env.NEXT_PUBLIC_CODEPILOT_CHANNEL;
    else env.NEXT_PUBLIC_CODEPILOT_CHANNEL = previous.channel;
  });

  async function withSentry(
    body: (flush: () => Promise<void>, events: Array<Record<string, unknown>>) => Promise<void>,
  ) {
    const Sentry = await import('@sentry/node');
    const events: Array<Record<string, unknown>> = [];
    Sentry.init({
      dsn: 'https://public@example.invalid/1',
      defaultIntegrations: false,
      transport: () => ({
        send(envelope) {
          for (const [header, payload] of envelope[1]) {
            if (header.type === 'event') events.push(payload as Record<string, unknown>);
          }
          return Promise.resolve({ statusCode: 200 });
        },
        flush: async () => true,
      }),
      beforeSend: (event, hint) => isTelemetryFailureHandled(hint.originalException) ? null
        : sanitizeTelemetryEvent(event, { layer: 'next_server', channel: 'stable' }),
    });
    try {
      // The report path is an unawaited dynamic import; give it a microtask
      // drain before flushing the transport.
      await body(async () => {
        for (let i = 0; i < 20; i++) await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 10));
        await Sentry.flush(2_000);
      }, events);
    } finally {
      await Sentry.close(2_000);
    }
  }

  it('sends exactly one normalized event with enum-only dimensions', async () => {
    await withSentry(async (flush, events) => {
      reportToolSpawnFailure(spawnError('EPERM'), 'Bash');
      await flush();
      assert.equal(events.length, 1);
      const event = events[0];
      assert.equal(event.message, 'tool.spawn_failed');
      assert.deepEqual(event.tags, {
        'app.channel': 'stable',
        'runtime.layer': 'next_server',
        'error.category': 'TOOL_SPAWN_FAILED',
        'error.outcome': 'product_fault',
        'error.runtime': 'codepilot_runtime',
        'runtime.id': 'codepilot_runtime',
        'grouping.strategy': 'normalized',
        'tool.class': 'bash',
        'tool.spawn_code': 'eperm',
      });
      assert.deepEqual(event.extra, {});
      assert.deepEqual(event.fingerprint, [
        'normalized-v1', 'tool_spawn_failed', 'next_server', 'codepilot_runtime',
        'unknown', 'unknown', 'none', 'bash', 'eperm',
      ]);
      assert.doesNotMatch(JSON.stringify(event), /zoebell|spawn bash|\/bin\/|secret/);
    });
  });

  it('keeps an MCP tool name out of the tag while still reporting the launch failure', async () => {
    await withSentry(async (flush, events) => {
      reportToolSpawnFailure(spawnError('ENOENT', 'uvx'), 'mcp__private-customer-db__query');
      await flush();
      assert.equal(events.length, 1);
      assert.equal((events[0].tags as Record<string, string>)['tool.class'], 'mcp');
      assert.doesNotMatch(JSON.stringify(events[0]), /private-customer-db|uvx/);
    });
  });

  it('sends zero events for file errno, MCP errors, aborts and handled failures', async () => {
    await withSentry(async (flush, events) => {
      const handledSpawn = spawnError('EACCES');
      prepareMediaFailureForRethrow(
        new MediaUserActionError('MEDIA_SOURCE_NOT_FOUND', 'File not found'), 'Media import failed',
      );
      // A spawn error that a product boundary already classified.
      const media = new MediaUserActionError('MEDIA_PROVIDER_NOT_CONFIGURED', 'Configure media');
      prepareMediaFailureForRethrow(media, 'Image generation failed');
      Object.defineProperty(handledSpawn, 'cause', { value: media, enumerable: false });

      for (const error of [
        fileError('ENOENT', 'open'),
        fileError('EPERM', 'mkdir'),
        fileError('ENOSPC', 'write'),
        new Error('McpError: MCP error -32603: upstream exploded'),
        Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }),
        new Error('Traceback (most recent call last): /Users/zoebell/script.py'),
        handledSpawn,
      ]) {
        reportToolSpawnFailure(error, 'Bash');
      }
      await flush();
      assert.equal(events.length, 0);

      // Positive control on the same carrier.
      reportToolSpawnFailure(spawnError('EPERM'), 'Bash');
      await flush();
      assert.equal(events.length, 1, 'the carrier is connected, so the zeros above are real');
    });
  });

  it('is silent outside stable production', async () => {
    await withSentry(async (flush, events) => {
      env.NEXT_PUBLIC_CODEPILOT_CHANNEL = 'preview';
      reportToolSpawnFailure(spawnError('EPERM'), 'Bash');
      await flush();
      assert.equal(events.length, 0);
      env.NODE_ENV = 'development';
      env.NEXT_PUBLIC_CODEPILOT_CHANNEL = 'stable';
      reportToolSpawnFailure(spawnError('EPERM'), 'Bash');
      await flush();
      assert.equal(events.length, 0);
      env.NODE_ENV = 'production';
      reportToolSpawnFailure(spawnError('EPERM'), 'Bash');
      await flush();
      assert.equal(events.length, 1, 'positive control for the zero assertions above');
    });
  });

  it('caps a tool that fails to launch in a loop', async () => {
    await withSentry(async (flush, events) => {
      for (let i = 0; i < 12; i++) reportToolSpawnFailure(spawnError('EPERM'), 'Bash');
      await flush();
      assert.equal(events.length, 3, 'the per-process budget must stop a spawn loop from flooding');
      // A different signature is unseen, so it is never suppressed.
      reportToolSpawnFailure(spawnError('ENOENT'), 'Grep');
      await flush();
      assert.equal(events.length, 4);
    });
  });
});
