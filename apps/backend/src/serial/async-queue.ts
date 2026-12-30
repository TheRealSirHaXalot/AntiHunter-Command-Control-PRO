type Waiting = { run: () => Promise<void>; reject: (reason: Error) => void };

export class AsyncQueue {
  private pending: Waiting[] = [];
  private active = false;

  add<T>(task: () => Promise<T>, priority = false): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry: Waiting = {
        run: async () => {
          try {
            resolve(await task());
          } catch (error) {
            reject(error);
          }
        },
        reject,
      };
      if (priority) {
        this.pending.unshift(entry);
      } else {
        this.pending.push(entry);
      }
      void this.process();
    });
  }

  clear(reason: Error): void {
    const dropped = this.pending;
    this.pending = [];
    dropped.forEach((entry) => entry.reject(reason));
  }

  private async process(): Promise<void> {
    if (this.active) {
      return;
    }
    this.active = true;
    for (let next = this.pending.shift(); next; next = this.pending.shift()) {
      await next.run();
    }
    this.active = false;
  }
}
