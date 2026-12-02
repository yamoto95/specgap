# Contributing

## Setup

```sh
npm install
npm test             # vitest, including the examples/shop end-to-end runs
npm run typecheck
npm run build
npm run check:package   # the files npm publish would ship
npm run check:repo      # every file git would commit: no private name, home path or development leftover
npm run check:action    # action/action.yml run locally against a stand-in GitHub API
```

Node 22.21 or later on the 22 line, and 24.13 or later on the 24 line, run the sources directly (`node src/cli.ts`), so the scripts in `scripts/` need no build step. Run the suite on both lines before a release; CI does. `check:action` runs the built CLI, so build first.

## Tests and model calls

- Tests make no model calls. Use the cached alternatives in `examples/shop/specgap-alternatives/`, the saved resolver answers in `test/fixtures/`, or a scripted model in the test.
- Tests make no network calls. GitHub API code is tested against an in-memory mock or a server on 127.0.0.1.
- Fixtures derived from private data, the suites that read them and their generator live in gitignored folders (`test/fixtures-private/`, `test/private/`, `scripts/private/`). A public checkout has none of them, and every suite in it runs.

## Design

[`docs/DESIGN.md`](docs/DESIGN.md) explains the main design decisions and their reasons. A change that alters one of them updates that page in the same pull request.

## Issues and pull requests

Pull requests from outside the repository are turned off: only collaborators can open one. To report a bug or propose a change, open an issue. To report a security problem, see [SECURITY.md](SECURITY.md).

For collaborators:

- Keep one change per pull request, with a test that fails without it.
- A change to the defaults in `rules/default.yml` needs its `origin`: the run or the data that showed the need.
- `npm test`, `npm run typecheck`, `npm run check:package` and `npm run check:repo` must pass.
