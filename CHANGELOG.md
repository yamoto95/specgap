# Changelog

## Unreleased

- Fixed: an alternative whose code holds three backticks in a line, as a function that writes Markdown does, was cut at them, failed to compile and was dropped without a word. Answers are now read as CommonMark reads fences: a block closes only on a line of backticks alone, at least as many as opened it.
- Fixed: the resolver cut a pin test at the first three backticks inside it, and removed every three backticks from the JSON before it, so a quote that held them was never found in its file.
- Fixed: code shown to the model is fenced with one backtick more than its longest run, so a comment's example cannot end the fence. Prompts for code without three backticks in a row are unchanged, so cached alternatives stay valid.

## 0.1.1 (2026-12-02)

The same code as 0.1.0, published again. 0.1.0 was published on 2026-11-30 and withdrawn the same day.

## 0.1.0 (2026-11-30)

The first version.

- `specgap run`: finds the functions a diff changed, generates 5 alternatives per function with one model call, keeps the ones that pass the project's vitest tests, compares them with the original on the configured real inputs, applies the rules, lets the resolver decide what the repository answers, and writes `QUESTIONS.md`, `report.json` and `comment.json`.
- `specgap replay`: runs only the original on the real inputs and reports crashes and safety-floor hits, with no model.
- `specgap rules answer`: writes the rule of an answered question into the owner's rules file, with its origin and date. The next run applies it.
- `specgap comment`: posts the pull request comment, or edits the one it posted before. A comment that shows real values goes only to a pull request whose event says the repository is private or internal, unless `redactComment: false` asked for it. Elsewhere a note that the report was withheld takes its place.
- `specgap artifact`: copies the files that may be uploaded as the job's artifact. The reports with real values go only where the event says the repository is private or internal, or with `--upload-values true`. Without them, a `report.json` with only what `rules answer` reads goes in their place.
- `specgap targets`: prints the changed functions, the masked context the model sees, and with `--cache-key` a key for `actions/cache`.
- `specgap generate`: writes the alternatives the cache lacks and runs none of the project's code, so the step that holds the API key runs no untrusted code.
- A composite GitHub Action in `action/`. Only its generate step gets the API key, only its comment step gets the GitHub token, and the steps that run code get neither. It stops when `actions/checkout` left a token in `.git/config`, edits only a comment its own login posted, uploads `bundle.json.gz` only when asked, and uploads the files with real values only on a private or internal repository unless `upload-values: true` asks for them.
- Under `run` and `replay`, the project's code, its tests and model-written code run in a child process whose environment is an allowlist: no Anthropic, GitHub, Actions or npm credential, and only the variables `env` in `specgap.config.ts` names.
- Backends: the Anthropic API with your own key, and the local `claude` CLI for local runs.
- Alternatives are cached per function under its content hash and the hash of its prompt. A function whose prompt did not change costs no call.
- The resolver needs the same answer three times out of three. It checks that every quote is in the file it names, that a quote does not come from a place that calls the decision open, that it is not the function's own code or a real value, and that a supporting quote shares a word with the difference. Its prompt marks inputs, outputs, code and files as data.
- Questions, `QUESTIONS.md`, `REPLAY.md` and the comment are in English by default. `locale: "ja"` in `specgap.config.ts`, or `--locale ja`, writes them in Japanese. Both follow the same short format, with a visible budget measured per language (900 characters in English, 600 in Japanese).
- `QUESTIONS.md` and the comment name every changed function that was not compared, and why: a missing key, an error, no alternative that passed the tests, or no input that reached it. A run that compared nothing exits 3 and never says "no questions". Test files whose tests all skip are listed apart from the ones that fail.
- Copies of one test file run at once only in separate copies of the project, so a test that holds a fixed path in the project judges every alternative.
- An alternative that calls `process.exit` or `process.abort` while it is recorded is a crash on the safety floor.
- In a GitHub Actions job, the comment and the job log hide real values unless the event (`GITHUB_EVENT_PATH`) says the repository is private or internal. A public repository, an event that does not say, and a missing event file all count as public. `redactComment: true` always hides them, and `false` always shows them. A run outside GitHub Actions, another CI service included, counts as local: it shows the values and writes every value to its local files. Reports do not record the absolute root.
- Everything in `QUESTIONS.md`, `REPLAY.md` and the comment that specgap did not write itself is shown as inline code or a fenced block, with line breaks as `\n`: real values, error messages, what the model and the resolver wrote, and names from the repository and the config. No such text can mention anyone, reference an issue, link, embed an image or HTML, start a heading, a list or a table, or fake the comment's marker.
- The comment stays under GitHub's limit of 65,536 characters however much a run found, and says how much it left to `QUESTIONS.md` or `REPLAY.md`.
- Opt-in presets in `rules/presets/`: `merge-across-sources` and `order-capped-exception`. Every rule in `rules/default.yml` is active.
- Files whose names are not ASCII are read from `git diff`.
- Runs on the Node versions vitest 5.1 accepts: 22.12+, 24 and 26+.
