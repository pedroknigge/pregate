export const CONTRACT_VERSION: "v1";

export type SkillScope = "global" | "project";

export interface PlaceOptions {
  name?: string;
  names?: string[];
  files?: Record<string, string>;
  scope?: SkillScope;
  home?: string;
  projectRoot?: string;
  root?: string;
  env?: NodeJS.ProcessEnv;
  json?: boolean;
  fix?: boolean;
  reportForeign?: boolean;
}

export interface DoctorFinding {
  kind: string;
  path?: string;
  name: string;
  root?: string;
  owned?: boolean;
  harness?: string;
  severity?: string;
  detail?: string;
  unverified?: boolean;
}

export interface DoctorReport {
  ok: boolean;
  scope: SkillScope;
  contract: string;
  canonical: { path: string; state: string };
  adapter: { state: string; path: string | null } | null;
  skills: unknown[];
  findings: DoctorFinding[];
  moved: { from: string; to: string; name?: string; kind?: string }[];
}

export function frontmatterName(text: string): string | null;
export function rootsFor(opts: PlaceOptions): { id: string; path: string; scope: string; base: string }[];
export function formatDoctor(report: DoctorReport, json: boolean): string;
export function doctor(opts?: PlaceOptions): { code: 0 | 1; report: DoctorReport; text: string };
export function cleanup_legacy(opts: PlaceOptions & { name: string; move?: boolean; trashStamp?: string }): {
  moved: { from: string; to: string; name: string; kind: string }[];
  canonical: string;
};
export function install(opts: PlaceOptions & { name: string; files: Record<string, string> }): {
  canonical: string;
  adapter: { kind: string; path?: string; reason?: string };
  moved: { from: string; to: string }[];
};
export function uninstall(opts: PlaceOptions & { name: string }): { removed: string[] };
export function parseDoctorArgs(argv: string[]): { opts?: PlaceOptions; error?: string };
