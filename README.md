# Quietus

**Updates your Docker Compose stacks the way you would by hand: back up, swap, check, and put everything back if it breaks. It alerts you only when it needs you.**

![The Quietus overview: four lines that need a person, each with the reason and a button](docs/images/overview.png)

## Why it's worth it

- **A failed update is rolled back for you.** Quietus backs up the stack's data, swaps the image and watches the health checks. If they fail, it restores the old image, the data it backed up and every file it changed, tells you once, and does not try that version again. If only the download failed because the registry was busy or down, it tries again later. If the app says its data has to be moved by hand first, Quietus shows that sentence and leaves newer versions alone too.
- **You decide how hands-off each stack is.** Every stack gets one policy: apply everything, apply only minor updates, hand each one to an agent, or never touch it. New stacks do nothing until you pick.
- **The backup is checked before the update starts.** Quietus restores it in a throwaway copy: the dump is loaded into a second database, the folders are unpacked. A backup that does not restore stops the update.
- **Your compose files stay yours.** Quietus reads them where they are, changes the one value it needs, and keeps your comments and order. Remove Quietus and everything runs as before.
- **Optional: an AI agent fixes what breaks, inside a box.** It gets one job, one stack and a token that dies with the job. It has no Docker socket and no host files, and its network reaches only Quietus and the model provider.

## Is it for you?

