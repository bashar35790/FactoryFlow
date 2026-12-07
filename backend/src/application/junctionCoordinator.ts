export class JunctionCoordinator {
  private readonly tails = new Map<string, Promise<void>>();

  enqueue<T>(junctionId: string, task: () => T | Promise<T>): Promise<T> {
    const previous = this.tails.get(junctionId) ?? Promise.resolve();
    const result = previous.then(() => task());
    const tail = result.then(
      () => undefined,
      () => undefined,
    );

    this.tails.set(junctionId, tail);
    void tail.then(() => {
      if (this.tails.get(junctionId) === tail) {
        this.tails.delete(junctionId);
      }
    });

    return result;
  }

  /** Resolves after the junction has no queued/running tasks. */
  async whenIdle(junctionId: string): Promise<void> {
    for (;;) {
      const tail = this.tails.get(junctionId);
      if (!tail) {
        return;
      }
      await tail;
      if (this.tails.get(junctionId) === tail) {
        return;
      }
    }
  }

  /** Junction ids with at least one queued/running task (diagnostics/tests). */
  activeJunctions(): string[] {
    return [...this.tails.keys()];
  }

  isActive(junctionId: string): boolean {
    return this.tails.has(junctionId);
  }
}
