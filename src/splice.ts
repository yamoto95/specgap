import { Node, type SourceFile, SyntaxKind, ts } from "ts-morph";
import { type Candidate, candidates, parse, release } from "./targets.ts";
import type { TargetId } from "./types.ts";

// The switch module: one generated module per source file. Each target becomes a dispatcher that
// reads globalThis.__SPECGAP[targetId] at call time and runs alternative k, or the original by default.
// Every variant sits at the original's position, so closures, module state and `this` stay as they were.
//
//   export function f(...__a) {
//     globalThis.__SPECGAP_SEEN?.add("src/x.ts#f");
//     switch (globalThis.__SPECGAP?.["src/x.ts#f"]) {
//       case 1: return ((() => { /* helpers */ return (function f(a) { ... }); })()).apply(this, __a);
//       default: return (function f(a) { /* original */ }).apply(this, __a);
//     }
//   }

/** globalThis key: targetId -> alternative number. */
export const SELECT = "__SPECGAP";
/** globalThis key: a Set the dispatchers add their target id to when called. */
export const SEEN = "__SPECGAP_SEEN";
/** Non-exported targets are also exported as `${EXPOSE}${topName}`, so an entry can call them. */
export const EXPOSE = "__specgap_";

export interface SpliceRequest {
  id: TargetId;
  name: string;
  /** Alternative k is blocks[k - 1]. */
  blocks: readonly string[];
}

export type BlockResult = { ok: true } | { ok: false; error: string };

export interface SplicedFile {
  text: string;
  results: Map<TargetId, BlockResult[]>;
}

const scriptKind = (file: string) =>
  /\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : file.endsWith(".tsx") ? ts.ScriptKind.TSX : file.endsWith(".jsx") ? ts.ScriptKind.JSX : ts.ScriptKind.JS;

