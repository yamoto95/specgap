import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { type ArrowFunction, type FunctionDeclaration, type FunctionExpression, type MethodDeclaration, Node, Project, type SourceFile, SyntaxKind, ts } from "ts-morph";
import type { Target, TargetId } from "./types.ts";

// Target discovery: which functions a diff changed, located with ts-morph, hashed, and masked into the
// context a generator would see. Everything here is syntactic: no type checker, no program.

export type TargetKind = "function" | "arrow" | "fnexpr" | "method";

/** What a generator sees instead of the file: no function body, no other function's body. */
export interface PromptContext {
  /** The declaration with its JSDoc and its body replaced by a marker. */
  signature: string;
  /**
   * Type, interface and enum declarations the function refers to, or that the signatures of its imported
   * values refer to, from its file or a relative import, transitively (at most 40).
   */
  types: string[];
  /** The file's import declarations, cut down to the names the function uses. */
  imports: string[];
  /** Other top-level declarations of the file the function uses. Functions appear with their bodies removed. */
  locals: string[];
  /** Declarations of the values it imports by name from the project's own files, with every function body removed. */
  imported: string[];
}

export interface ChangedTarget extends Target {
  kind: TargetKind;
  /** sha256 of the declaration's text, its signature and JSDoc included. The per-function cache key. */
  hash: string;
  context: PromptContext;
}

export interface Skipped {
  file: string;
  name?: string;
  line?: number;
  reason: string;
}

export interface Discovery {
  targets: ChangedTarget[];
  skipped: Skipped[];
}

// A path glob: "**" spans directories ("**" plus a slash also matches no directory), "*" and "?" stay within one segment.
export function pathGlob(pat: string): RegExp {
  let re = "";
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i]!;
    if (c === "*" && pat[i + 1] === "*") {
      const slash = pat[i + 2] === "/";
      re += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += "\\^$.+()[]{}|".includes(c) ? `\\${c}` : c;
  }
  return new RegExp(`^${re}$`);
}
export const matchesAny = (file: string, globs: readonly string[]) => globs.some((g) => pathGlob(g).test(file));

export const BODY_MARKER = "{ /* body removed */ }";
export const DEFAULT_EXCLUDE = ["**/node_modules/**", "**/*.d.ts", "**/*.test.*", "**/*.spec.*", "**/__tests__/**", ".specgap/**"];
const SOURCE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;

type FnNode = FunctionDeclaration | ArrowFunction | FunctionExpression | MethodDeclaration;

/** A function the splice engine can address by `${file}#${name}`. */
export interface Candidate {
  /** "f", or "owner.method" for a method of a top-level object literal or class. */
  name: string;
  kind: TargetKind;
  fn: FnNode;
  /** The node whose text is hashed: the function declaration, variable declaration, property or method. */
  decl: Node;
  /** The top-level statement that holds it. */
  top: Node;
  /** The top-level binding: the function, the variable, or the owner object or class. */
  topName: string;
  unsupported?: string;
}

const parser = new Project({
  useInMemoryFileSystem: true,
  skipLoadingLibFiles: true,
  compilerOptions: { allowJs: true, noLib: true, target: ts.ScriptTarget.Latest },
});

let parsed = 0;
export function parse(text: string, file: string): SourceFile {
  return parser.createSourceFile(`/p${parsed++}/${file.replace(/^\/+/, "")}`, text, { overwrite: true });
}
export const release = (sf: SourceFile) => parser.removeSourceFile(sf);

function unsupported(fn: FnNode): string | undefined {
  if (Node.isMethodDeclaration(fn) && fn.getDecorators().length) return "decorated method";
  for (const d of fn.getDescendants()) {
    if (d.getKind() === SyntaxKind.SuperKeyword) return "uses super";
    if (d.getKind() === SyntaxKind.PrivateIdentifier) return "touches a #private member";
  }
  return undefined;
}

