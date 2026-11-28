import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLineReader } from '../../../scripts/lib/line-reader.js';

/** Looks like stdin attached to a terminal, as far as readline can tell. */
class FakeTerminalInput extends PassThrough {
  readonly isTTY = true;
  isRaw = false;
  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    return this;
  }
}

function screenOf(output: PassThrough): () => string {
  let text = '';
  output.on('data', (chunk: Buffer) => {
    text += chunk.toString();
  });
  return () => text;
}

const nextTick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('createLineReader', () => {
  it('shows what a person types on a terminal, and returns the line on Enter', async () => {
    const input = new FakeTerminalInput();
    const output = new PassThrough();
    const screen = screenOf(output);
    const rl = createLineReader(input, output);
    const lines = rl[Symbol.asyncIterator]();

    rl.prompt();
    input.write('What hardware?');
    await nextTick();
    // Raw mode turns the terminal's own echo off, so readline has to draw the keys itself.
    expect(input.isRaw).toBe(true);
    expect(screen()).toContain('> ');
    expect(screen()).toContain('What hardware?');

    input.write('\r');
    expect((await lines.next()).value).toBe('What hardware?');
    rl.close();
    expect(input.isRaw).toBe(false);
  });

  it('reads piped lines without echoing them (the caller prints them)', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const screen = screenOf(output);
    const rl = createLineReader(input, output);
    // The iterator only sees lines emitted after it exists, so start reading before input arrives.
    const lines = (async () => {
      const read: string[] = [];
      for await (const line of rl) read.push(line);
      return read;
    })();

    rl.prompt();
    input.end('first\nsecond\n');
    expect(await lines).toEqual(['first', 'second']);
    expect(screen()).toBe('> ');
  });

  it('ignores a prompt once the input has ended (piped input ran out during an answer)', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const screen = screenOf(output);
    const rl = createLineReader(input, output);
    const lines = (async () => {
      const read: string[] = [];
      for await (const line of rl) read.push(line);
      return read;
    })();

    input.end('the only question\n');
    expect(await lines).toEqual(['the only question']);
    expect(() => rl.prompt()).not.toThrow();
    expect(screen()).toBe('');
    rl.close();
  });
});
