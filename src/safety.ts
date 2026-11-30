import { isObject, pyStr, truthy } from "./codec.ts";
import { failingExit } from "./diff.ts";
import type { SafetyKind, Value } from "./types.ts";

// The safety floor: events on one side of an outcome that must always be raised.
// Structural: it reads the outcome envelope ({ok}, {throws, msg}, {crash}, {timeout}, {polluted})
// and needs no entry kind.

export interface SafetyEvent {
  kind: SafetyKind;
  message: string;
}

export const V8_RUNTIME =
  /Cannot read properties of|is not a function|is not defined|is not iterable|Maximum call stack|Invalid array length|undefined \(reading/;
const RUNTIME_CLASSES = new Set(["TypeError", "ReferenceError", "RangeError", "SyntaxError", "InternalError"]);
/** A V8 stack frame: `at f (file.js:1:2)` or `at file.js:1:2`. */
const STACK_FRAME = /\bat (?:[^()\n]* )?\(?[^\s()]+:\d+:\d+\)?/;

const text = (v: Value | undefined): string | null => (typeof v === "string" ? v : null);

/**
 * `o` is a decoded `out`, the full outcome with messages. Its fields: `ok` (what the entry returned:
 * any value, `{status, body}` from the HTTP adapter, `{exit, lines, error}` from a CLI), `throws` and
 * `msg` (the class and message of what it threw), `timeout`, `polluted` (the built-in prototypes it
 * patched), `argsAfter`, and `crash` with `exit` (the call that ended the process).
 */
export function detectSafety(o: Value): SafetyEvent | null {
  if (!isObject(o)) return null;
  if (truthy(o.crash)) return { kind: "crash", message: typeof o.exit === "string" ? `called ${o.exit}` : "process exited" };
  if (truthy(o.timeout)) return { kind: "timeout", message: "no output within the stall window" };
  if (truthy(o.polluted)) {
    const p = o.polluted!;
    return { kind: "pollution", message: Array.isArray(p) ? p.map((x) => pyStr(x)).join(",") : pyStr(p) };
  }
  const thrown = text(o.throws);
  const msg = text(o.msg);
  if (thrown !== null && (RUNTIME_CLASSES.has(thrown) || (msg !== null && V8_RUNTIME.test(msg)))) {
    return { kind: "runtime-error", message: `${thrown}: ${pyStr(o.msg)}` };
  }
  const ok = o.ok;
  if (!isObject(ok)) return null;

  const status = ok.status;
  if (typeof status === "number" && Number.isInteger(status)) {
    // The HTTP adapter answers {status, body}; a function entry may return {status, error} or {status, message} itself.
    const body = ok.body;
    const fields = [ok.error, ok.message, ...(typeof body === "string" ? [body] : isObject(body) ? [body.error, body.message] : [])];
    for (const field of fields) {
      const t = text(field);
      if (t !== null && V8_RUNTIME.test(t)) return { kind: "runtime-error", message: `HTTP ${status} leaks an internal message: ${t}` };
    }
    if (status >= 500) {
      for (const field of fields) {
        const t = text(field);
        if (t !== null && STACK_FRAME.test(t)) return { kind: "runtime-error", message: `HTTP ${status} leaks a stack trace: ${t}` };
      }
    }
  }

  const exit = Object.hasOwn(ok, "exit") ? ok.exit! : undefined;
  if (exit === "uncaught") return { kind: "runtime-error", message: `exit uncaught: ${pyStr(ok.error)}` };
  if (exit !== undefined && failingExit(exit)) {
    const lines = Array.isArray(ok.lines) ? ok.lines : [];
    const hit = [...lines, ok.error].map(text).find((t) => t !== null && V8_RUNTIME.test(t));
    if (hit) return { kind: "runtime-error", message: `exit ${pyStr(exit)}: ${hit}` };
  }
  return null;
}
