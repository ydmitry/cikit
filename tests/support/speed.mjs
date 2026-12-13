// For the tests that say a hostile input costs a moment and not minutes (a command of a million characters, a log of 200 MB).
// A fixed limit in milliseconds fails on a machine that other work has slowed down, and says nothing about the code. So the
// limit is given for an idle machine and scaled by how slow this one is: a fixed piece of CPU work is timed before and after
// the real work, and the larger slowdown counts. A pattern that went from linear to quadratic still costs far more than any
// scale this allows.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

/** What the fixed piece of work takes on an idle machine, in milliseconds (about 30 on a current laptop). */
const IDLE_MS = 30;

/** How many times slower this machine is than an idle one right now: at least 1. */
export function slowdown() {
  const started = performance.now();
  let hash = 0;
  for (let i = 0; i < 30_000_000; i += 1) hash = (Math.imul(hash, 31) + i) | 0;
  const took = performance.now() - started;
  return Math.max(1, took / IDLE_MS + (hash === 0.5 ? 1 : 0)); // the second term only keeps the loop from being optimised away
}

/** Start timing; `assertWithin(budgetMs, what)` checks that the work since took at most `budgetMs` on an idle machine, scaled. */
export function startClock() {
  const before = slowdown();
  const started = Date.now();
  return {
    assertWithin(budgetMs, what = 'the work') {
      const took = Date.now() - started;
      const factor = Math.max(before, slowdown());
      assert.ok(took < budgetMs * factor, `${what} took ${took} ms: over ${budgetMs} ms on an idle machine, ${Math.round(budgetMs * factor)} ms at the slowdown of ${factor.toFixed(1)} measured now`);
    },
  };
}
