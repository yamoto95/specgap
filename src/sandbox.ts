import { fork } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { UserError } from "./errors.ts";
import { LlmError, type Purpose } from "./llm.ts";
import type { ExecutorLink, Job, JobResult, ReplayResult, RunResult } from "./run.ts";

// The environment of the process that runs the project's code and model-written code. It is an
// allowlist: what tools need to start (PATH, HOME, locale, temp dirs, NODE_*), CI, and the variables
// specgap.config names in `env`.

const ALLOWED = /^(?:PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_\w+|TERM|TZ|TMPDIR|TMP|TEMP|CI|NODE_\w+|FORCE_COLOR|NO_COLOR|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA)$/i;
/** Never passed, whatever the allowlist or the config says: the model's credentials, GitHub's tokens, npm's token. */
const NEVER = /^(?:ANTHROPIC_\w*|CLAUDE_\w*|ACTIONS_\w*|GITHUB_TOKEN|GH_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|NODE_AUTH_TOKEN|NPM_TOKEN)$/i;
/** An allowlisted name that still looks like a credential (NODE_AUTH_TOKEN, a NODE_*_SECRET) is dropped unless the config names it. */
const SECRET = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|PRIVATE_?KEY/i;

/** The executor's environment: the allowlist and the config's `env` names, never a credential. */
export function executorEnv(env: NodeJS.ProcessEnv, named: readonly string[] = []): Record<string, string> {
  const refused = named.filter((n) => NEVER.test(n));
  if (refused.length) throw new UserError(`specgap.config env names ${refused.join(", ")}: specgap never passes its own or GitHub's credentials to the code it runs`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || NEVER.test(k)) continue;
    if (named.includes(k) || (ALLOWED.test(k) && !SECRET.test(k))) out[k] = v;
  }
  return out;
}

// ---- the executor process ----

/** The child's entry, next to this file: `executor.ts` from the sources, `executor.js` from the build. */
const ENTRY = fileURLToPath(new URL(`./executor${extname(fileURLToPath(import.meta.url))}`, import.meta.url));
/** What the executor printed is kept for an error message only; tests and their children write there too. */
const KEEP_OUTPUT = 8_000;
/** After the executor exits, how long a process it left behind may hold its output open. */
const CLOSE_GRACE_MS = 2_000;

export type WireError = { name: string; message: string; kind?: LlmError["kind"]; stack?: string };
export const toWire = (e: unknown): WireError => {
  const err = e instanceof Error ? e : new Error(String(e));
  return { name: err.name, message: err.message, ...(e instanceof LlmError ? { kind: e.kind } : {}), ...(err.stack ? { stack: err.stack } : {}) };
};
export const fromWire = (w: WireError): Error => {
  if (w.name === "UserError") return new UserError(w.message);
  if (w.name === "LlmError") return new LlmError(w.message, w.kind ?? "failed");
  const e = new Error(w.message);
  e.stack = `${w.name}: ${w.message}\n    (in the executor)\n${(w.stack ?? "").split("\n").slice(1).join("\n")}`;
  return e;
};

export type ToParent = { t: "llm"; id: number; purpose: Purpose; prompt: string } | { t: "stats"; id: number } | { t: "done"; result: RunResult | ReplayResult } | { t: "fail"; error: WireError };
export type ToChild = { t: "job"; job: Job } | { t: "reply"; id: number; ok: true; value: unknown } | { t: "reply"; id: number; ok: false; error: WireError };

/**
 * Runs `job` (a run's `execute`, or `executeReplay`) in a child process with `env` as its whole
 * environment, and answers its model calls with `link`. The child is the leader of its own process group, so whatever it leaves running is
 * killed when it ends. A child that ends without a result (process.exit, a crash, a signal) is an error.
 */
export function inExecutor<J extends Job>(job: J, link: ExecutorLink, env: Record<string, string>): Promise<JobResult<J>> {
  const group = process.platform !== "win32";
  const child = fork(ENTRY, [], { env, execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "advanced", detached: group });
  let output = "";
  const keep = (d: Buffer) => (output = (output + d.toString("utf8")).slice(-KEEP_OUTPUT));
  child.stdout!.on("data", keep);
  child.stderr!.on("data", keep);
  const killAll = () => {
    try {
      if (group && child.pid) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      // already gone
    }
  };
  // The child has its own process group, so a Ctrl-C reaches only this process: pass it on.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const onSignal = (s: NodeJS.Signals) => {
    killAll();
    process.kill(process.pid, s);
  };
  for (const s of signals) process.once(s, onSignal);

  return new Promise<JobResult<J>>((resolve, reject) => {
    let result: JobResult<J> | undefined;
    let failure: Error | undefined;
    const reply = (m: ToChild) => {
      if (child.connected) child.send(m);
    };
    child.on("message", (m: ToParent) => {
      if (m.t === "done") result = m.result as JobResult<J>;
      else if (m.t === "fail") failure = fromWire(m.error);
      else if (m.t === "stats") link.stats().then((value) => reply({ t: "reply", id: m.id, ok: true, value }), (e: unknown) => reply({ t: "reply", id: m.id, ok: false, error: toWire(e) }));
      else if (m.t === "llm") link.call(m.purpose, m.prompt).then((value) => reply({ t: "reply", id: m.id, ok: true, value }), (e: unknown) => reply({ t: "reply", id: m.id, ok: false, error: toWire(e) }));
    });
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    child.on("exit", (code, signal) => {
      exited = { code, signal };
      killAll();
      // A process left behind may still hold the output pipes open; 'close' waits for them.
      setTimeout(() => {
        child.stdout!.destroy();
        child.stderr!.destroy();
      }, CLOSE_GRACE_MS).unref();
    });
    child.on("error", (e) => {
      failure ??= e;
    });
    child.on("close", () => {
      for (const s of signals) process.off(s, onSignal);
      if (result) return resolve(result);
      if (failure) return reject(failure);
      const how = exited?.signal ? `signal ${exited.signal}` : `exit code ${exited?.code ?? "unknown"}`;
      const tail = output.trim() ? `. Its last output:\n${output.trim()}` : "";
      reject(new Error(`the executor stopped before it wrote a report (${how}): the code under test or an alternative may have called process.exit or crashed the process${tail}`));
    });
    child.send({ t: "job", job } satisfies ToChild);
  });
}
