/**
 * The brain answers one request at a time and keeps one chat's prompt in its cache. What M1 asks it
 * in the background (chat titles, notes from what the user said, idea suggestions) gives way to
 * the user: it waits while a reply is being written and stops the moment the user sends something,
 * so it never holds up an answer or lands between the steps of one.
 */
const jobs = new Set();
let replies = 0;
const STOPPED = Symbol("stopped");

export const side = {
  /** What run returns when a reply got in the way. */
  STOPPED,

  /** Whether a reply is being written. */
  get busy() {
    return replies > 0;
  },

  /** A reply starts: background requests stop. */
  replyStarted() {
    replies++;
    for (const c of jobs) c.abort();
  },

  replyEnded() {
    replies = Math.max(0, replies - 1);
  },

  /**
   * Runs one background request with a signal that a reply aborts. Returns STOPPED, without asking,
   * while a reply is being written or if one started before it finished.
   */
  async run(fn) {
    if (replies) return STOPPED;
    const c = new AbortController();
    jobs.add(c);
    try {
      return await fn(c.signal);
    } catch (e) {
      if (c.signal.aborted) return STOPPED;
      throw e;
    } finally {
      jobs.delete(c);
    }
  },
};
