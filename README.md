# specgap

specgap finds behavior that your code decided without anyone deciding it, and that your tests do not pin down.

The name is short for spec gap. A spec gap is a case that neither your spec nor your tests settle, so the code fills in an answer that nobody chose. specgap can show a gap only where an alternative that passes your tests gives a different output from the original on a real input.

For each function a pull request changes, it hides the body and asks an LLM for five other implementations. It keeps the ones that pass your tests (when no test calls the function, it keeps all five and says so), runs them next to the original on real inputs, and records every output that differs. A rules file sorts each difference: ignore it, ask about it, escalate it or pin it. What is left becomes a few questions for the owner, posted as one pull request comment that never blocks the merge. The owner answers with a rule, not a single case, and the rule stops the same kind of question from coming back.

Status: version 0.1.0, the first release. The config, the rules file and the report formats may still change before 1.0. [日本語の説明](README.ja.md).

## When it fits

specgap fits application code that has real inputs to replay: an HTTP handler with recorded requests, a function with arguments logged from production, a generator that walks your catalog. A difference only shows up on an input that reaches it, so the inputs decide what it can find.

It does not fit a library whose only inputs are its own tests. With a prototype of specgap, we replayed 8 past bug fixes of markdown-it, using the inputs the repository had before each fix: its test fixtures, the CommonMark spec examples and the benchmark samples. specgap flagged 0 of the 8. On those roughly 21,000 input and preset pairs, even the fixed code gave the same output as the code before the fix, so no alternative could have shown the difference. The alternatives did carry the fix: for 4 of the 8, one alternative matched the fixed code on the fix's own test inputs. With an extra layer of boundary inputs that an LLM wrote, 1 of the 8 was flagged. That run's results are not public, so these numbers cannot be checked from this repository.

## Demo

[`examples/shop`](examples/shop) is a small invented storefront. Four functions each hide one decision that their tests leave open, and [`specgap-alternatives/`](examples/shop/specgap-alternatives) holds five hand-written alternatives for each. The demo calls no model and gives the same result every time. It runs the TypeScript sources directly, so it needs a Node version that does that without a flag (see [CONTRIBUTING.md](CONTRIBUTING.md)).

```sh
npm install
node src/cli.ts run --cached examples/shop/specgap-alternatives --root examples/shop
```

```text
specgap: 4 targets, 20 alternatives, 16 passed the tests
alternatives: cached alternatives (specgap-alternatives/); cache 4 hit, 0 miss, 0 stale
inputs: storefront 19, cart-summary 16, discount-grid 24
rules: preset merge-across-sources + the defaults
harness: sound (the original repeats itself on every input)
found: 8 questions, 4 escalated records, 1 replay findings, 203 divergence records
time: 1127 ms (discover 26, generate 0, splice 25, vitestStart 90, baseline 107, alternatives 611, loadInputs 12, record 27, analyze 17)
wrote examples/shop/.specgap/report/QUESTIONS.md, report.json, comment.json, bundle.json.gz
```

What it found, in the order `QUESTIONS.md` lists it:

- Must fix: `GET /orders/1047/label` answers 500 with `Cannot read properties of undefined (reading 'line1')`. Order 1047 is a store pickup with no address. Replaying the original alone finds it.
- `discountedCents`: a price that lands on half a cent. The original gives 217 cents, and four alternatives give 218.
- `summarizeCart`: what an empty cart shows (`0 items · $0.00`, `Your cart is empty`, `No items`, or an error), and whether a promo code sticks to it.
- `topSellers`: the order of products that sold the same number of units, and whether a tie at the cutoff makes the list longer.
- Nothing about the 24 synthetic price-grid rows. That input source is declared `internal`, so its differences are recorded but not asked.

The shop's config turns on one opt-in preset, `merge-across-sources`, so a decision that shows up through two input sources is one question. Without it, the shop asks 11 questions.

The first question reads:

