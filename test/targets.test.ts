import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findTargets, gitChanges, parseDiff, targetsFromDiff } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "specgap-targets-"));
  dirs.push(root);
  write(root, files);
  return root;
}
function write(root: string, files: Record<string, string>) {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  }
}
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.email=test@example.com", "-c", "user.name=test", ...args], { encoding: "utf8" });

const SHOP = `import { round, unused } from "./money.ts";
import type { Cart } from "./types.ts";
import * as log from "./log.ts";

const TAX = 0.08;

/** Total in cents, tax included. */
export function total(cart: Cart): number {
  return round(cart.items.reduce((s, i) => s + i.cents * i.qty, 0) * (1 + TAX));
}

export const label = (n: number): string => (n === 0 ? "empty" : \`\${n} items\`);

export const format = {
  /** Price for a shopper. */
  price(cents: number): string {
    log.info("price");
    return "$" + (cents / 100).toFixed(2);
  },
};

class Base { hello() { return "hi"; } }
export class Shop extends Base {
  greet(name: string) { return name + this.tag(); }
  hello() { return super.hello(); }
  tag() { return "!"; }
}
`;
const FILES = {
  "src/shop.ts": SHOP,
  "src/types.ts": "export type Line = { cents: number; qty: number };\nexport interface Cart { items: Line[]; coupon?: Coupon }\ntype Coupon = { code: string };\nexport type Unrelated = { x: 1 };\n",
  "src/money.ts": "export const round = (x: number) => Math.round(x);\nexport const unused = 1;\n",
  "src/log.ts": "export function info(s: string) {}\n",
  "src/shop.test.ts": "import { total } from './shop.ts';\n",
};

describe("findTargets", () => {
  it("locates functions, arrows, object methods and class methods by file#name", () => {
    const root = project(FILES);
    const d = findTargets(root, ["src/shop.ts#total", "src/shop.ts#label", "src/shop.ts#format.price", "src/shop.ts#Shop.greet"]);
    expect(d.targets.map((t) => [t.id, t.kind])).toEqual([
      ["src/shop.ts#total", "function"],
      ["src/shop.ts#label", "arrow"],
      ["src/shop.ts#format.price", "method"],
      ["src/shop.ts#Shop.greet", "method"],
    ]);
    expect(d.skipped).toEqual([]);
  });

  it("reports what it cannot splice instead of guessing", () => {
    const root = project(FILES);
    const d = findTargets(root, ["src/shop.ts#Shop.hello", "src/shop.ts#nothing", "src/gone.ts#f"]);
    expect(d.targets).toEqual([]);
    expect(d.skipped.map((s) => [s.name, s.reason])).toEqual([
      ["Shop.hello", "uses super"],
      ["nothing", "no addressable function with this name"],
      ["f", "file not found"],
    ]);
  });

  it("masks the body and packs the signature, the types it names (transitively), its imports and the locals it uses", () => {
    const root = project(FILES);
    const [t] = findTargets(root, ["src/shop.ts#total"]).targets;
    expect(t!.context.signature).toBe("/** Total in cents, tax included. */\nexport function total(cart: Cart): number { /* body removed */ }");
    expect(t!.context.imports).toEqual(['import { round } from "./money.ts";', 'import type { Cart } from "./types.ts";']);
    expect(t!.context.types).toEqual(["export interface Cart { items: Line[]; coupon?: Coupon }", "export type Line = { cents: number; qty: number };", "type Coupon = { code: string };"]);
    expect(t!.context.locals).toEqual(["const TAX = 0.08;"]);
    expect(t!.context.imported).toEqual(["export const round = (x: number) => { /* body removed */ };"]);
    expect(JSON.stringify(t!.context)).not.toContain("reduce");
    expect(JSON.stringify(t!.context)).not.toContain("Math.round");

    const [p] = findTargets(root, ["src/shop.ts#format.price"]).targets;
    expect(p!.context.signature).toBe("/** Price for a shopper. */\nprice(cents: number): string { /* body removed */ }");
    expect(p!.context.imports).toEqual(['import * as log from "./log.ts";']);
  });

  it("packs the value a type is made from with typeof, so the generator sees the allowed names", () => {
    const root = project({
      "src/kinds.ts": 'export const KINDS = ["ordering-only", "value-change"] as const;\nexport type Kind = (typeof KINDS)[number];\n',
      "src/classify.ts": 'import type { Kind } from "./kinds.ts";\n\nexport function classify(a: unknown[], b: unknown[]): Kind {\n  return a.length === b.length ? "ordering-only" : "value-change";\n}\n',
    });
    const [t] = findTargets(root, ["src/classify.ts#classify"]).targets;
    expect(t!.context.types).toEqual(["export type Kind = (typeof KINDS)[number];", 'export const KINDS = ["ordering-only", "value-change"] as const;']);
  });

  it("skips an id that points outside the root, as a tampered cache entry could", () => {
    const outer = project({ "outside.ts": "export function f() {\n  return 1;\n}\n", "app/src/a.ts": "export function g() {\n  return 1;\n}\n" });
    const d = findTargets(join(outer, "app"), ["../outside.ts#f", "/etc/hosts#f"]);
    expect(d.targets).toEqual([]);
    expect(d.skipped).toEqual([
      { file: "../outside.ts", name: "f", reason: "outside the root" },
      { file: "/etc/hosts", name: "f", reason: "outside the root" },
    ]);
  });

  it("hashes a function's own text: editing another function in the same file keeps its hash", () => {
    const root = project(FILES);
    const ids = ["src/shop.ts#total", "src/shop.ts#label"];
    const before = findTargets(root, ids).targets.map((t) => t.hash);
    write(root, { "src/shop.ts": SHOP.replace('"empty"', '"Your cart is empty"') });
    const after = findTargets(root, ids).targets.map((t) => t.hash);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
  });
});