const isFn = (n: Node | undefined): n is ArrowFunction | FunctionExpression => !!n && (Node.isArrowFunction(n) || Node.isFunctionExpression(n));

/** Every addressable function of a file, in source order. */
export function candidates(sf: SourceFile): Candidate[] {
  const out: Candidate[] = [];
  const add = (c: Omit<Candidate, "unsupported">) => {
    const why = unsupported(c.fn);
    out.push(why ? { ...c, unsupported: why } : c);
  };
  for (const st of sf.getStatements()) {
    if (Node.isFunctionDeclaration(st)) {
      const name = st.getName();
      if (name && st.hasBody()) add({ name, kind: "function", fn: st, decl: st, top: st, topName: name });
    } else if (Node.isVariableStatement(st)) {
      for (const d of st.getDeclarations()) {
        const nameNode = d.getNameNode();
        if (!Node.isIdentifier(nameNode)) continue;
        const name = nameNode.getText();
        const init = d.getInitializer();
        if (isFn(init)) add({ name, kind: Node.isArrowFunction(init) ? "arrow" : "fnexpr", fn: init, decl: d, top: st, topName: name });
        else if (init && Node.isObjectLiteralExpression(init)) {
          for (const p of init.getProperties()) {
            if (Node.isMethodDeclaration(p) && p.hasBody() && Node.isIdentifier(p.getNameNode())) {
              add({ name: `${name}.${p.getName()}`, kind: "method", fn: p, decl: p, top: st, topName: name });
            } else if (Node.isPropertyAssignment(p) && Node.isIdentifier(p.getNameNode())) {
              const v = p.getInitializer();
              if (isFn(v)) add({ name: `${name}.${p.getName()}`, kind: Node.isArrowFunction(v) ? "arrow" : "fnexpr", fn: v, decl: p, top: st, topName: name });
            }
          }
        }
      }
    } else if (Node.isClassDeclaration(st)) {
      const cls = st.getName();
      if (!cls) continue;
      for (const m of st.getMethods()) {
        if (m.hasBody() && Node.isIdentifier(m.getNameNode())) add({ name: `${cls}.${m.getName()}`, kind: "method", fn: m, decl: m, top: st, topName: cls });
      }
    }
  }
  return out;
}

const docsOf = (c: Candidate): string => {
  const holder = Node.isVariableDeclaration(c.decl) ? c.top : c.decl;
  return Node.isJSDocable(holder) ? holder.getJsDocs().map((d) => d.getText()).join("\n") : "";
};

export function hashOf(c: Candidate): string {
  return createHash("sha256").update(`specgap/target@1\n${c.kind}\n${c.name}\n${docsOf(c)}\n${c.decl.getText()}`).digest("hex");
}

/** The node's text with one inner range replaced. */
function replaceIn(node: Node, inner: Node, text: string): string {
  const s = node.getText();
  const base = node.getStart();
  return s.slice(0, inner.getStart() - base) + text + s.slice(inner.getEnd() - base);
}

const bodyOf = (fn: FnNode): Node => (Node.isArrowFunction(fn) || Node.isFunctionExpression(fn) ? fn.getBody() : fn.getBodyOrThrow());

function maskedDecl(c: Candidate): string {
  const masked = replaceIn(c.decl, bodyOf(c.fn), BODY_MARKER);
  if (Node.isVariableDeclaration(c.decl)) {
    const st = c.top.asKindOrThrow(SyntaxKind.VariableStatement);
    const mods = st.getModifiers().map((m) => m.getText() + " ").join("");
    return `${mods}${st.getDeclarationKind()} ${masked};`;
  }
  return masked;
}

const identifiers = (n: Node): Set<string> => new Set(n.getDescendantsOfKind(SyntaxKind.Identifier).map((i) => i.getText()));

