/**
 * The wait at quit: every member (a bounded stop, each started here) is waited for until it settles, whether it
 * resolves, rejects or throws before it returns a promise, and then `finish` is called once. A member that fails
 * never ends the wait for the others, which may still be writing.
 */
export function quitBarrier(members: ReadonlyArray<() => unknown>, finish: () => void): Promise<void> {
  const started = members.map((m) => {
    try { return Promise.resolve(m()); } catch (e) { return Promise.reject(e); }
  });
  return Promise.allSettled(started).then(() => finish());
}
