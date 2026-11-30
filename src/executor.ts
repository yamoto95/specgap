import { execute, executeReplay, type ExecutorLink, type Job } from "./run.ts";
import { fromWire, type ToChild, type ToParent, toWire } from "./sandbox.ts";

// The executor process, started by sandbox.ts: one job in over the IPC channel, one result out. It
// runs the project's code and the model's alternatives, and its environment holds no credential; a
// model call goes to the parent, which makes it.

const exit = process.exit.bind(process);
const send = (m: ToParent) => new Promise<void>((resolve) => process.send!(m, () => resolve()));
const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let next = 0;
const ask = <T>(m: Omit<Extract<ToParent, { t: "llm" }>, "id"> | Omit<Extract<ToParent, { t: "stats" }>, "id">) =>
  new Promise<T>((resolve, reject) => {
    const id = next++;
    waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
    process.send!({ ...m, id });
  });

async function start(job: Job) {
  try {
    const link: ExecutorLink = { call: (purpose, prompt) => ask({ t: "llm", purpose, prompt }), stats: () => ask({ t: "stats" }) };
    const result = job.kind === "run" ? await execute(job.plan, link) : await executeReplay(job.plan);
    await send({ t: "done", result });
  } catch (e) {
    await send({ t: "fail", error: toWire(e) });
  }
  exit(0);
}

process.on("message", (m: ToChild) => {
  if (m.t === "job") void start(m.job);
  else {
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.ok) w?.resolve(m.value);
    else w?.reject(fromWire(m.error));
  }
});