describe("targetsFromDiff", () => {
  it("picks the functions a commit range touched, including a pure deletion inside a body, and skips tests", () => {
    const root = project(FILES);
    git(root, "init", "-q");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base");
    const edited = SHOP.replace('"empty"', '"nothing yet"').replace('    log.info("price");\n', "").replace("const TAX = 0.08;", "const TAX = 0.1;");
    write(root, { "src/shop.ts": edited, "src/shop.test.ts": "import { total } from './shop.ts';\n// edited\n" });
    git(root, "commit", "-qam", "change");
    const d = targetsFromDiff(root, gitChanges(root, "HEAD~1"));
    expect(d.targets.map((t) => t.id)).toEqual(["src/shop.ts#label", "src/shop.ts#format.price"]);
    expect(d.skipped).toEqual([{ file: "src/shop.ts", line: 5, reason: "1 changed line(s) outside any addressable function" }]);
  });

  it("finds a changed function in a file whose name is not ASCII or holds a space", () => {
    const root = project({ "src/café.ts": "export function f(x: number) {\n  return x;\n}\n", "src/my file.ts": "export function g(x: number) {\n  return x;\n}\n" });
    git(root, "init", "-q");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base");
    write(root, { "src/café.ts": "export function f(x: number) {\n  return x + 1;\n}\n", "src/my file.ts": "export function g(x: number) {\n  return x + 1;\n}\n" });
    git(root, "commit", "-qam", "change");
    const d = targetsFromDiff(root, gitChanges(root, "HEAD~1"));
    expect(d.targets.map((t) => t.id).sort()).toEqual(["src/café.ts#f", "src/my file.ts#g"]);
    expect(d.skipped).toEqual([]);
  });

  it("reads a path git quoted, as a diff saved without core.quotePath=false has it", () => {
    const diff = ['diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"', '--- "a/src/caf\\303\\251.ts"', '+++ "b/src/caf\\303\\251.ts"', "@@ -2 +2 @@", "-a", "+b", '+++ "b/src/say \\"hi\\".ts"', "@@ -1 +1 @@"].join("\n");
    expect([...parseDiff(diff).keys()]).toEqual(["src/café.ts", 'src/say "hi".ts']);
  });

  it("reads unified=0 hunks: added and changed lines, and gaps where lines were only deleted", () => {
    const diff = ["diff --git a/x.ts b/x.ts", "--- a/x.ts", "+++ b/x.ts", "@@ -3 +3 @@", "-a", "+b", "@@ -10,2 +9,0 @@", "-c", "-d", "@@ -20,0 +19,2 @@", "+e", "+f", "diff --git a/gone.ts b/gone.ts", "--- a/gone.ts", "+++ /dev/null", "@@ -1 +0,0 @@"].join("\n");
    expect(Object.fromEntries(parseDiff(diff))).toEqual({ "x.ts": { lines: [3, 19, 20], gaps: [9] } });
  });
});
