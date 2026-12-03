// Markdown for text specgap did not write: real input and output values, error messages, what the
// model and the resolver wrote, and names from the repository (functions, files, input sources, rules).
// Every such string reaches QUESTIONS.md, REPLAY.md and the pull request comment through `code` or
// `fence`. Inside code, GitHub renders no mention, reference, link, image, HTML or emphasis, so none of
// it can ping anyone, look like a link the bot posted, hide text, or fake the comment's marker. Line
// breaks become `\n`, so a value cannot end the line it sits on and start a heading, a list or a table.

/** Line breaks, other control characters but the tab, and the characters that reorder text on screen. */
const UNSAFE = /[\u0000-\u0008\u000a-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

const escaped = (c: string) => (c === "\n" ? "\\n" : c === "\r" ? "\\r" : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

const longestRun = (s: string) => Math.max(0, ...Array.from(s.matchAll(/`+/g), (r) => r[0].length));

/**
 * `s` as inline code on one line, shown as it is. The delimiter is one backtick longer than any run in
 * `s`, and a space pads `s` when it starts or ends with a backtick or a space, which CommonMark strips.
 */
export function code(s: string): string {
  const flat = s.replace(UNSAFE, escaped);
  if (!flat) return "` `";
  const tick = "`".repeat(longestRun(flat) + 1);
  const pad = /^[ `]|[ `]$/.test(flat) && /[^ ]/.test(flat) ? " " : "";
  return `${tick}${pad}${flat}${pad}${tick}`;
}

/** `s` as a fenced code block: the fence is longer than any run of backticks in `s`, so no line of it can close the block. */
export function fence(s: string, lang = ""): string {
  const body = s.replace(/\r\n?/g, "\n").replace(UNSAFE, (c) => (c === "\n" ? c : escaped(c)));
  const tick = "`".repeat(Math.max(3, longestRun(body) + 1));
  return `${tick}${lang}\n${body.endsWith("\n") ? body : body + "\n"}${tick}`;
}

// ---- code in a prompt, and what a model wrote ----

/** `body` fenced for a prompt, as it is: three backticks, or one more than its longest run, so no line of it can end the fence. */
export function promptFence(body: string, lang = ""): string {
  const tick = "`".repeat(Math.max(3, longestRun(body) + 1));
  return `${tick}${lang}\n${body}\n${tick}`;
}

export interface FencedBlock {
  /** The info string after the opening fence, trimmed: `ts`, `json` or "". */
  info: string;
  body: string;
  /** Where the opening fence line starts, in the text with its line breaks made `\n`. */
  at: number;
}

/**
 * The fenced blocks of `text`, read as CommonMark reads them. A block opens on a line of three or more
 * backticks and an info string, and closes only on a line of backticks alone, at least as many. Backticks
 * inside a line, as in a string literal, close nothing. A block the text leaves open is dropped.
 */
export function fencedBlocks(text: string): FencedBlock[] {
  const blocks: FencedBlock[] = [];
  let open: { ticks: number; info: string; at: number; lines: string[] } | undefined;
  let at = 0;
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (!open) {
      const opening = /^ {0,3}(`{3,})([^`]*)$/.exec(line);
      if (opening) open = { ticks: opening[1]!.length, info: opening[2]!.trim(), at, lines: [] };
    } else {
      const closing = /^ {0,3}(`{3,})[ \t]*$/.exec(line);
      if (closing && closing[1]!.length >= open.ticks) {
        blocks.push({ info: open.info, body: open.lines.join("\n"), at: open.at });
        open = undefined;
      } else open.lines.push(line);
    }
    at += line.length + 1;
  }
  return blocks;
}