type TypeDecl = Node & { getName(): string };
function topTypes(sf: SourceFile): Map<string, TypeDecl> {
  const m = new Map<string, TypeDecl>();
  for (const d of [...sf.getTypeAliases(), ...sf.getInterfaces(), ...sf.getEnums()]) m.set(d.getName(), d);
  return m;
}

const EXTS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx", "/index.ts", "/index.js"];
function resolveRelative(fromAbs: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(fromAbs), spec);
  const tries = [...EXTS.map((e) => base + e), base.replace(/\.(m|c)?js$/, ".$1ts")];
  return tries.find((p) => existsSync(p) && !p.endsWith("/")) ?? null;
}

/** Imports cut down to the names in `used`. */
function usedImports(sf: SourceFile, used: ReadonlySet<string>): { text: string; spec: string; names: string[] }[] {
  const out: { text: string; spec: string; names: string[] }[] = [];
  for (const imp of sf.getImportDeclarations()) {
    const spec = imp.getModuleSpecifierValue();
    const def = imp.getDefaultImport()?.getText();
    const ns = imp.getNamespaceImport()?.getText();
    const named = imp.getNamedImports().filter((n) => used.has((n.getAliasNode() ?? n.getNameNode()).getText()));
    const parts = [def && used.has(def) ? def : null, ns && used.has(ns) ? `* as ${ns}` : null, named.length ? `{ ${named.map((n) => n.getText()).join(", ")} }` : null].filter(Boolean);
    if (!parts.length) continue;
    out.push({
      text: `import ${imp.isTypeOnly() ? "type " : ""}${parts.join(", ")} from ${imp.getModuleSpecifier().getText()};`,
      spec,
      names: named.map((n) => n.getName()),
    });
  }
  return out;
}

const MAX_TYPES = 40;
const MAX_LOCAL = 600;

type Bodied = FunctionDeclaration | MethodDeclaration | ArrowFunction | FunctionExpression;
const hasBody = (n: Node): n is Bodied =>
  ((Node.isFunctionDeclaration(n) || Node.isMethodDeclaration(n)) && n.hasBody()) || Node.isArrowFunction(n) || Node.isFunctionExpression(n);
const bodyNode = (n: Bodied): Node => (Node.isFunctionDeclaration(n) || Node.isMethodDeclaration(n) ? n.getBodyOrThrow() : n.getBody());

/** A statement's text with the body of every function in it removed: an object of methods keeps only their signatures. */
function withoutBodies(st: Node): string {
  const fns = [st, ...st.getDescendants()].filter(hasBody);
  const outer = fns.filter((f) => !fns.some((o) => o !== f && f.getStart() >= bodyNode(o).getStart() && f.getEnd() <= bodyNode(o).getEnd()));
  let text = st.getText();
  const base = st.getStart();
  for (const f of outer.sort((a, b) => bodyNode(b).getStart() - bodyNode(a).getStart())) {
    const b = bodyNode(f);
    text = text.slice(0, b.getStart() - base) + BODY_MARKER + text.slice(b.getEnd() - base);
  }
  return text.length > MAX_LOCAL ? text.slice(0, MAX_LOCAL) + " …" : text;
}

/** The top-level statement of `sf` that declares the value `name`, if any. */
function valueStatement(sf: SourceFile, name: string): Node | undefined {
  return sf.getStatements().find((st) =>
    Node.isVariableStatement(st)
      ? st.getDeclarations().some((d) => d.getName() === name)
      : (Node.isFunctionDeclaration(st) || Node.isClassDeclaration(st)) && st.getName() === name,
  );
}

/** Identifiers of a statement outside its function bodies: what its signature and shape name. */
function shapeIdentifiers(st: Node): string[] {
  const bodies = [st, ...st.getDescendants()].filter(hasBody).map(bodyNode);
  return st
    .getDescendantsOfKind(SyntaxKind.Identifier)
    .filter((i) => !bodies.some((b) => i.getStart() >= b.getStart() && i.getEnd() <= b.getEnd()))
    .map((i) => i.getText());
}