```text
## Q1. `discountedCents`: which value is right for [`cart-summary`] return value and 1 more place?

- Changes: [`cart-summary`] return value; [`storefront`] response (`body`)
- Unchanged: [`storefront`] response `body` (`itemCount`, `lines`, `promo`, `subtotalCents`); [`cart-summary`] return value (`itemCount`, `lines`, `promo`, `subtotalCents`); [`storefront`] HTTP status; [`cart-summary`] argument mutation
- Happens on: 5 real inputs (4 alternatives: alt1, alt2, alt3, alt5)
- Example: `discountCents` on `cart-page`
  - current (original) = `217`
  - alt1, alt2, alt3, alt5 = `218`
- Options:
  - (a) Pin the current behavior (scope: `discountedCents` at `*`)
  - (b) The current behavior is wrong: change it to one of the alternatives (same scope)
  - (c) Either is fine (same scope; differences there are not asked again)
```

A question names the outputs that change, the outputs that stay the same, the number of real inputs that hit the difference, and one example. Names and values from your code and your inputs are shown as code, so the comment renders them as they are (see [Security](#security)). Each option adds one rule, and the option shows the rule's scope. Here (a) pins today's behavior, (b) moves the difference to the must-fix list, and (c) stops asking about differences in that scope.

## Answers shrink the next run's questions

`specgap rules answer` writes the rule of the option you chose into your rules file, with the question it came from and the date. The next run applies the rule to every difference in its scope, so one answer can close several questions.

```sh
specgap rules answer Q1 c --text "Rounding a half cent either way is fine"
```

On `examples/shop` with the cached alternatives, answering (c) to the first question left, then running again:

| Answers given | Questions asked | Must-fix records | Run time |
| --- | --- | --- | --- |
| 0 | 8 | 4 | 1.1 s |
| 1 | 6 | 4 | 1.1 s |
| 2 | 3 | 4 | 1.1 s |
| 3 | 2 | 4 | 1.1 s |
| 4 | 0 | 4 | 1.1 s |

The first answer closes both `discountedCents` questions, and the second closes the three `summarizeCart` questions. The must-fix records are the order 1047 crash, which no answer can lower. `npm run answer-curve` repeats this measurement in a temporary directory and prints the rules file it wrote. Answering the same question again replaces its entry instead of adding one.

## Install

specgap runs your tests with your own vitest, so it is a dev dependency of the project it checks. It accepts the Node versions vitest 5.1 accepts: 22.12 or later on the 22 line, 24, and 26 or later. The test suite and the example ran on 22.21, 22.23 and 24.13.

```sh
npm install --save-dev specgap
npm install --save-dev @anthropic-ai/sdk   # for the Anthropic API backend, which the GitHub Action uses
```

Add `.specgap/` to your `.gitignore`. specgap writes its cache and its reports there, and the reports hold real input and output values.

## Configure

Put `specgap.config.ts` at the project root. It names the real inputs and who reads each output. This is the shop example's config:

```ts
import type { SpecgapConfig } from "specgap";
import { discountGrid } from "./inputs/discount-grid.ts";

export default {
  targets: { include: ["src/**/*.ts"], exclude: ["src/**/*.test.ts"] },
  tests: { include: ["src/**/*.test.ts"] },
  resolve: { docs: ["README.md"] },
  presets: ["merge-across-sources"],
  inputs: [
    {
      id: "storefront",
      entry: { kind: "http", route: "GET /orders/1042/label", handler: () => import("./src/server.ts").then((m) => m.handler) },
      audience: "user",
      load: { jsonl: "inputs/storefront-requests.jsonl" },
    },
    {
      id: "cart-summary",
      entry: { kind: "function", file: "src/cart.ts", export: "summarizeCart" },
      audience: "user",
      load: { jsonl: "inputs/cart-summary.jsonl" },
    },
    {
      id: "discount-grid",
      entry: { kind: "function", file: "src/pricing.ts", export: "discountedCents" },
      audience: "internal",
      load: discountGrid,
    },
  ],
} satisfies SpecgapConfig;
```

- `entry` is a function export, or an in-process HTTP handler that takes a `Request` and returns a `Response`.
- `load` is a JSONL file or a generator function.
- `audience` says who reads the output. `user` is a person, `machine` is another program, and `internal` is nobody directly. Differences in `internal` outputs are recorded but not asked.
- `resolve.docs` lists the files the resolver may quote, besides the target's own file and its call sites.
- `locale` is the language of `QUESTIONS.md`, `REPLAY.md` and the comment: `"en"` (the default) or `"ja"`. `--locale` on `run`, `replay` and `comment` overrides it. The terminal output is always English.
- `presets` turns on bundled presets that are off by default. `merge-across-sources` asks one question where two input sources show the same decision. `order-capped-exception` also asks about an order difference in a short list when the same alternative changed which items a capped list kept. They are in [`rules/presets/`](rules/presets).
- `env` names the environment variables your tests need, such as `DATABASE_URL`. The code specgap runs gets only these, plus what tools need to start (see [Security](#security)).
- `redactComment` decides whether the pull request comment shows real input and output values. Unset, it shows them in a GitHub Actions job whose event says the repository is private or internal, and hides them in every other GitHub Actions job, a public repository included. specgap recognizes only GitHub Actions. Any other run, on your machine or on another CI service, counts as local and shows the values, so set `redactComment: true` on a CI service whose logs others can read. `true` always hides them. `false` always shows them, on a public repository too. `QUESTIONS.md`, `REPLAY.md` and the JSON reports always hold them.
- specgap reads `targets`, `rules` and `env` from the file's text before anything runs, so they must be lists of string literals. A `--base` run drops excluded files before any model call.
- Your rules go in `RULES.yml` at the root, or in the files that `rules` lists. `specgap rules answer` writes there. The bundled defaults are in [`rules/default.yml`](rules/default.yml), and your entries have the same shape.

## Commands

| Command | What it does | Calls a model |
| --- | --- | --- |
| `specgap run --base <ref>` | Generates alternatives for the functions that `git diff <ref>...HEAD` changed, compares them on the real inputs, resolves what the repository answers, and writes `QUESTIONS.md`, `report.json` and `comment.json` | yes |
| `specgap generate --base <ref>` | Writes alternatives for the changed functions into the cache and runs none of your code | yes |
| `specgap replay` | Runs only the original on the real inputs and reports crashes and safety-floor hits | no |
| `specgap rules answer <Q> <a\|b\|c>` | Adds the chosen option's rule to your rules file | no |
| `specgap comment --from <dir>` | Posts the pull request comment, or edits the one it posted before | no |
| `specgap artifact --from <dir> --to <dir>` | Copies the files that may be uploaded as the job's artifact: the reports with real values only on a private repository or with `--upload-values true` | no |
| `specgap targets --base <ref>` | Prints the changed functions and the masked context the model sees | no |

- `run --diff <file>` reads a saved `git diff --unified=0` in place of `--base`.
- `run --cached <dir>` uses alternatives written in advance and calls no model to generate.
- Exit code 0 means the run finished, whatever it found. Exit code 1 means specgap itself failed, a missing API key included. With `--fail-on safety`, a crash, a runtime error, prototype pollution or a timeout on a real input exits 2. Exit code 3 means the run compared nothing: no changed function had an alternative that passed the tests and met a real input. The report and the comment then say what was not compared, never "no questions".
- `specgap help` lists every flag.

`replay` needs no model and no key, so it fits as a fast CI step of its own. On `examples/shop` it reports 0.33 s, most of it spent starting the child process that runs your code. On a private project that specgap was tried on, replaying the original alone found a 502 on a recorded request. That project's data is not public.

## Set up CI

[`action/`](action) is a composite GitHub Action. [`action/README.md`](action/README.md) lists its inputs, and [`action/example-workflow.yml`](action/example-workflow.yml) is a workflow to copy. The action runs the `specgap` that your project installs, so add it to your dev dependencies first.

```yaml
on:
  pull_request:
    types: [opened, ready_for_review, labeled]
permissions:
  contents: read
  pull-requests: write
jobs:
  specgap:
    if: >-
      github.event.pull_request.head.repo.full_name == github.repository && (
        (github.event.action == 'opened' && !github.event.pull_request.draft) ||
        github.event.action == 'ready_for_review' ||
        (github.event.action == 'labeled' && github.event.label.name == 'specgap'))
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - uses: yamoto95/specgap/action@v0
        with:
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
```

- The job runs when a pull request opens ready for review, turns ready for review, or gets the `specgap` label. It does not run on each push. To run it again after more pushes, remove the label and add it again.
- The steps are: a check that the checkout left no token in `.git/config`, a cache key from the changed functions and their prompts, `actions/cache/restore`, `generate`, `replay`, `run --cached`, `actions/cache/save`, the reports as an artifact, and `comment`. Only `generate` gets the API key, and it runs none of your code. Only `comment` gets the GitHub token. [`action/README.md`](action/README.md#security) says what this split protects and what it does not.
- The resolver does not run in CI, because it shows the model real inputs while code runs. Run `specgap run` on your machine for it.
- The job posts one comment and edits that comment on every later run. It edits only a comment that its own login posted.
- The job reads the repository's visibility from the event GitHub writes for it, not from the API. On a public repository, or when the event does not say, the comment and the job log hide real values, and the artifact holds no file with them, only the comment and what `rules answer` needs. `redactComment: false` in `specgap.config.ts` shows them in the comment anyway, and `upload-values: true` uploads `QUESTIONS.md`, `REPLAY.md` and the JSON reports anyway. `bundle.json.gz`, every input and output, is uploaded only with `upload-bundle: true`.
- The job does not fail on findings unless you set `fail-on: safety`. Then a safety-floor hit fails it. Questions never fail it.
- In CI the model is the Anthropic API with your own key from a repository secret. The `claude` CLI backend (`--backend claude-cli`) uses your own login, so it is for local runs only.
- Pull requests from forks are skipped by the `if:`. Never trigger on `pull_request_target`: it would run a pull request's code with your secrets.

## Cost and time

These numbers come from `examples/shop`. Tokens and money were not measured.

- Generation makes 1 call per changed function whose alternatives are not cached. That call asks for all five alternatives.
- The resolver makes 1 call per question it looks at, and 2 more when the first answer is keep or fix, because a decision needs the same answer three times.
- `--max-calls` caps the calls of one run.
- A function costs no call on the next push when the prompt it would get did not change: its text, the types and helpers it uses, and the number of alternatives. The cache keeps each entry with a hash of its prompt.
- In a live run with `claude-fable-5-2` through the `claude` CLI backend, generating 4 functions in parallel took 32.7 s, and one call took between 4.8 s and 32.7 s. The resolver took 5.6 s for 2 calls. Running the same commit again made 0 calls. That run's logs and alternatives are not in this repository.
- Everything except the model, with cached alternatives, took 1.1 s for 4 functions and 59 inputs, on a 10-core machine. The test phase took 0.6 s. A test file that calls all 4 functions has 20 copies, and copies run up to 10 at a time, each in its own copy of the project. With one copy at a time it took 1.5 s. `replay` alone took 0.33 s.
- The generation prompt for one shop function is 1,400 to 3,000 characters. The resolver's prompt holds the function's file, the `resolve.docs` files and up to 12 call sites, at most 400,000 characters.
- The generator sees the function's signature and JSDoc, the types it names and the declarations it imports, with every function body removed. The resolver also sees real inputs and outputs, so keep secrets out of the inputs you configure.

## How it works

1. **Find targets.** Each changed line of the diff maps to the innermost function around it.
2. **Generate.** The model writes 5 alternatives from the masked context, in one call per function.
3. **Splice and test.** One module per source file holds the original and every alternative behind a switch. A Vite plugin serves that module in place of the file, so your source files are never rewritten. specgap writes only under `.specgap/`: wrapper test files, the copies of the project that let copies of one test file run at once, pin checks and reports. One vitest instance runs the test files that call the function, once per alternative, in a child process with no credential in its environment. That process is not a sandbox (see [Security](#security)).
4. **Record.** The original runs on every real input, then each surviving alternative, then the original again. If the original's own output changes between its two runs, the report says the comparison cannot be trusted.
5. **Apply rules.** Each difference at one output path becomes one record. Safety rules apply first, then the owner's rules, then the presets. Each rule says ignore, ask, escalate or pin. No rule can lower the safety floor.
6. **Resolve.** For each group left to ask, the resolver reads the repository and answers keep, fix or ask, with quotes. The prompt marks inputs, outputs, model-written code and files as data. The code checks every quote. A quote must be in the file it names. A quote from a place that calls the decision open, such as a TODO or an "Open decision" column, cannot support a decision. A supporting quote must share a word with the function's name, its output fields, values or inputs. It cannot come from the function's own code, whose comments still count, or from a real input or output value. A decision needs three answers out of three. A keep may come with a pin test, offered only after it passed on the original and failed on an alternative. The resolver runs on your machine, not in the GitHub Action.
7. **Ask.** The groups left become questions, each at most about 900 characters above the details fold in English, or 600 in Japanese. The two budgets hold about the same content: on the test fixtures, some of which are not public, the same questions ran 1.33 to 1.55 times longer in English than in Japanese.

[`docs/DESIGN.md`](docs/DESIGN.md) explains the main design decisions and the reasons for them.

## Security

specgap runs code that nobody reviewed: alternatives a model wrote, pin tests the resolver wrote, and your project's tests on top of them. Treat that code as untrusted. Treat the repository's text and the real inputs as untrusted too. Both reach the model's prompts, and either can carry instructions for it.

- The code runs in a child process whose environment holds no credential, for `run` and for `replay`. It gets `PATH`, `HOME`, the locale, the temp directories, `NODE_*`, `CI`, a few more that hold no secret (`USER`, `SHELL`, `TERM`, `TZ` and the color switches), and the variables that `env` in `specgap.config.ts` names. It never gets `ANTHROPIC_*`, `CLAUDE_*`, `GITHUB_TOKEN`, `GH_TOKEN`, `ACTIONS_*` or npm's tokens, even when `env` names them. The model's calls go through the parent process.
- The child process is not a sandbox. It runs as you, with your files, your network and your keys. A process of the same user can read another process's environment through the operating system. Run specgap only on code you would run with `npm test`.
- The prompts mark inputs, outputs, model-written code and files as data. The code, not the model, decides what counts as evidence, as step 6 above says. A model can still be talked into a wrong answer, so the comment lists every group the resolver decided.
- The pull request comment can quote real values. On a public repository the comment, the job log and the artifact are public. In a GitHub Actions job on such a repository, specgap hides the values in the comment and the log and leaves the files that hold them out of the artifact. It does the same when the event does not say whether the repository is public. It recognizes no other CI service: there, set `redactComment: true` yourself. `redactComment: false` and the action's `upload-values: true` and `upload-bundle: true` turn this off. On a private repository whose inputs hold anything private, set `redactComment: true`. Hidden values still leave the function names, file paths, input source names and output keys in the comment.
- Everything in the comment that specgap did not write itself goes through one function that shows it as inline code or a fenced block: real values, error messages, what the model and the resolver wrote, function names, file paths, input source names, output keys, rule ids and the titles in `specgap.config.ts`. GitHub renders no mention, issue reference, link, image, HTML or emphasis inside code, so a value cannot ping anyone, link anywhere, close an issue, hide part of the comment or fake specgap's marker. Line breaks inside a value show as `\n`, so a value cannot start a heading, a list or a table. The comment stays under GitHub's limit of 65,536 characters. What does not fit is counted and left to `QUESTIONS.md` and `REPLAY.md`.
- In CI, only the step that calls the model gets the key, and it runs none of your code. [`action/README.md`](action/README.md#security) has the details and the limits.

## Limits

- Generating alternatives needs an LLM. Without one you can still run `replay`, or `run --cached` with alternatives you wrote.
- Only TypeScript or JavaScript ESM tested with vitest is supported. Jest, mocha and `node:test` are not.
- Famous code gets memorized answers. In the markdown-it run of the prototype, whose results are not public, the first alternative was a near copy of the upstream code for 12 of 13 functions. A copy agrees with the original, so it shows no difference.
- All five alternatives come from one model, and they tend to read the code the same way. A decision they all read the same way is missed.
- The generator never sees your tests. When a test pins a detail the signature does not state, alternatives that guess that detail differently fail the test and drop out, with whatever else they did differently. In the live run on `examples/shop`, whose files are not in this repository, 4 of 5 `summarizeCart` alternatives wrote another headline format and failed, and the empty-cart question was not found.
- The quote check is coarse. It catches quotes that are not in the file, quotes from places that call the decision open, quotes of the function's own code or of real values, and supporting quotes that share no word with the difference. A general sentence that names the output fields still passes, and so does a planted sentence in a file the resolver may read. Behind it are the three-out-of-three rule and the auto-decided list in the comment, which the owner reads.
- An answer's scope can be wide. When a question spans several output paths, its rule covers every output path of that function (`outputPath: "*"`), and the option says so.
- Only calls that return a promise time out, after 10 s by default. A timed-out call keeps running in the background. A synchronous infinite loop hangs the run.
- An alternative that calls `process.exit` or `process.abort` while its inputs are recorded is a crash on the safety floor. One that ends the process later, from a timer, fails the run, and the error says so.
- Only top-level functions and methods of a top-level object literal or class are targets. Methods that use `super` or a `#private` member, and decorated methods, cannot be spliced. The report lists them as skipped.
- The generator sees no function bodies, so a helper the target calls must state its shape. A helper with no written return type shows none. On specgap's own `applyRules`, all 5 alternatives guessed how to call such a helper and failed. With the return type written, all 5 passed. A parameter typed as plain JSON gives no shape either. The header of `QUESTIONS.md` names a function none of whose alternatives passed the tests.
- `run --cached` uses a cached entry as it is, even when the prompt the function would get today has changed. Generating, with `generate` or `run` with a model, writes such an entry again.
- Copies of one test file run at once only in separate copies of the project, so a test that holds a path inside the project still judges every alternative. A fixed port or a path outside the project is still shared, and such a test can fail for that alone. Each copy holds the whole project except `.git`, with `node_modules` linked, so a large repository pays for the copies in disk and time. On specgap's own source, the test phase took 39 s with copies and 90 s with one copy at a time.

## Development

```sh
npm install
npm test
npm run typecheck
npm run build
npm run check:package   # what npm publish would ship
npm run check:repo      # every file git would commit: no private name, home path or development leftover
npm run check:action    # runs action/action.yml locally against a stand-in GitHub API
```

`npm publish` first runs `prepublishOnly`: a clean build, the tests, `check:package` and `check:repo`. Both checks fail when a file names a private project specgap was tried on, or holds a home directory path or other text left over from development, such as a scratch directory path. `prepublishOnly` also needs the private name list, which only the maintainer has.

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md). [`docs/dogfood/`](docs/dogfood) is a live run of specgap on its own source, with its inputs, outputs and what it found.

## License

MIT
