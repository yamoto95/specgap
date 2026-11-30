# Design notes

This page explains the main design decisions in specgap and the reason for each one. [README.md](../README.md) says what the tool does and how to use it. The "Limits" section of the README lists what these choices cost.

## The model sees the contract, not the code

For each changed function, specgap makes one model call and asks for five alternatives in one answer. The prompt holds the function's signature and JSDoc with the body removed, the imports it uses, the types it names, the module-level declarations it uses, and the declarations it imports from the project. Every function body is removed from all of these. The prompt holds no test.

The alternatives must differ from the original wherever the contract leaves a case open. A model that saw the body would copy it. A model that saw the tests would copy what the tests pin, and the alternatives would differ only where nothing checks them.

Targets are found from the syntax alone, with ts-morph and no type checker. Discovery stays fast and does not need a valid `tsconfig.json`. The cost is that a type the checker would infer, such as the return type of a helper with no written annotation, does not reach the prompt.

## The working tree is never written

specgap does not edit your source files. For each source file with a target, it builds one switch module that holds the original and every alternative, and a Vite plugin serves that module in place of the file. Each function becomes a dispatcher that reads, at call time, which variant is selected. Each alternative is placed in the original's module scope, so it shares the module's state and helpers.

Because the variant is chosen per call, one vitest instance can run every alternative and record every input without loading the modules again. specgap writes only under `.specgap/`: wrapper test files, copies of the project for parallel test runs, pin checks and reports.

## The tests decide which alternatives count

An alternative counts only when it passes your tests. specgap first runs your test files on the original and records which test files call each target. Each alternative then runs against only those files. An alternative passes when its files load, no test fails, and at least one test passes. A test file that fails on the original is left out and listed in the report. A file whose tests all skip is listed apart. When no test file calls a target, nothing can judge its alternatives, so all of them are kept and the report marks them as kept untested.

Copies of one test file never share a working directory. When several alternatives run the same test file at once, each run gets a different copy of the project, with `node_modules` linked, and the first one runs in the project itself. A test that writes a fixed path inside the project then judges each alternative on its own.

## Recording runs the original twice

For each input source, specgap runs the original on every input, then each surviving alternative, then the original again. If the second original run gives a different output from the first, the report says the harness is unsound, and every difference on that input is suspect. The second run catches nondeterminism in the original and state that an alternative left behind.

Each recorded call saves and restores eight built-in prototypes (`Object`, `Array`, `String`, `Function`, `Map`, `Set`, `RegExp` and `Number`). A change to one of them is recorded, and the safety floor raises it. A call to `process.exit` or `process.abort` during a recorded call is recorded as a crash. A call that returns a promise times out after `timeoutMs`. A synchronous loop that never ends is not interrupted, because that would need a worker per call and would break the shared module state.

Values are stored in a tagged form that keeps what JSON loses: `Map`, `Set`, `undefined`, `NaN` and `-0`. A thrown error is stored as its class and message, and the comparison drops the message, so two wordings of the same failure are not a difference.

## Rules sort every difference

Each difference at one output path is one record. One entry shape covers the safety floor, the bundled presets and your own rules. Each entry has a scope, a matcher and an action: ignore, ask, escalate or pin.

Safety entries are evaluated first, then your rules, then the presets. Within each kind, the first match wins. No rule can lower a safety match. A record that no entry matches is asked.

Each input source declares who reads its output: `user` for a person, `machine` for another program, or `internal` for nobody directly. The same difference can matter on a page and not in a log, so the presets scope by audience. Differences in `internal` outputs are recorded and never asked.

Presets that are useful but not right for every project ship as opt-in files in `rules/presets/`. The defaults in `rules/default.yml` hold only active entries.

## An answer is a rule

Each question offers three options, and each option names the rule it adds and that rule's scope. `specgap rules answer` writes the rule into your rules file. The next run applies it to every difference in its scope, so one answer can close several questions.

A rule's id comes from a hash of its target, scope and matcher, so the same answer gets the same id in every run. Question numbers change between runs, so the id does not use them. Answering again replaces the entry instead of adding a second one.

When a question spans several output paths, the rule covers every output path of that function, and the option says so.

## The resolver must agree with itself and quote evidence

