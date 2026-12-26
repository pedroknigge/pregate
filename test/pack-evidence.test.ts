import { expect, test } from "bun:test";
import report from "../bench/precision-report.json" with { type: "json" };
import { PACK_EVIDENCE, evidenceLabel, type EvidenceStatus } from "../src/pack-evidence.ts";

test("the evidence map matches the precision report and labels the automatic gate", () => {
  const expected: Record<string, { status: EvidenceStatus; truePositives: number; labeled: number }> = Object.fromEntries(
    report.packs.map((p) => [p.pack, { status: p.status as EvidenceStatus, truePositives: p.truePositives, labeled: p.labeled }]),
  );
  expect(PACK_EVIDENCE).toEqual(expected);
  expect(evidenceLabel("senior")).toBe("measured 11/11");
  expect(evidenceLabel("core")).toBe("builtin");
  expect(evidenceLabel("typescript")).toBe("small sample 4/4");
  expect(evidenceLabel("javascript")).toBe("no evidence");
  expect(evidenceLabel("python")).toBe("small sample 3/3");
  expect(evidenceLabel("nextjs")).toBe("no evidence");
  expect(evidenceLabel("local-pack")).toBe("no data");
});
