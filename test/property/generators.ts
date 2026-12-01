// Deterministic property-test settings and the small models used where the real unit spawns a
// process or reads a clock. Every property passes the same seed, so a failure reproduces exactly.
export const PROPERTY_SEED = 20261130;
export const PROPERTY_RUNS = 50;

export const propertyOptions = { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS } as const;

// The supervisor gives a Pre five seconds. The budget starts at the admission checkpoint, not at
// process start. `admissionDeadline` mirrors `watch.end = Math.max(watch.end, now + budget)`.
export const PRE_BUDGET_MS = 5_000;

export interface AdmissionDeadline {
  start: number;
  admission: number;
  deadline: number;
  remaining: number;
}

export function admissionDeadline(start: number, admission: number, budget = PRE_BUDGET_MS): AdmissionDeadline {
  if (admission < start) throw new Error("admission cannot precede process start");
  const beforeAdmission = start + budget;
  const deadline = Math.max(beforeAdmission, admission + budget);
  return { start, admission, deadline, remaining: deadline - admission };
}

export interface HangOutcome {
  killed: boolean;
  killAt: number | null;
  endedAt: number;
}

// A child that printed a checkpoint and then hangs is killed one budget after that checkpoint.
export function hangOutcome(admission: number, hang: number, budget = PRE_BUDGET_MS): HangOutcome {
  const deadline = admission + budget;
  const killAt = admission + hang >= deadline ? deadline : null;
  return { killed: killAt !== null, killAt, endedAt: killAt ?? admission + hang };
}

export interface TimeoutOutcome {
  timedOut: boolean;
  killAt: number | null;
  engineDeadAt: number;
  denyAt: number;
}

// `child()` kills on expiry and awaits `proc.exited` before it returns the timeout. The model keeps
// the ordering: the deny is timestamped no earlier than the engine's death.
export function timeoutOutcome(admission: number, exitAfter: number, killLatency: number, budget = PRE_BUDGET_MS): TimeoutOutcome {
  const deadline = admission + budget;
  const timedOut = exitAfter > budget;
  const killAt = timedOut ? deadline : null;
  const engineDeadAt = timedOut ? deadline + killLatency : admission + exitAfter;
  return { timedOut, killAt, engineDeadAt, denyAt: engineDeadAt };
}

// A deterministic path/source pair for the architecture check.
export function importSource(specifier: string, form: string): string {
  switch (form) {
    case "named": return `import { NextResponse } from "${specifier}";\nexport const value = NextResponse;\n`;
    case "namespace": return `import * as next from "${specifier}";\nexport const value = next;\n`;
    case "default": return `import next from "${specifier}";\nexport const value = next;\n`;
    case "require": return `const next = require("${specifier}");\nexport const value = next;\n`;
    case "dynamic": return `export async function load() { return await import("${specifier}"); }\n`;
    case "type": return `import type { NextResponse } from "${specifier}";\nexport type Value = NextResponse;\n`;
    default: throw new Error(`unknown import form: ${form}`);
  }
}

