/**
 * EventQueue - manages async bidirectional stream events.
 * Ported from demo/src/step5-full-aidlc-workflow.ts
 */

export interface QueuedEvent {
  chunk: { bytes: Uint8Array };
}

export class EventQueue {
  private queue: QueuedEvent[] = [];
  private resolveWaiter: (() => void) | null = null;
  private closed = false;

  enqueue(event: Record<string, unknown>): void {
    if (this.closed) return;
    const encoded: QueuedEvent = {
      chunk: { bytes: new TextEncoder().encode(JSON.stringify(event)) },
    };
    this.queue.push(encoded);
    if (this.resolveWaiter) {
      const resolve = this.resolveWaiter;
      this.resolveWaiter = null;
      resolve();
    }
  }

  close(): void {
    this.closed = true;
    if (this.resolveWaiter) {
      const resolve = this.resolveWaiter;
      this.resolveWaiter = null;
      resolve();
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<QueuedEvent, void, unknown> {
    while (true) {
      if (this.queue.length > 0) {
        yield this.queue.shift()!;
      } else if (this.closed) {
        return;
      } else {
        await new Promise<void>((resolve) => {
          this.resolveWaiter = resolve;
        });
      }
    }
  }
}
