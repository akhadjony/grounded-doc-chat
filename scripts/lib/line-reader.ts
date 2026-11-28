import { createInterface } from 'node:readline/promises';

/** What readline needs from stdin; tests pass a stream that reports itself as a terminal. */
export type LineInput = NodeJS.ReadableStream & { isTTY?: boolean };

export interface LineReader extends AsyncIterable<string> {
  /** Shows the `> ` prompt. Does nothing once input has ended (end of a pipe, Ctrl+D, Ctrl+C). */
  prompt(): void;
  close(): void;
}

/**
 * Lines typed by a person or piped in.
 *
 * On a terminal, readline switches the TTY to raw mode, which turns the terminal's own echo off,
 * and draws the typed keys itself, so it must be given the output stream: without it, typing
 * shows nothing and the prompt looks frozen. Piped input is not echoed (the caller prints it), so
 * terminal mode follows the input only; given an output, readline would otherwise infer it from
 * the output's TTY.
 *
 * Input can end while an answer is still streaming; readline then closes, and its `prompt()`
 * would throw. Lines read before that are still delivered by the iterator.
 */
export function createLineReader(input: LineInput, output: NodeJS.WritableStream): LineReader {
  const rl = createInterface({ input, output, terminal: input.isTTY === true, prompt: '> ' });
  let closed = false;
  rl.once('close', () => {
    closed = true;
  });
  return {
    prompt: () => {
      if (!closed) rl.prompt();
    },
    close: () => {
      rl.close();
    },
    [Symbol.asyncIterator]: () => rl[Symbol.asyncIterator](),
  };
}
