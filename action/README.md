# specgap GitHub Action

A composite action that runs specgap on a pull request and keeps one comment on it up to date. [`example-workflow.yml`](example-workflow.yml) is a workflow to copy.

## Requirements

- `specgap` in the project's dev dependencies. The action runs it with `npx --no-install`, so it uses the version your lockfile pins and the project's own vitest.
- `@anthropic-ai/sdk` in the project's dev dependencies, unless `mode` is `replay`. The generate step calls the Anthropic API through it. Without it, generation fails, and the comment says that nothing was compared.
- `actions/checkout` with `fetch-depth: 0`, because `git diff <base>...HEAD` needs the base commit, and with `persist-credentials: false`. The action stops before it runs any code when the checkout left a token in `.git/config`.
- Node 22.12+, 24 or 26+, set up by `actions/setup-node`, and `npm ci` before the action.
- The comment's language comes from `locale` in `specgap.config.ts` (`en` by default, or `ja`).
- `permissions: pull-requests: write` for the comment.
- An `ANTHROPIC_API_KEY` repository secret, unless `mode` is `replay`.

## When it runs

The example workflow listens to `opened`, `ready_for_review` and `labeled`. Its `if:` keeps three cases: a pull request that opens and is not a draft, one that turns ready for review, and one that gets the `specgap` label. Pushes to an open pull request do not start it. To run it again, remove the label and add it again. Pull requests from forks are skipped.

## Security

The job runs code that nobody reviewed: the pull request's code and tests, and alternatives that a model wrote from the repository's text. Treat both as untrusted. The repository's text and the recorded inputs are untrusted too, because either can carry instructions for the model.

The action keeps credentials out of the processes that run that code:

| Step | Gets | Runs project or model-written code |
| --- | --- | --- |
| `credentials` | nothing | no. It fails the job when `.git/config` holds a token. |
| `key`, `restore` | nothing | no. `targets` reads the changed functions as text. |
| `generate` | the API key | no. It reads the changed functions as text and calls the model. |
| `replay`, `run` | neither the key nor a token | yes |
| `artifact` | nothing | no. It copies the files that may be uploaded. |
| `cache save`, `upload` | what GitHub gives `actions/*` steps | no |
| `comment` | the GitHub token | no. It posts the `comment.json` that `run` or `replay` wrote. |

The resolver does not run in CI. It shows the model real inputs, and its pin tests are code, so it runs only on your machine.

What the split does not stop:

- On a GitHub-hosted runner, code in any step can read the job's secrets from the runner's own process, because the runner's user has `sudo`. The split hides the key from code that reads its environment, not from a pull request author who sets out to take it. Two things protect the key: only branches of this repository get a run, and anyone who can push a branch can already read repository secrets with a workflow of their own. Keep it that way.
- Code in `replay` or `run` can write files that later steps use: the alternatives cache that is saved, the reports that are uploaded, and the `comment.json` that is posted. A `comment.json` written that way can hold any text, and it can claim that its values are hidden. The `artifact` and `comment` steps trust that claim.
- Code in `replay` or `run` runs as the runner's user. On a self-hosted runner it can reach whatever that user can.

Who can read what the job leaves:

- On a public repository the comment, the job log and the artifact are public: anyone signed in to GitHub can download the artifact. The job reads the repository's visibility from the event GitHub writes to `GITHUB_EVENT_PATH` (`repository.private` and `repository.visibility`), with no API call. When the event says public, or says neither, `replay` and `run` hide real input and output values in `comment.json` and in what they print, and the `artifact` step leaves out `QUESTIONS.md`, `REPLAY.md`, `report.json` and `replay.json`. The artifact then holds the comments and a `report.json` with only the questions' ids, titles, targets and options, which is what `rules answer` reads.
- The `comment` step checks again before it posts. A `comment.json` that shows values the user did not ask to show is replaced by a note that the report was withheld, unless the event says the repository is private or internal.
- `redactComment` in `specgap.config.ts` decides the comment: `true` always hides the values, `false` always shows them. `upload-values: true` uploads the files with values on any repository, `false` never does. `upload-bundle: true` uploads `bundle.json.gz`, every input and output, whatever else is set.
- Hidden values leave the names in place: function names, file paths, input source names, output keys and rule ids.
- Every string in the comment that specgap did not write itself is shown as inline code or a fenced block, so no value, name or model-written text can mention anyone, reference an issue, link, embed an image or HTML, start a heading or a table, or fake the marker.

Keep these settings:

- Trigger on `pull_request`. Never use `pull_request_target`: it runs with your secrets and a write token, and the job would run the pull request's code with them.
- Skip pull requests from forks, as the example's `if:` does.
- Keep `persist-credentials: false` on `actions/checkout`.
- List in `env` of `specgap.config.ts` only the variables your tests need. specgap refuses to pass its own key or GitHub's tokens there.

