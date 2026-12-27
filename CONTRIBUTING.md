# Contributing

Bug reports and pull requests are welcome. For a larger change, open an issue first so we can agree on it before you write it.

For a bug, include your Quietus and Docker versions, the stack's compose file with secrets removed, and what the work log says.

## Set up

You need Node 22 and pnpm 10.

```bash
pnpm install
pnpm run dev          # the server
pnpm run dev:client   # the web page, in a second terminal
```

`dev` uses the Docker on your machine. A new database starts in watch-only mode, so it changes nothing by itself.

## Before a pull request

```bash
pnpm run lint
pnpm run typecheck
pnpm run check:paths
pnpm run test:unit      # several minutes, no Docker or browser needed
pnpm run test:browser   # needs a Chromium
```

`pnpm run test` runs both test sets and needs the Chromium too. CI runs all of this on every pull request, and builds and starts the image.

- A change in behaviour comes with a test that fails without it.
- The number of passing unit tests is recorded as `testFloor` in `package.json`. If you add tests, raise it to the printed count. If you remove one, say which and why.
- Never put a real home path, address or key in a tracked file. Use `/srv/...` in examples.

## Live checks

`scripts/live/run-all.sh` updates, breaks and restores throwaway stacks on a real Docker. CI runs them too. It takes a long time and creates containers, volumes and images labelled `quietus-test=1`, so run it on a machine you don't mind using for that. Name one or more checks to run only those:

```bash
scripts/live/run-all.sh round-trip protected
```

The lab folder is `~/quietus-live`. Set `QT_LAB_DIR` to move it, but not under `/tmp`.
