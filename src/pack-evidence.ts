// Generated from bench/precision-report.json. test/pack-evidence.test.ts fails when the two drift.
// A pack with no evidence is labeled in the list, guide, scan and the pack reference.
export type EvidenceStatus = "validated" | "low-precision" | "small-sample" | "unmeasured";
export interface PackEvidence { status: EvidenceStatus; truePositives: number; labeled: number }
export const PACK_EVIDENCE: Record<string, PackEvidence> = {
  "agent-practices": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "angular": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "architecture": { status: "validated", truePositives: 12, labeled: 12 },
  "astro": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "authjs": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "clean-code": { status: "validated", truePositives: 6, labeled: 6 },
  "consumer-saas": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "core": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "cyber-hardening": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "dcouplr": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "ddd": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "design-invariants": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "drizzle": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "enterprise-ready": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "express": { status: "small-sample", truePositives: 3, labeled: 3 },
  "firebase": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "go": { status: "validated", truePositives: 16, labeled: 16 },
  "hono": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "javascript": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "maintainability": { status: "validated", truePositives: 10, labeled: 10 },
  "mattpocock": { status: "validated", truePositives: 11, labeled: 12 },
  "mongodb": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "musk": { status: "validated", truePositives: 14, labeled: 14 },
  "nestjs": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "next-website": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "nextjs": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "node": { status: "validated", truePositives: 11, labeled: 11 },
  "nuxt": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "postgres": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "pqc-readiness": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "prisma": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "pstack": { status: "small-sample", truePositives: 5, labeled: 5 },
  "python": { status: "small-sample", truePositives: 3, labeled: 3 },
  "react": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "react-native": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "redis": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "rust": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "security-audit": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "senior": { status: "validated", truePositives: 11, labeled: 11 },
  "solana": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "supabase": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "svelte": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "sveltekit": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "tailwind": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "tanstack-query": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "testing": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "trpc": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "typescript": { status: "small-sample", truePositives: 4, labeled: 4 },
  "vercel": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "vibe-proof": { status: "unmeasured", truePositives: 0, labeled: 0 },
  "vue": { status: "unmeasured", truePositives: 0, labeled: 0 },
};

export function packEvidence(ns: string): PackEvidence | null { return PACK_EVIDENCE[ns] ?? null; }

// The report status in one phrase for a list line. `no data` is a local or Git source that the report does not cover.
export function evidenceLabel(ns: string): string {
  if (ns === "core") return "builtin";
  const e = packEvidence(ns);
  if (e === null) return "no data";
  if (e.status === "unmeasured") return "no evidence";
  const kind = e.status === "validated" ? "measured" : e.status === "low-precision" ? "below bar" : "small sample";
  return `${kind} ${e.truePositives}/${e.labeled}`;
}
