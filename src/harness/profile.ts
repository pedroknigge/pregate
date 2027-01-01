import type { Emission, HarnessId, HookEnv, HookEvent, HookKind, Rejected } from "../types.ts";
import * as agy from "./agy.ts";
import * as claude from "./claude.ts";
import * as codex from "./codex.ts";
import * as cursor from "./cursor.ts";
import * as grok from "./grok.ts";
import * as fx from "./fx.ts";
import * as opencode from "./opencode.ts";
import { parse, type WireDecision } from "./wire.ts";

interface Adapter {
  VERIFIED: string;
  decode(event: HookKind, raw: string, env: HookEnv): HookEvent | Rejected | null;
  encode(kind: HookEvent["kind"], scoped: WireDecision, flag?: boolean): Emission;
}
export const HARNESSES = { "claude-code": claude, codex, cursor, grok, agy, opencode, fx } satisfies Record<HarnessId, Adapter>;

// MH-03: the payload names the harness before the flag does, because one registration in
// ~/.claude/settings.json serves Claude Code, Cursor and Grok. Only top-level keys count: content
// that spells "cursor_version" inside a Write cannot switch the profile. GROK_HOOK_EVENT alone does
// not either: harnesses inherit their parent's environment.
// hookEventName carries Grok's snake_case event (`pre_tool_use`), which Claude Code does not send.
const GROK_EVENT = new Set([
  "pre_tool_use", "post_tool_use", "post_tool_use_failure", "permission_denied", "notification",
  "stop", "stop_failure", "subagent_stop", "subagent_start", "session_start", "session_end", "user_prompt_submit",
]);

export function profile(flag: HarnessId, raw: string, env: HookEnv): HarnessId {
  if (flag === "codex" || flag === "agy") return flag;
  const p = parse(raw);
  if (p === null) return flag;
  // GROK_HOOK_EVENT alone does not select Grok: other harnesses inherit their parent's environment.
  // A Grok event name does, including when that variable is unset, so a camelCase envelope judged
  // under --harness claude-code is the Grok adapter and not a payload-unrecognized note.
  if (Object.hasOwn(p, "hookEventName") && (env.grokEvent !== null || (typeof p.hookEventName === "string" && GROK_EVENT.has(p.hookEventName)))) return "grok";
  return Object.hasOwn(p, "cursor_version") ? "cursor" : flag;
}

// Cursor spells the event in snake case. Grok spells the same event in camel case.
export function subagentEvent(raw: string): boolean {
  const p = parse(raw);
  return p !== null && [p.hook_event_name, p.hookEventName].some((name) => typeof name === "string" && /^subagent/i.test(name));
}
