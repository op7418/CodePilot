import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  AntigravityBoundedNdjsonReader,
  AntigravityProtocolFrameTooLargeError,
} from '@/lib/antigravity/bounded-ndjson-reader';
import { makeAntigravityStdioTransport } from '@/lib/antigravity/process-manager';

function makeFakeChildProcess() {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let killed = false;
  let stdinEnded = false;
  const killedSignals: Array<NodeJS.Signals | number | undefined> = [];

  stdin.on('finish', () => {
    stdinEnded = true;
  });

  const proc = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    get killed() {
      return killed;
    },
    kill(signal?: NodeJS.Signals | number) {
      killed = true;
      killedSignals.push(signal);
      if (exitCode === null && signalCode === null) {
        signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
        emitter.emit('exit', null, signalCode);
      }
      return true;
    },
  });

  return {
    proc: proc as unknown as ChildProcessWithoutNullStreams,
    stdin,
    stdout,
    stderr,
    killedSignals,
    get stdinEnded() {
      return stdinEnded;
    },
    emitExit(code: number | null, signal: NodeJS.Signals | null = null) {
      exitCode = code;
      signalCode = signal;
      emitter.emit('exit', code, signal);
    },
  };
}

describe('AntigravityBoundedNdjsonReader', () => {
  it('assembles frames across arbitrary chunk boundaries and strips CRLF', () => {
    const reader = new AntigravityBoundedNdjsonReader(128);
    assert.deepEqual(reader.push(Buffer.from('{"a":"你')), []);
    const frames = reader.push(Buffer.from('好"}\r\n{"b":2}\n'));
    assert.deepEqual(
      frames.map((frame) => frame.text),
      ['{"a":"你好"}', '{"b":2}'],
    );
    assert.equal(reader.currentFrameBytes, 0);
  });

  it('decodes multi-byte UTF-8 codepoints split byte-by-byte across chunks', () => {
    const reader = new AntigravityBoundedNdjsonReader(128);
    const payload = Buffer.from('{"text":"歸藏🚀测试"}\r\n', 'utf8');
    const collected: string[] = [];
    for (let i = 0; i < payload.length; i += 1) {
      for (const frame of reader.push(payload.subarray(i, i + 1))) {
        collected.push(frame.text);
      }
    }
    assert.deepEqual(collected, ['{"text":"歸藏🚀测试"}']);
    assert.equal(reader.currentFrameBytes, 0);
  });

  it('accepts a frame exactly at the byte cap', () => {
    const reader = new AntigravityBoundedNdjsonReader(4);
    const frames = reader.push(Buffer.from('1234\n'));
    assert.deepEqual(frames, [{ text: '1234', bytes: 4 }]);
  });

  it('rejects a no-newline oversize frame before retaining it', () => {
    const reader = new AntigravityBoundedNdjsonReader(4);
    assert.throws(
      () => reader.push(Buffer.from('12345')),
      (error: unknown) => {
        assert.ok(error instanceof AntigravityProtocolFrameTooLargeError);
        assert.equal(error.code, 'ANTIGRAVITY_PROTOCOL_FRAME_TOO_LARGE');
        assert.equal(error.frameBytes, 5);
        assert.equal(error.maxFrameBytes, 4);
        return true;
      },
    );
    assert.equal(reader.currentFrameBytes, 0);
  });

  it('enforces byte cap on split multi-byte UTF-8 rather than JS string length', () => {
    const reader = new AntigravityBoundedNdjsonReader(5);
    const encoded = Buffer.from('你好\n', 'utf8'); // 6 bytes + newline
    assert.equal(encoded.length, 7);
    assert.throws(() => {
      reader.push(encoded.subarray(0, 3));
      reader.push(encoded.subarray(3));
    }, AntigravityProtocolFrameTooLargeError);
    assert.equal(reader.currentFrameBytes, 0);
  });

  it('emits multiple frames and preserves trailing partial bytes', () => {
    const reader = new AntigravityBoundedNdjsonReader(32);
    const first = reader.push(Buffer.from('a\nbb\r\nccc'));
    assert.deepEqual(first, [
      { text: 'a', bytes: 1 },
      { text: 'bb', bytes: 3 },
    ]);
    assert.equal(reader.currentFrameBytes, 3);
    assert.deepEqual(reader.push(Buffer.from('d\n')), [{ text: 'cccd', bytes: 4 }]);
    assert.equal(reader.completedFrameHighWaterBytes, 4);
  });
});

describe('makeAntigravityStdioTransport', () => {
  it('delivers split multibyte CRLF frames and closes stdin gently on close()', async () => {
    const fake = makeFakeChildProcess();
    const transport = makeAntigravityStdioTransport(fake.proc, 1024);
    const lines: string[] = [];
    transport.onMessage((line) => lines.push(line));

    const chunk = Buffer.from('{"msg":"你好🌍"}\r\n', 'utf8');
    fake.stdout.write(chunk.subarray(0, 11));
    fake.stdout.write(chunk.subarray(11));

    await new Promise((r) => setImmediate(r));
    assert.deepEqual(lines, ['{"msg":"你好🌍"}']);

    // Simulate `agy acp` exiting cleanly with code 0 when stdin closes.
    fake.stdin.once('finish', () => {
      fake.emitExit(0, null);
    });
    await transport.close();
    assert.equal(fake.stdinEnded, true);
    assert.deepEqual(fake.killedSignals, []);
  });

  it('fails closed and kills child when stdout frame exceeds byte cap', async () => {
    const fake = makeFakeChildProcess();
    const transport = makeAntigravityStdioTransport(fake.proc, 16);
    const closeErrors: Array<Error | undefined> = [];
    transport.onClose?.((reason) => closeErrors.push(reason));

    fake.stdout.write(Buffer.from('x'.repeat(20), 'utf8'));
    await new Promise((r) => setImmediate(r));

    assert.equal(closeErrors.length, 1);
    assert.ok(closeErrors[0] instanceof AntigravityProtocolFrameTooLargeError);
    assert.deepEqual(fake.killedSignals, ['SIGKILL']);
  });
});