## Steps

1. `credentials` fails the job when `actions/checkout` left the job's token in `.git/config`.
2. `key`: `specgap targets --cache-key` hashes the changed functions' text and the prompt each one would get. The key is `specgap-<model>-<alternatives per function>-<hash>`, and the restore key is the same without the hash.
3. `actions/cache/restore` restores the alternatives of an earlier run. On a partial match, the functions whose prompt did not change are hits, and only the others call the model.
4. `generate` writes the alternatives that the cache does not hold, with `--backend anthropic-api`. It is `continue-on-error`, so a model failure still leaves a comment, and that comment names what was not compared.
5. `replay` runs the original on the real inputs. It needs no model.
6. `run` compares the alternatives on the real inputs with `run --cached`. It is `continue-on-error`. It exits 3 when it compared nothing.
7. `actions/cache/save` saves the alternatives under the new key, unless the key matched exactly.
8. `artifact` copies into one directory the files that may leave the runner (see [Security](#security)): an allowlist, so a file it does not name is never uploaded. `bundle.json.gz`, every real input and output of the run, goes only with `upload-bundle: true`.
9. `actions/upload-artifact` uploads that directory, with `report/` and `replay/` in it, as `specgap-report`. It uploads nothing when the `artifact` step failed. `specgap rules answer --report` reads the `report.json` in it.
10. `comment` posts the comment, or edits the comment that `comment-author` posted with the `<!-- specgap:pr-comment -->` marker. It never edits anyone else's comment, marker or not. When `generate` or `run` failed, the comment says so at the top. With `fail-on: safety` it exits 2 when a safety-floor finding is in the comment.

## Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `anthropic-api-key` | `""` | Your Anthropic API key. Only the generate step gets it. Needed when `mode` is `full` and a changed function has no cached alternatives. |
| `mode` | `full` | `full` runs every step. `replay` runs only the replay and the comment, with no model and no key. |
| `base` | the pull request's base commit | The commit to diff against. |
| `diff-file` | `""` | A saved `git diff --unified=0` to read in place of `git diff <base>...HEAD`. |
| `model` | `""` | The model id. Empty means specgap's default. |
| `max-calls` | `40` | The most model calls the generate step may make. |
| `fail-on` | `none` | `safety` fails the job on a crash, a runtime error, prototype pollution or a timeout. Questions never fail the job. |
| `upload-values` | `auto` | `auto` uploads `QUESTIONS.md`, `REPLAY.md`, `report.json` and `replay.json`, which hold real input and output values, only when the event says the repository is private or internal. `true` uploads them on any repository. `false` never does. |
| `upload-bundle` | `false` | `true` also uploads `bundle.json.gz`, whatever `upload-values` says. On a public repository, anyone signed in to GitHub can download a run's artifact. |
| `working-directory` | `.` | The directory that holds `specgap.config.ts`. |
| `github-token` | `github.token` | The token that writes the comment. Only the comment step gets it. |
| `comment-author` | `github-actions[bot]` | The login that posts the comment. Set it when `github-token` is a personal or app token. |

The output `cache-key` is the key of step 2.

## The comment

The comment has the must-fix findings, the questions in the short format with their details folded, and a footer with the specgap version, the number of functions and real inputs, the cache hits, the model calls and the time. When a changed function was not compared, a line at the top names it and says why. A run that compared nothing never says "no questions". The comment stays under GitHub's limit of 65,536 characters. It drops the details blocks first, then the last questions, then the groups the resolver decided and the list of what rules left out, and last the must-fix lines that do not fit. Each cut says how much it left out and points to `QUESTIONS.md` or `REPLAY.md`.

The questions quote real input and output values where the event says the repository is private or internal, and hide them elsewhere (see [Security](#security)).

## The model backend

In CI the backend is the Anthropic API with your own key. The `claude` CLI backend (`--backend claude-cli`) runs on your own machine with your own login. It is for local runs, and the action does not use it.

## Checking the action locally

`npm run build && npm run check:action` in the specgap repository runs this action.yml on the machine against `examples/shop`. A fake pull request event and a fake diff drive it, and a server on 127.0.0.1 stands in for the GitHub API. The script runs the action six times on one pull request, five with an event of a private repository and one with an event of a public one. It checks that only the generate step gets the key and only the comment step gets the token, that the pull request holds one specgap comment, that a comment someone else wrote with the marker is left alone, that the model was never called, that the private run's artifact holds the reports and not `bundle.json.gz`, that the public run leaves no real value in the comment, the job log or the artifact, that `fail-on: safety` fails the job on the shop's crash, and that a token left in `.git/config` stops the job before any code runs. It prints the comment at the end.