Before a group becomes a question, the resolver may decide it from the repository. It reads the target's file, the files that `resolve.docs` names, up to 12 call sites, and the output of a reference implementation when a source declares one. It answers keep, fix or ask, with quotes.

The model's quotes are claims, so code checks each one:

- The quote must be in the evidence it names, after whitespace is collapsed.
- A quote from a place that calls the decision open, such as a TODO, an "open decision" column or its heading, cannot support a decision.
- A quote of the function's own code, comments removed, cannot support a decision. The code shows what the function does, not what was intended.
- A quote of a real input or output value cannot support a decision, because an end user may have written it.
- A supporting quote must share a word, a number or a run of CJK characters with the function's name, its output paths or the example values.

A decision needs the same answer three times out of three. The first answer decides whether to ask twice more, so an ask costs one call. A keep may come with a pin test, which is offered only after it passed on the original and failed on at least one diverging alternative.

Inputs, outputs, model-written code and repository files go into the prompt inside data blocks whose closing tag a value cannot forge. The prompt tells the model to treat them as data, and asks for the reasoning and the rule in the language of the run's locale.

## The cache follows the function and its prompt

Alternatives are cached per function. An entry records the function's content hash, the model and a hash of the prompt. The content hash covers the function's kind, name, JSDoc and declaration text, so an edit to another function in the same file keeps the entry. When generating, a different content hash, model or prompt makes the entry stale, and specgap asks the model again. `run --cached` uses an entry as it is.

Observations are never cached. An alternative's behavior also depends on code outside the function, which the content hash does not cover. The resolver's raw answers are cached per hash of the model and the prompt, so a repeated run costs no resolver call either.

## Code runs without credentials

Everything that runs your code or model-written code runs in a child process: the config, your tests, the alternatives, the inputs, reference implementations and pin tests. `run` and `replay` both use it. The child's environment is an allowlist: what tools need to start, `CI`, and the variables that `env` in `specgap.config.ts` names. Model credentials, GitHub and Actions tokens and npm tokens are never passed, even when `env` names them. The parent process keeps the credentials and makes the model calls that the child asks for.

The parent reads `targets`, `rules` and `env` from the config file's text before anything runs. It must know which functions to generate for and which variables to pass before the config itself runs in the child.

The child is not a sandbox. It runs as your user, with your files and your network. The split keeps credentials out of reach of code that reads its own environment, and nothing more.

## In CI, each secret has one step

The GitHub Action splits the work so that no step holds a secret while code it does not trust runs. The `generate` step is the only one with the API key, and it reads source text and runs no code. The `replay` and `run --cached` steps run code with no key and no token. The `comment` step is the only one with the GitHub token, and it runs no project code. The resolver does not run in CI, because it shows the model real inputs while code runs.

The job starts when a pull request opens ready for review, turns ready for review, or gets the `specgap` label. It does not start on each push, and it skips pull requests from forks.

## Real values stay private by default

On a public repository, the pull request comment, the job log and the artifact are public. specgap reads the repository's visibility from the event payload that GitHub Actions writes, with no API call. When the event says the repository is public, or does not say, the comment and the log hide real values. A check that cannot tell fails closed.

The comment step checks again before it posts, whatever wrote `comment.json`. The artifact is an allowlist of files, so a report that holds values leaves the runner only where the repository is private or the workflow asks for it.

Every string that specgap did not write reaches the comment through one function that renders it as inline code or a fenced block. GitHub renders no mention, link, image or HTML inside code, so a value cannot ping anyone or fake specgap's marker. Escaping at that one place means a new template cannot forget it. The comment stays under GitHub's size limit by dropping detail first and counting what it left out.

## One message table per language

The questions, `QUESTIONS.md`, `REPLAY.md` and the comment render from one message table per locale, English by default or Japanese. A missing string is a type error, not a fallback, so one document cannot mix languages. The terminal output, the safety messages and the bundled rules stay in English, because CI logs and other tools read them.

The visible part of a question has a budget per language: 900 characters in English and 600 in Japanese. The same questions run longer in English. The two budgets were set from a measurement on test fixtures, some of which are not public.

## A run that compared nothing says so

A comment that says "no questions" must mean that specgap compared something and found nothing to ask. Every changed function that was not compared is listed with the reason: a generation error, a stale or missing cache entry, no alternative that passed the tests, no input that reached it, or a change specgap cannot splice. A run that compared nothing exits 3.