function contextOf(c: Candidate, sf: SourceFile, absFile: string): PromptContext {
  const used = identifiers(c.decl);
  const imports = usedImports(sf, used);
  const opened = new Map<string, SourceFile>();
  const open = (abs: string) => {
    let other = opened.get(abs);
    if (!other) opened.set(abs, (other = parse(readFileSync(abs, "utf8"), abs)));
    return other;
  };

  // Imported values: without them a generator guesses the shape of a helper (an object of methods
  // called as a function, say), and every alternative fails the tests for that reason alone.
  const imported: string[] = [];
  const importedNames: { name: string; sf: SourceFile; abs: string }[] = [];
  for (const imp of sf.getImportDeclarations()) {
    if (imp.isTypeOnly()) continue;
    const names = imp.getNamedImports().filter((n) => !n.isTypeOnly() && used.has((n.getAliasNode() ?? n.getNameNode()).getText())).map((n) => n.getName());
    const file = names.length ? resolveRelative(absFile, imp.getModuleSpecifierValue()) : null;
    if (!file) continue;
    const other = open(file);
    for (const name of names) {
      const st = valueStatement(other, name);
      if (!st) continue;
      // Its JSDoc is part of the contract the target relies on (what it throws, what unit it returns).
      const docs = Node.isVariableStatement(st) || Node.isFunctionDeclaration(st) || Node.isClassDeclaration(st) ? st.getJsDocs().map((d) => d.getText()) : [];
      imported.push([...docs, Node.isClassDeclaration(st) ? `class ${name} { … }` : withoutBodies(st)].join("\n"));
      // The types its signatures name (an `Order` parameter, say) are part of that shape.
      if (!Node.isClassDeclaration(st)) for (const n of shapeIdentifiers(st)) importedNames.push({ name: n, sf: other, abs: file });
    }
  }

  // Types: same file first, then relative imports, then the types the imported values name, then
  // whatever those types mention, transitively.
  const types: string[] = [];
  const seen = new Set<string>();
  const included = new Set<string>();
  const pending: { name: string; sf: SourceFile; abs: string }[] = [...used].map((name) => ({ name, sf, abs: absFile }));
  for (const imp of imports) for (const name of imp.names) pending.push({ name, sf, abs: absFile });
  pending.push(...importedNames);
  while (pending.length && types.length < MAX_TYPES) {
    const { name, sf: from, abs } = pending.shift()!;
    const key = `${abs}#${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let decl: TypeDecl | undefined = topTypes(from).get(name);
    let where = { sf: from, abs };
    if (!decl) {
      const imp = from.getImportDeclarations().find((i) => i.getNamedImports().some((n) => (n.getAliasNode() ?? n.getNameNode()).getText() === name));
      const target = imp && resolveRelative(abs, imp.getModuleSpecifierValue());
      if (!target) continue;
      const original = imp.getNamedImports().find((n) => (n.getAliasNode() ?? n.getNameNode()).getText() === name)!.getName();
      const other = open(target);
      decl = topTypes(other).get(original);
      where = { sf: other, abs: target };
    }
    if (!decl) continue;
    const declKey = `${where.abs}#${decl.getName()}`;
    if (included.has(declKey)) continue;
    included.add(declKey);
    types.push(decl.getText());
    // A type made from a value, `(typeof KINDS)[number]` say, says nothing without the value.
    for (const q of decl.getDescendantsOfKind(SyntaxKind.TypeQuery)) {
      const name = q.getExprName().getText();
      const st = valueStatement(where.sf, name);
      if (!st || included.has(`${where.abs}#${name}`)) continue;
      included.add(`${where.abs}#${name}`);
      types.push(withoutBodies(st));
    }
    for (const n of identifiers(decl)) pending.push({ name: n, ...where });
  }
  for (const o of opened.values()) release(o);

  // Locals: other top-level declarations the function names.
  const mine = new Set(candidates(sf).filter((x) => x.topName === c.topName).map((x) => x.top));
  const locals: string[] = [];
  for (const st of sf.getStatements()) {
    if (mine.has(st) || Node.isImportDeclaration(st) || Node.isTypeAliasDeclaration(st) || Node.isInterfaceDeclaration(st) || Node.isEnumDeclaration(st)) continue;
    const names = Node.isVariableStatement(st)
      ? st.getDeclarations().map((d) => d.getName())
      : Node.isFunctionDeclaration(st) || Node.isClassDeclaration(st)
        ? [st.getName() ?? ""]
        : [];
    if (!names.some((n) => n && used.has(n))) continue;
    locals.push(Node.isClassDeclaration(st) ? `class ${st.getName()} { … }` : withoutBodies(st));
  }

  return { signature: [docsOf(c), maskedDecl(c)].filter(Boolean).join("\n"), types, imports: imports.map((i) => i.text), locals, imported };
}

