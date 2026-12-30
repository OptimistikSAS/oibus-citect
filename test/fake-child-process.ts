import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mock } from 'node:test';

/** A fake child process good enough to drive the streams + event listeners the same way a real one would. */
export class FakeChildProcess extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = Object.assign(new EventEmitter(), { write: mock.fn((_chunk: string) => true), end: mock.fn() });
  kill = mock.fn(() => true);

  respond(response: unknown): void {
    this.stdout.write(`${JSON.stringify(response)}\n`);
  }

  request(index: number): Record<string, unknown> {
    return JSON.parse((this.stdin.write.mock.calls[index].arguments[0] as string).trim());
  }

  lastRequest(): Record<string, unknown> {
    return this.request(this.stdin.write.mock.calls.length - 1);
  }
}
