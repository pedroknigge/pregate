// Runs a command beside other tests. `Bun.spawnSync` stops the whole test process, so tests that only
// wait for a real deadline wait one after the other. With this and `test.concurrent` they wait together.
export interface Ran { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

export async function runAsync(cmd: string[], o: { cwd: string; env: Record<string, string | undefined>; timeout: number; input?: string; killSignal?: NodeJS.Signals }): Promise<Ran> {
  const p = Bun.spawn(cmd, { cwd: o.cwd, env: o.env, stdin: o.input === undefined ? "ignore" : Buffer.from(o.input), stdout: "pipe", stderr: "pipe",
    timeout: o.timeout, killSignal: o.killSignal ?? "SIGTERM" });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code: p.exitCode, signal: p.signalCode as NodeJS.Signals | null, stdout, stderr };
}
