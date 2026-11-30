# specgap on its own source

A live `specgap run` on five functions of specgap that decide what gets asked. The backend was the local `claude` CLI with the default model, `claude-fable-5-2`. Three runs made 7 model calls in all. The outputs here are the last run's.

The runs were made before the tool was renamed from splice-test to specgap. The files here were changed since in these ways only:

- Every old name became the new one, in commands, terminal lines, file names, the comment and the format ids of the cached alternatives.
- The policy that `merge-across-sources` holds was given its current id, `P-merge-across-sources`, in `QUESTIONS.md` and `COMMENT.md`.
- The name of one private test file in `QUESTIONS.md` was removed.
- Before its first release, specgap changed the seed of the content hash it keys cached alternatives by. The `hash` of every cached entry whose function had not changed since the runs was computed again with the new seed. The two `detectSafety` entries were left as recorded, because that function changed after the runs (see [Rerun it](#rerun-it)).

These runs predate two later changes. The two rules that `QUESTIONS.md` and `COMMENT.md` list as unconfirmed, `P-order-capped-exception` and `P-merge-across-sources`, are now opt-in presets, and this config turns on neither, so a rerun does not list them. Copies of one test file now run at the same time in separate copies of the project, which changes the test phase times below.

| Function | What it decides | Real inputs | Test files that call it | Alternatives that passed |
| --- | --- | --- | --- | --- |
| `src/diff.ts#classifyLeaf` | the kind of one difference (number format, order, value, …) | 66 leaves where the shop's alternatives differ | 12 | 0 of 5 |
| `src/safety.ts#detectSafety` | the safety floor | 107 outcomes: the shop run and the edge probes | 15 | 0 of 5 |
| `src/rules.ts#applyRules` | which rule takes each record, presets and guards included | the shop's 203 records under 10 rule sets | 12 | 5 of 5 |
| `src/resolve.ts#verifyQuote` | whether a quote can support a decision | 32 quotes, as given and altered | 2 | 5 of 5 |
| `src/group.ts#groups` | which differences become one question | 28 sets of signature groups (a rerun of `make-inputs.ts` now builds 20) | 12 | 5 of 5 |

## Rerun it

```sh
node docs/dogfood/make-inputs.ts
node src/cli.ts run --root . --config docs/dogfood/specgap.config.ts \
  --targets src/diff.ts#classifyLeaf,src/safety.ts#detectSafety,src/rules.ts#applyRules,src/resolve.ts#verifyQuote,src/group.ts#groups \
  --backend claude-cli --cache docs/dogfood/cache --out docs/dogfood/report
```

`make-inputs.ts` builds the inputs from public fixtures only: `examples/shop` with its cached alternatives, the probes in `test/fixtures/dogfood-edge`, and the resolver answers in `test/fixtures/void-run-1`. The inputs and the raw report are not committed.

With the committed `cache/`, the command above asks the model for three functions today. `detectSafety` changed after these runs. The prompts of `applyRules` and `groups` changed with later comment edits, and a changed prompt also marks an entry stale when generating. To run with no model, give `--cached docs/dogfood/cache` in place of `--backend claude-cli --cache docs/dogfood/cache`. That run uses the four current entries, makes no model call, and lists `detectSafety` as not compared, with its stale entry as the reason.

## What it asked

Nothing. The 15 alternatives that passed the tests agree with the original on every input. None is a copy: each is 98% to 163% of the length of its original. The original threw on no input and gave 5 to 32 distinct outputs per source, so the agreement is not an artifact of the inputs.

## What the tests decided instead

All 5 alternatives of two functions failed the tests, so [`QUESTIONS.md`](QUESTIONS.md) lists them as not checked.

- `classifyLeaf`: all five call two lists of strings that hold the same items once numbers are read an "ordering-only" difference. The original and `test/records.test.ts` call it "number-format-only". Neither the signature nor the docs say this; only the test does. specgap cannot ask about a decision a test already pins.
- `detectSafety`: in the first run, its parameter was a plain JSON `Value`, so all five guessed fields that do not exist (`o.error`, `o.stderr`, `o.timed_out`). Its JSDoc now names the outcome's fields. In the second run all five read the right fields, then failed on message wording the tests pin, such as `polluted Object.prototype.x` for `Object.prototype.x`.

There was no safety finding and no must-fix line.

## Harness problems it exposed

Fixed in this version:

1. The runner ran every copy of a test file at the same time. `test/acceptance/example-shop.test.ts` runs specgap on the fixed `examples/shop` directory, so its copies broke each other. One `verifyQuote` alternative passed alone, and five copies of the same text all failed. A test file now never runs next to a copy of itself.
2. When the code under test cleared the dispatcher's globals, the runner's hook that records which test calls which function crashed. A run nested inside a test also reset the outer run's selection. Three test files were reported as failing on the original. The hook now keeps its own reference, and the recorder puts the globals back.
3. The report said "No questions." while 3 of 5 functions had no alternative that passed. The header now names such functions, and the terminal warns.
4. A test file whose tests all skip was listed as failing on the original. It is now listed apart.
5. A type written as `(typeof DIFF_KINDS)[number]` reached the prompt without the names it allows. The prompt now holds the array too.

Not fixed in that version:

6. A helper with no written return type shows no shape, because the prompt is built from syntax alone. `applyRules` calls `guards()`, and in the first run all five alternatives guessed how to call it. [`run1-blind/`](run1-blind) keeps them. With the return type written, all five passed.
7. The cache key is the function's own text and JSDoc. Adding the return type to `guards()` kept the blind `applyRules` entry, which had to be deleted by hand.
8. `report.json` holds the absolute path of the root. Fixed since: no report records the root.
9. A child process started by the project's tests writes to the same terminal. Run 2 printed two `no report at <tmp>/…` lines from the shop test. Fixed since: the executor keeps what the tests and their children print, and shows it only in an error.

## Time and cache

Measured with `time` on one machine. [`runs.txt`](runs.txt) has the terminal output of each run.

| Run | Calls | Cache | Wall | Generate | Test phase |
| --- | --- | --- | --- | --- | --- |
| 1 | 5 | 0 hit, 5 miss | 125 s | 62.7 s | 52.7 s |
| 2 | 2 | 3 hit, 1 miss, 1 stale | 194 s | 32.7 s | 151.4 s |
| 3 | 0 | 5 hit | 387 s | 0 s | 371.6 s |

The test phase of run 3 is the cost of fix 1. `example-shop.test.ts` takes about 15 s and calls all 5 functions, so its 25 copies run one after another: 371.6 s / 25 = 14.9 s each. Recording all 243 inputs took 0.15 s.

Since then, copies of one test file run at the same time, each in its own copy of the project. On the cached alternatives of these runs, that took the test phase from 89.6 s to 39.4 s on a 10-core machine. Those runs' terminal output is not in this folder.

## Files

- [`QUESTIONS.md`](QUESTIONS.md) and [`COMMENT.md`](COMMENT.md): the report and the pull request comment of run 3.
- [`runs.txt`](runs.txt): what the terminal printed in each run.
- [`cache/`](cache): the alternatives the model wrote, one file per function.
- [`run1-blind/`](run1-blind): the first run's `applyRules` and `detectSafety` alternatives, written without the shape they needed.
- [`specgap.config.ts`](specgap.config.ts) and [`make-inputs.ts`](make-inputs.ts): the configuration and the input builder.
