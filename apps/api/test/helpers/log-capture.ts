import { Writable } from 'node:stream';
import type { DestinationStream } from 'pino';

export interface LogCapture {
  readonly destination: DestinationStream;
  /** Parsed JSON log lines written so far. */
  lines(): Record<string, unknown>[];
  /** Raw text written so far, for asserting on non-JSON output. */
  text(): string;
}

/**
 * In-memory pino destination.
 *
 * Used instead of a real transport so assertions read exact structured records
 * rather than parsing human-formatted output.
 */
export function captureLogs(): LogCapture {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });

  return {
    destination,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    text: () => chunks.join(''),
  };
}