function parseErrors(text: string, file: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, scriptKind(file));
  const diags = (sf as unknown as { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics;
  return diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

const topNames = (sf: SourceFile): Set<string> =>
  new Set(
    sf.getStatements().flatMap((s) =>
      Node.isVariableStatement(s) ? s.getDeclarations().map((d) => d.getName()) : Node.isFunctionDeclaration(s) || Node.isClassDeclaration(s) ? [s.getName() ?? ""] : [],
    ),
  );

/** An alternative block -> an expression that evaluates to the alternative function, its helpers in its own scope. */
function alternativeExpr(block: string, file: string, name: string, fileTop: ReadonlySet<string>): string {
  const errors = parseErrors(block, file);
  if (errors.length) throw new Error(`does not parse: ${errors[0]}`);
  const bsf = ts.createSourceFile(file, block, ts.ScriptTarget.Latest, true, scriptKind(file));
  const fn = bsf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name && !!s.body);
  if (!fn) throw new Error(`has no \`function ${name}(...) { ... }\``);
  // An LLM sometimes repeats declarations the file already has; the file's own ones win.
  const declared = (s: ts.Statement): string[] => {
    if (ts.isVariableStatement(s)) return s.declarationList.declarations.map((d) => d.name.getText(bsf));
    const name = (s as ts.Statement & { name?: ts.Node }).name;
    return name && ts.isIdentifier(name) ? [name.text] : [];
  };
  const extras = bsf.statements
    .filter((s) => s !== fn && !ts.isImportDeclaration(s) && !(declared(s).length && declared(s).every((n) => fileTop.has(n))))
    .map((s) => s.getText(bsf))
    .join("\n");
  const fnText = fn.getText(bsf).replace(/^export\s+(?:default\s+)?/, "");
  return `(() => {\n${extras}\nreturn (${fnText});\n})()`;
}

const MODIFIERS_OF_DECL = new Set([SyntaxKind.ExportKeyword, SyntaxKind.DefaultKeyword]);

/** The original function as an expression, and the dispatcher text that replaces `range`. */
function dispatcher(c: Candidate, id: TargetId, cases: string[]): { range: [number, number]; text: string } {
  const short = c.name.slice(c.name.lastIndexOf(".") + 1);
  const key = JSON.stringify(id);
  const body = (orig: string) =>
    `{\nglobalThis.${SEEN}?.add(${key});\nswitch (globalThis.${SELECT}?.[${key}]) {\n${cases.join("\n")}\ndefault: return (${orig}).apply(this, __a);\n}\n}`;
  const fn = c.fn;
  if (Node.isFunctionDeclaration(fn)) {
    const mods = fn.getModifiers().filter((m) => MODIFIERS_OF_DECL.has(m.getKind()));
    const orig = fn.getText().slice(mods.length ? mods[mods.length - 1]!.getEnd() - fn.getStart() : 0).trimStart();
    return { range: [fn.getStart(), fn.getEnd()], text: `${mods.map((m) => m.getText() + " ").join("")}function ${short}(...__a) ${body(orig)}` };
  }
  if (Node.isArrowFunction(fn) || Node.isFunctionExpression(fn)) {
    return { range: [fn.getStart(), fn.getEnd()], text: `function ${short}(...__a) ${body(`(${fn.getText()})`)}` };
  }
  const method = fn.asKindOrThrow(SyntaxKind.MethodDeclaration);
  const kept = method.getModifiers().filter((x) => x.getKind() !== SyntaxKind.AsyncKeyword);
  const afterName = method.getText().slice(method.getNameNode().getEnd() - method.getStart());
  const orig = `${method.isAsync() ? "async " : ""}function${method.isGenerator() ? "*" : ""} ${short}${afterName}`;
  return { range: [method.getStart(), method.getEnd()], text: `${kept.map((x) => x.getText() + " ").join("")}${short}(...__a) ${body(orig)}` };
}

const isEsm = (sf: SourceFile) =>
  sf.getImportDeclarations().length > 0 ||
  sf.getExportDeclarations().length > 0 ||
  sf.getExportAssignments().length > 0 ||
  sf.getStatements().some((s) => Node.isModifierable(s) && s.hasModifier(SyntaxKind.ExportKeyword));

/** Builds the switch module for one file. A block that cannot be spliced gets no case and an error result. */
export function spliceFile(file: string, text: string, requests: readonly SpliceRequest[]): SplicedFile {
  const sf = parse(text, file);
  try {
    const all = candidates(sf);
    const fileTop = topNames(sf);
    const results = new Map<TargetId, BlockResult[]>();
    const edits: { range: [number, number]; text: string }[] = [];
    const expose = new Set<string>();
    for (const r of requests) {
      const c = all.find((x) => x.name === r.name);
      if (!c) throw new Error(`${file}: no function ${r.name}`);
      if (c.unsupported) throw new Error(`${file}#${r.name}: ${c.unsupported}`);
      const short = r.name.slice(r.name.lastIndexOf(".") + 1);
      const cases: string[] = [];
      const res: BlockResult[] = r.blocks.map((block, i) => {
        try {
          cases.push(`case ${i + 1}: return (${alternativeExpr(block, file, short, fileTop)}).apply(this, __a);`);
          return { ok: true };
        } catch (e) {
          return { ok: false, error: (e as Error).message };
        }
      });
      results.set(r.id, res);
      edits.push(dispatcher(c, r.id, cases));
      expose.add(c.topName);
    }
    let out = text;
    for (const e of edits.sort((a, b) => b.range[0] - a.range[0])) out = out.slice(0, e.range[0]) + e.text + out.slice(e.range[1]);
    if (isEsm(sf) && expose.size) out += `\nexport { ${[...expose].map((n) => `${n} as ${EXPOSE}${n}`).join(", ")} };\n`;
    const errors = parseErrors(out, file);
    if (errors.length) throw new Error(`${file}: the switch module does not parse: ${errors[0]}`);
    return { text: out, results };
  } finally {
    release(sf);
  }
}