| Fits when | Skip it when |
|---|---|
| You run Docker Compose stacks on one Linux host, each in its own folder under one parent (`/opt/stacks/<name>/docker-compose.yml`) | You run Kubernetes, Swarm or Podman, or want one dashboard for many hosts |
| You want updates applied, not only reported | You only want to hear about updates: a notifier such as [What's Up Docker](https://github.com/getwud/wud) (WUD) or [DIUN](https://github.com/crazy-max/diun) is simpler |
| You have databases you can't afford to lose to a bad update | An app can't be offline while its data is copied (seconds for most, much longer for a huge folder) |
| One admin login is enough | You need several users with separate rights |

**What it costs:** one container (about 800 MB image, SQLite inside, no other services), disk space for backups, and about 10 minutes to set up. The agent is off until you give it a key, and then you pay your model provider. MIT licensed.

**What it can touch:** Quietus uses the Docker socket, which is as good as root on the host. Keep it on your LAN or VPN. See [Security](SECURITY.md).

## Quick start

Save this as `docker-compose.yml` in its own folder. Change `/opt/stacks` (both sides, and the variable) to the folder that holds your stacks, and `/srv/quietus-backups` to where backups should go.

```yaml
services:
  quietus:
    image: ghcr.io/judgebreddd/quietus:latest
    container_name: quietus
    restart: unless-stopped
    ports:
      - "8088:8088"
    environment:
      QUIETUS_STACKS_DIR: /opt/stacks
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./data:/data
      - /opt/stacks:/opt/stacks # the same path on both sides
      - /srv/quietus-backups:/backups
```

```bash
docker compose up -d
```

1. Open `http://<your-server>:8088` and create the admin login. Do this right away, because whoever opens the page first becomes the admin.
2. Your stacks are already listed. Quietus starts in **watch-only** mode, so it changes nothing by itself.
3. Pick a policy for each stack, or press **Accept all suggestions** (databases get `agent-only`, the rest `auto-minor`).
4. In **Settings**, add Discord, ntfy, Gotify, Apprise or a webhook, so an alert can reach you. [Alerts straight to your phone](docs/configuration.md#alerts-on-your-phone) need an https address.
5. When you are happy with the policies, turn **Watch-only** off, also in Settings.

The stacks folder must have the same path inside and outside the container, because Docker resolves `./data` in your compose files on the host. If the paths differ, Quietus refuses to run compose commands and shows the line to fix.

## How it works

```
new version found ──► policy for this stack? ──► wait, ask, or go
(WUD, DIUN, webhook,                               │
 or the hourly tag check)                          ▼
                              pull ─► stop ─► back up ─► swap ─► healthy?
                                                                 │      │
                                                                yes     no
                                                                 │      │
                                                               done   restore data, files
                                                                      and old image, tell you
```

| Policy | What happens when an update appears |
|---|---|
| `unassigned` | Nothing. You see it in the inbox |
| `auto-all` | Every update is applied, major versions too. If the data has to change, as with a new Postgres major, Quietus [moves it](docs/moves.md) |
| `auto-minor` | Patch and minor updates are applied. A major one, or a new image of a tag like `latest`, goes to the agent queue |
| `agent-only` | Every update goes to the agent queue; **Update now** installs one yourself |
| `pinned` | Never updated |

The **agent queue** is a list of jobs that need judgment. If you set up an agent, it takes them one at a time. If you don't, Quietus marks the job as needing you, sends the alert, and you press Update yourself when you're ready.

**A new major version of a database is never a plain image swap**, on any policy, because it can't read the old one's files. For Postgres, Quietus can [move the data](docs/moves.md): it tries the move on a copy, compares every table, and only then does it for real. It does this by itself on `auto-all`, and when you press **Move now** on the others. It needs a rehearsal folder in Settings. Other databases go to the agent queue, and so does one on a tag like `latest`, because nothing in that tag says how big the step is.

Tags add to the policy. Set them on the stack's page:

| Tag | Effect |
|---|---|
| `protected` | For data you can't lose. On `auto-minor` it takes patch and minor updates by itself, after a backup; bigger ones wait for you. On any other policy nothing updates by itself, except a [data move](docs/moves.md) on `auto-all`. No agent works on the running app; to update or stop it, you type its name to confirm. Other stacks can't write to its data ([details and limits](docs/protected-stacks.md)) |
| `shadow-dry-run` | First boots the new image in an isolated network, with your folders read-only. If it fails, the running stack is not touched |
| `window:02-05` | Automatic updates run only between these hours (set `TZ` on the container, or it is UTC) |
| `blue-green` | For apps without data: skips the backup, so the update is quicker (`protected` overrides this). Despite the name, two versions never run side by side |
| `backup:skip=<path or volume>` | Leaves a large folder, such as a media library, out of backups |
| `no-auto-heal` | Quietus never queues a repair for this stack |

The **Stacks** list marks each waiting update: `Major`, `Installs by itself` or `Your choice`. So what is still there after a night is a major one, or one that needs your answer.

![A stack's page: one sentence on how it is doing, one main button, and the update policy in plain words](docs/images/stack.png)

**Also in the box:** skip a version with your reason and a date to look again; have an agent [read up on an update](docs/agents.md#update-briefings) before you install it; switch `latest` to the version it really runs; start, stop and recreate stacks; edit compose and `.env` files with a snapshot before each save; read logs; change labels across many stacks with a preview; keep a stack's policy in its own compose file with [labels](docs/configuration.md#settings-in-your-compose-file); clean up unused images; scheduled backups; alerts straight to your phone or browser, or through Discord, ntfy, Gotify, Apprise or a JSON webhook; a heartbeat, so your uptime monitor tells you if Quietus itself stops; an optional weekly summary of what it did; an operator API with scoped keys; and a work log of every change and who or what made it.

## Details

| Read | For |
|---|---|
| [Backups and restores](docs/backups.md) | What is saved, how it is checked, size limits, Restic |
| [Moves](docs/moves.md) | Updates that change an app's data: how they are tried, undone, and what they can't do yet |
| [Protected stacks](docs/protected-stacks.md) | What is refused, trusted writers, what is not guarded |
| [Many machines](docs/machines.md) | One main Quietus and a helper on each other machine: adding, levels, what to do when something changes |
| [Agents](docs/agents.md) | Turning the agent on, permission levels, the sandbox, what is redacted |
| [Configuration](docs/configuration.md) | Every environment variable, WUD and DIUN, reverse proxies, socket proxy, image tags |
| [Security](SECURITY.md) | What to trust it with, and how to report a problem |
| [Contributing](CONTRIBUTING.md) | Building it, running the tests |

## Status and known gaps

Version 0.3.1. Quietus is new: start in watch-only mode, and keep your own backups of anything you can't lose.

**Tested:** every change runs about 2,400 unit tests, 236 browser tests, and 30 checks that update, break, restore and roll back throwaway stacks on a real Docker (Linux, amd64). The ARM image is built and started on an ARM machine at each release, and not tested further.

**Known gaps:**

- **"Healthy" is only as good as your health check.** For a container without one, an update counts as done when the new version answers on a port the old one had open; after that, healthy means it is still running. Add a health check or set an HTTP probe on the stack's page. An app that Docker still calls "starting" gets up to 30 minutes.
- **The app is offline while its backup runs.** Seconds for a small app; as long as the copy takes for a large folder. A database saved by a dump stays up, and so does a stack that serves the host's DNS, such as Pi-hole.
- **Protected data in system folders is not guarded.** A protected stack that keeps data under `/etc`, `/tmp` or `/run` (for example `/etc/pihole`) gets no protection for that folder.
- **Changes made outside Quietus are not controlled by it.** Don't run Watchtower on the same stacks.
- **Private images** can't be checked for new versions of tags like `latest`; Quietus asks registries anonymously.
- **Not tried yet:** a real ARM server in daily use, rootless Docker, and TimescaleDB.

## Credits and licence

Works with [What's Up Docker](https://github.com/getwud/wud) and [DIUN](https://github.com/crazy-max/diun) for finding updates, and uses [Restic](https://github.com/restic/restic) for optional encrypted backups. Built with [Hono](https://github.com/honojs/hono), [React](https://github.com/facebook/react), [shadcn/ui](https://github.com/shadcn-ui/ui) and [CodeMirror](https://github.com/codemirror/dev).

[MIT](LICENSE)