function toTarget(c: Candidate, file: string, sf: SourceFile, absFile: string): ChangedTarget {
  return { id: `${file}#${c.name}` as TargetId, file, name: c.name, kind: c.kind, hash: hashOf(c), context: contextOf(c, sf, absFile) };
}

const posix = (p: string) => p.split("\\").join("/");

/** Locates `${file}#${name}` ids, with file relative to root. */
export function findTargets(root: string, ids: readonly string[]): Discovery {
  const targets: ChangedTarget[] = [];
  const skipped: Skipped[] = [];
  const byFile = new Map<string, string[]>();
  for (const id of ids) {
    const at = id.lastIndexOf("#");
    if (at <= 0) throw new Error(`target id ${id} is not \`file#name\``);
    const file = posix(id.slice(0, at));
    byFile.set(file, [...(byFile.get(file) ?? []), id.slice(at + 1)]);
  }
  for (const [file, names] of byFile) {
    const abs = join(root, file);
    // An id comes from a flag or a cache entry: one that leaves the root names no file of this project.
    if (isAbsolute(file) || relative(root, abs).split(/[\\/]/)[0] === "..") {
      for (const name of names) skipped.push({ file, name, reason: "outside the root" });
      continue;
    }
    if (!existsSync(abs)) {
      for (const name of names) skipped.push({ file, name, reason: "file not found" });
      continue;
    }
    const sf = parse(readFileSync(abs, "utf8"), file);
    const all = candidates(sf);
    for (const name of names) {
      const c = all.find((x) => x.name === name);
      if (!c) skipped.push({ file, name, reason: "no addressable function with this name" });
      else if (c.unsupported) skipped.push({ file, name, line: c.fn.getStartLineNumber(), reason: c.unsupported });
      else targets.push(toTarget(c, file, sf, abs));
    }
    release(sf);
  }
  return { targets, skipped };
}

/** A target's own declaration as it is in the file now, for the resolver: its code is what it does, not evidence of what it should do. */
export function functionText(root: string, target: { file: string; name: string }): string {
  const abs = join(root, target.file);
  if (!existsSync(abs)) return "";
  const sf = parse(readFileSync(abs, "utf8"), target.file);
  try {
    const c = candidates(sf).find((x) => x.name === target.name);
    return c ? c.decl.getText() : "";
  } finally {
    release(sf);
  }
}

/** Lines a diff touched in the new version of each file. `gaps` are pure deletions: between line g and g+1. */
export interface FileChange {
  lines: number[];
  gaps: number[];
}

