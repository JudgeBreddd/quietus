# For coding agents

Quietus updates Docker Compose stacks with backup, health check and rollback. Read `README.md` for what it does and `CONTRIBUTING.md` for the commands.

## Where things are

| Path | Holds |
|---|---|
| `src/server/watchers.ts` | Update events in, and the decision per policy |
| `src/server/updater.ts` | The update itself: pull, stop, back up, swap, check, roll back |
| `src/server/backups.ts` | Backup, verify, restore, prune |
| `src/server/guard.ts` | Protected stacks |
| `src/server/sandbox.ts`, `queue.ts`, `agent-api.ts` | The agent's container, its jobs, and the API it may call |
| `src/server/levels.ts` | What a main Quietus may ask of a helper: every route needs a level |
| `src/server/link/` | The connection between a main Quietus and its helpers |
| `src/server/app.ts` | HTTP routes |
| `src/client/` | The web page (React, shadcn/ui) |
| `test/` | Unit tests; `test/browser/` drives a real browser |
| `scripts/live/` | Checks against a real Docker |

## Rules

- Strict TypeScript. No `any` and no `as unknown as` casts (`pnpm run check:casts`).
- Files listed in `duwop-source.json` are copied from another repository. Don't edit them here.
- An agent's container never gets the Docker socket, the backups folder or a host folder.
- Every write route validates its body with a schema from `body-schemas.ts`.
- When Quietus can't check something that protects data, it refuses. It never guesses.
- No machine-specific paths, names or addresses in tracked files (`pnpm run check:paths`).
- Never run `scripts/live/` on a machine with real stacks unless its owner asked for it.
- If behaviour changes, change the README or `docs/` in the same pull request.
