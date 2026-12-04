/** Runs asynchronous work one piece at a time, in the order it was asked for. */
export class Mutex {
  #last: Promise<unknown> = Promise.resolve();

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#last.then(work);
    // A piece that failed never stops the next one.
    this.#last = result.catch(() => {});
    return result;
  }
}