/** Parses `git diff --unified=0` output. Deleted files are left out. */
const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** A path as git writes it: plain, or in double quotes with C escapes and octal bytes of UTF-8. */
export function unquotePath(p: string): string {
  if (!p.startsWith('"') || !p.endsWith('"')) return p;
  const bytes: number[] = [];
  const body = p.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf8"));
      continue;
    }
    const oct = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (oct) {
      bytes.push(parseInt(oct[0], 8));
      i += 3;
    } else {
      bytes.push(ESCAPES[body[i + 1]!] ?? body.charCodeAt(i + 1));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

export function parseDiff(text: string): Map<string, FileChange> {
  const out = new Map<string, FileChange>();
  let cur: FileChange | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("+++ ")) {
      // git ends the line with a tab when the name holds a space.
      const p = unquotePath(line.slice(4).replace(/\t$/, "").trim());
      cur = p === "/dev/null" ? null : { lines: [], gaps: [] };
      if (cur) out.set(p.replace(/^b\//, ""), cur);
      continue;
    }
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m || !cur) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count === 0) cur.gaps.push(start);
    else for (let i = 0; i < count; i++) cur.lines.push(start + i);
  }
  return out;
}

export interface DiffOptions {
  include?: readonly string[];
  exclude?: readonly string[];
}

/** The reason a file the config's `targets` leaves out is skipped. It is the owner's choice, not a gap. */
export const EXCLUDED = "excluded by specgap.config targets";

/** Functions whose text a change touched, for changes between `base` and HEAD, from a diff's text. */
export function targetsFromDiff(root: string, changes: ReadonlyMap<string, FileChange>, opts: DiffOptions = {}): Discovery {
  const include = opts.include ?? ["**"];
  const exclude = opts.exclude ?? [];
  const targets: ChangedTarget[] = [];
  const skipped: Skipped[] = [];
  for (const [file, ch] of [...changes].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (!SOURCE_EXT.test(file) || matchesAny(file, DEFAULT_EXCLUDE)) continue;
    if (!matchesAny(file, include) || matchesAny(file, exclude)) {
      skipped.push({ file, reason: EXCLUDED });
      continue;
    }
    const abs = join(root, file);
    if (!existsSync(abs)) continue;
    const sf = parse(readFileSync(abs, "utf8"), file);
    // A function's span starts at its JSDoc, or at its `const` statement for a function-valued variable.
    const all = candidates(sf).map((c) => ({ c, from: (Node.isVariableDeclaration(c.decl) ? c.top : c.decl).getStartLineNumber(true), to: c.fn.getEndLineNumber() }));
    // Candidates never nest (nested functions are not addressable), but take the shortest span to be safe.
    const pick = (inside: (span: { from: number; to: number }) => boolean) =>
      all.filter(inside).sort((a, b) => a.to - a.from - (b.to - b.from))[0];
    const hit = new Map<Candidate, number>();
    const outside: number[] = [];
    for (const line of ch.lines) {
      const p = pick((s) => s.from <= line && line <= s.to);
      if (p) hit.set(p.c, hit.get(p.c) ?? line);
      else outside.push(line);
    }
    for (const g of ch.gaps) {
      const p = pick((s) => s.from <= g && g + 1 <= s.to);
      if (p) hit.set(p.c, hit.get(p.c) ?? g);
    }
    for (const [c, line] of hit) {
      if (c.unsupported) skipped.push({ file, name: c.name, line, reason: c.unsupported });
      else targets.push(toTarget(c, file, sf, abs));
    }
    if (outside.length) skipped.push({ file, line: outside[0]!, reason: `${outside.length} changed line(s) outside any addressable function` });
    release(sf);
  }
  return { targets, skipped };
}

/** `git diff <base>...HEAD`, limited to `root` and with paths relative to it. */
export function gitChanges(root: string, base: string): Map<string, FileChange> {
  // quotePath=false keeps a non-ASCII name as it is; --end-of-options keeps a base that starts with "-" from reading as an option.
  const text = execFileSync("git", ["-c", "core.quotePath=false", "-C", root, "diff", "--unified=0", "--no-color", "--no-ext-diff", "--relative", "--end-of-options", `${base}...HEAD`], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  return parseDiff(text);
}

