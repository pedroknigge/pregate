import { expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  admissionDeadline, hangOutcome, PRE_BUDGET_MS, propertyOptions, timeoutOutcome,
} from "./generators.ts";

// `supervise` starts the watch at process start, then `child` extends it at the first input or
// admission checkpoint: `watch.end = Math.max(watch.end, now + budget)`. A cold start before that
// line therefore does not consume the Pre budget. The model is used because `child` spawns a real
// process and races a real timer; a property over wall-clock time would not be deterministic.
test("pre budget starts at admission, not at process start", () => {
  fc.assert(fc.property(
    fc.integer({ min: 0, max: 60_000 }),
    fc.integer({ min: 0, max: 60_000 }),
    (start, coldStart) => {
      const admission = start + coldStart;
      const watch = admissionDeadline(start, admission);
      expect(watch.remaining).toBe(PRE_BUDGET_MS);
      expect(watch.deadline).toBe(admission + PRE_BUDGET_MS);
      expect(watch.deadline).toBeGreaterThanOrEqual(start + PRE_BUDGET_MS);
      if (coldStart > 0) expect(watch.deadline).toBeGreaterThan(start + PRE_BUDGET_MS);
    },
  ), propertyOptions);
});

// Extending the deadline so cold start is not charged must not let a hang after admission run past
// one budget. The model keeps the checkpoint time separate from the budget it starts.
test("a hang after admission is cut one budget after the admission checkpoint", () => {
  fc.assert(fc.property(
    fc.integer({ min: 0, max: 1_000_000 }),
    fc.integer({ min: 0, max: 30_000 }),
    (admission, hang) => {
      const outcome = hangOutcome(admission, hang);
      if (hang >= PRE_BUDGET_MS) {
        expect(outcome.killed).toBe(true);
        expect(outcome.killAt).toBe(admission + PRE_BUDGET_MS);
        expect(outcome.endedAt).toBe(admission + PRE_BUDGET_MS);
      } else {
        expect(outcome.killed).toBe(false);
        expect(outcome.killAt).toBeNull();
        expect(outcome.endedAt).toBe(admission + hang);
      }
    },
  ), propertyOptions);
});

// `child` resolves the expiry race, sends SIGKILL, and awaits `proc.exited` before it returns the
// timeout. The deny is timestamped no earlier than the engine's death.
test("a timed-out engine is dead before the deny returns", () => {
  const exitAfter = fc.oneof(
    fc.integer({ min: 0, max: PRE_BUDGET_MS - 1 }),
    fc.integer({ min: PRE_BUDGET_MS + 1, max: 30_000 }),
  );
  fc.assert(fc.property(
    fc.integer({ min: 0, max: 1_000_000 }),
    exitAfter,
    fc.integer({ min: 0, max: 100 }),
    (admission, exit, latency) => {
      const outcome = timeoutOutcome(admission, exit, latency);
      expect(outcome.denyAt).toBeGreaterThanOrEqual(outcome.engineDeadAt);
      if (outcome.timedOut) {
        expect(outcome.killAt).toBe(admission + PRE_BUDGET_MS);
        expect(outcome.engineDeadAt).toBe(admission + PRE_BUDGET_MS + latency);
        expect(outcome.denyAt).toBeGreaterThanOrEqual(outcome.killAt!);
        expect(outcome.denyAt).toBe(outcome.engineDeadAt);
      } else {
        expect(outcome.killAt).toBeNull();
        expect(outcome.denyAt).toBe(admission + exit);
      }
    },
  ), propertyOptions);
});
