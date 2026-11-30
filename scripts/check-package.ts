// Checks what `npm publish` would ship, without publishing: run after `npm run build`.
//
//   node scripts/check-package.ts            the tarball
//   node scripts/check-package.ts --repo     every file git would commit, for the leaks below only
//   add --require-private to fail when the private lists are absent (prepublishOnly does)
//
// - every file in the tarball is under an allowed path (dist, action, the rules and presets, the docs);
// - no published declaration file names the optional @anthropic-ai/sdk, so a project without it
//   type-checks with skipLibCheck off;
// - the bin and the default rules the CLI reads at run time are in it;
// - no file, by its path or its text, names the private projects specgap was dogfooded on: the names
//   in scripts/private/denylist.txt and the post titles in the input labels of the bundles under
//   test/fixtures-private, both gitignored and read when present;
// - no file holds a home directory path (checked everywhere) or text that a development session
//   leaves behind (the patterns in the gitignored scripts/private/leftovers.txt, read when present).

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const ALLOWED = [/^dist\/[\w.-]+\.(?:js|d\.ts)$/, /^action\/[\w.-]+$/, /^rules\/default\.yml$/, /^rules\/presets\/[\w-]+\.yml$/, /^(?:README\.md|README\.ja\.md|CHANGELOG\.md|LICENSE|package\.json)$/];
const REQUIRED = ["dist/cli.js", "dist/index.js", "dist/index.d.ts", "rules/default.yml", "action/action.yml", "README.md", "LICENSE"];

const args = process.argv.slice(2);
const REPO = args.includes("--repo");
const DENYLIST = join(ROOT, "scripts/private/denylist.txt");
const PRIVATE_FIXTURES = join(ROOT, "test/fixtures-private");
const words = existsSync(DENYLIST) ? readFileSync(DENYLIST, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")) : [];
/** The input labels of every private bundle. A label `post:<slug> <title>` holds a post title. */
const bundles = existsSync(PRIVATE_FIXTURES) ? readdirSync(PRIVATE_FIXTURES).map((d) => join(PRIVATE_FIXTURES, d, "bundle.json.gz")).filter(existsSync) : [];
const labels = bundles.flatMap((b) => (JSON.parse(gunzipSync(readFileSync(b)).toString("utf8")) as { inputs: { labels: string[] }[] }).inputs.flatMap((i) => i.labels));
const titles = [...new Set(labels.flatMap((l) => /^post:\S+ (.+)$/.exec(l)?.[1] ?? []))];
const escape = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const DENY: [string, RegExp][] = [...words, ...titles].map((w): [string, RegExp] =>
  // An ASCII name counts as a whole word, so "Foo" does not match "foobar"; any other name anywhere.
  [w, /^[\x20-\x7e]+$/.test(w) ? new RegExp(`(?<![A-Za-z0-9])${escape(w)}(?![A-Za-z0-9])`, "i") : new RegExp(escape(w), "u")],
);
/** An absolute path into someone's home directory: a test report or a log that leaked the machine. */
const HOME_PATH = /(?:\/Users|\/home)\/[A-Za-z0-9._-]+\//;
/**
 * Patterns for text a development session leaves behind that is not private itself, one per line of
 * the gitignored scripts/private/leftovers.txt: a description, a tab, a regular expression, and
 * optionally a tab and its flags.
 */
const LEFTOVER_LIST = join(ROOT, "scripts/private/leftovers.txt");
const LEFTOVERS: [string, RegExp][] = existsSync(LEFTOVER_LIST)
  ? readFileSync(LEFTOVER_LIST, "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("#")).map((l): [string, RegExp] => {
      const [what, re, flags] = l.split("\t");
      return [what!, new RegExp(re!, flags ?? "")];
    })
  : [];
/** Every leak in one file, found in its path or its text. */
function leaksOf(f: string, text: string): string[] {
  const all = `${f}\n${text}`;
  return [
    ...DENY.filter(([, re]) => re.test(all)).map(([w]) => `${f} names a private project: ${w}`),
    ...(HOME_PATH.test(all) ? [`${f} holds a home directory path: ${HOME_PATH.exec(all)![0]}`] : []),
    ...LEFTOVERS.flatMap(([what, re]) => {
      const m = re.exec(all);
      return m ? [`${f} holds ${what}: ${JSON.stringify(m[0])}`] : [];
    }),
  ];
}
if ((!words.length || !LEFTOVERS.length) && args.includes("--require-private")) {
  console.error(`missing ${words.length ? LEFTOVER_LIST : DENYLIST}: the private lists are needed before a publish`);
  process.exit(1);
}

if (REPO) {
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  const found = listed.flatMap((f) => {
    const buf = readFileSync(join(ROOT, f));
    return leaksOf(f, f.endsWith(".gz") ? gunzipSync(buf).toString("utf8") : buf.toString("utf8"));
  });
  if (found.length) {
    console.error(found.join("\n"));
    process.exit(1);
  }
  console.log(`ok: ${listed.length} files git would commit, none names a private project, holds a home directory or a development leftover (${DENY.length} names and ${LEFTOVERS.length} leftover patterns checked${words.length ? "" : "; scripts/private/denylist.txt is absent"})`);
  process.exit(0);
}

const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: ROOT, encoding: "utf8" })) as { files: { path: string; size: number }[]; size: number; unpackedSize: number; entryCount: number }[];
const files = pack!.files.map((f) => f.path).sort();
const named = files.flatMap((f) => leaksOf(f, readFileSync(join(ROOT, f), "utf8")));

const problems = [
  ...named,
  ...files.filter((f) => !ALLOWED.some((re) => re.test(f))).map((f) => `not an allowed path: ${f}`),
  ...REQUIRED.filter((f) => !files.includes(f)).map((f) => `missing: ${f}`),
  ...files.filter((f) => f.endsWith(".d.ts") && readFileSync(join(ROOT, f), "utf8").includes("@anthropic-ai/sdk")).map((f) => `${f} names @anthropic-ai/sdk`),
];
console.log(`${pack!.entryCount} files, ${(pack!.size / 1000).toFixed(1)} kB packed, ${(pack!.unpackedSize / 1000).toFixed(1)} kB unpacked`); // kB as npm prints them
for (const f of pack!.files.sort((a, b) => (a.path < b.path ? -1 : 1))) console.log(`  ${String(f.size).padStart(7)}  ${f.path}`);
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`ok: only allowed paths, the bin and the default rules are in, no declaration names the optional SDK, no file names a private project or holds a development leftover (${DENY.length} names checked${titles.length ? `, ${titles.length} of them post titles` : "; test/fixtures-private is absent, so no post title"}${words.length ? "" : "; scripts/private/denylist.txt is absent, so no project name"}; ${LEFTOVERS.length} leftover patterns)`);
