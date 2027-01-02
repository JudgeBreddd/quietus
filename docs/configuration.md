# Configuration

Most settings are in the app. These are the ones that live in the container's environment.

## Environment variables

| Variable | Default | What it does |
|---|---|---|
| `QUIETUS_STACKS_DIR` | `/stacks` | Folder that holds your stacks. Must be the same path as on the host |
| `QUIETUS_DATA_DIR` | `/data` | Quietus's own database |
| `QUIETUS_BACKUPS_DIR` | `/backups` | Where backups go |
| `QUIETUS_PORT` | `8088` | Port it listens on |
| `QUIETUS_HOST` | `0.0.0.0` | Address it listens on |
| `QUIETUS_PUBLIC_URL` | `http://127.0.0.1:<port>` | Address used for links in alerts |
| `QUIETUS_DISCORD_WEBHOOK` | none | First value for the Discord alert address |
| `QUIETUS_GENERIC_WEBHOOK` | none | First value for the JSON alert address |
| `QUIETUS_TRUST_PROXY_HEADER` | none | Header that logs a user in (see below) |
| `QUIETUS_TRUST_PROXY_HOPS` | none | How many proxies are in front of Quietus (see below) |
| `QUIETUS_WUD_USERNAME`, `QUIETUS_WUD_PASSWORD` | none | Login for WUD's API, if it has one |
| `QUIETUS_SELF_CONTAINER` | found by itself | Quietus's own container name |
| `QUIETUS_SANDBOX_EGRESS_NETWORK` | found by itself | Network the agent's proxy may use |
| `QUIETUS_SCHEDULERS` | `on` | `off` stops everything Quietus does by itself |
| `TZ` | UTC | Time zone for update windows such as `window:02-05` |
| `RESTIC_PASSWORD` or `RESTIC_PASSWORD_FILE` | none | Password for Restic backups |
| `QUIETUS_JOIN` | none | Makes this Quietus a helper of a main one on another machine ([many machines](machines.md)). Set but empty, Quietus does not start |
| `DOCKER_HOST` | the socket | Address of a Docker socket proxy |

## Stopping Quietus

When Docker asks it to stop, Quietus starts nothing new. Idle, it stops at once. If it is working on an app, it takes up to 8 seconds to finish. Work that needs longer is cut off, and the next start reports it. A `stop_grace_period` under 10 seconds in your compose file shortens that time; a longer one does not extend it.

## Finding updates

**Tags that move** (`latest`, `stable`, or a bare major such as `15`) are checked by Quietus every hour. Nothing else is needed. To follow versions by number instead, press **Switch to a version tag** on the stack page: Quietus finds the tag of the image that runs now, so the app itself does not change.

**Version tags** (`1.25.3`) need a watcher to spot the next version. Quietus works with What's Up Docker, DIUN, or anything that can send a JSON webhook. The watcher only detects; Quietus does the update.

For **WUD**, Settings → Watcher shows a block to paste, already filled in with your address and secret. Quietus can also read WUD's API.

Webhooks go to `/api/webhooks/watcher/<kind>`. Send the secret from Settings in the `X-Quietus-Secret` header or as `Authorization: Bearer <secret>`. The `?secret=` form in the URL is off by default, because URLs end up in access logs.

## How image tags are written

- **A new version** is written as a plain tag: `app:1.4`.
- **A new image under the same moving tag** is pinned by digest: `app:latest@sha256:...`. That way what was tested is what runs. Quietus still follows the tag and pins the next image in its place.
- If your compose file takes the tag from `.env`, the variable is changed there.
- To freeze a service, use the `pinned` policy.

## Settings in your compose file

Put a stack's settings in its compose file and they survive a lost Quietus database. All four labels are optional, and any service in the stack can carry them.

| Label | Values |
|---|---|
| `quietus.tier` | `auto-all`, `auto-minor`, `agent-only`, `pinned` or `unassigned` |
| `quietus.tags` | A comma list, such as `media,window:02-05` |
| `quietus.backup` | `off`, `every-12h`, `daily-03` or `weekly-sun-03` |
| `quietus.probe` | An http or https address to check |

```yaml
services:
  web:
    image: nginx:1.27
    labels:
      quietus.tier: auto-minor
      quietus.tags: media,window:02-05
```

- **A label wins.** Its field is read-only in the app and shows "Set by label". Recreate the stack after changing one. Take the label out and the field is yours to edit again, with its last value.
- **A typo is safe.** A tier that does not exist makes the stack `unassigned`, so nothing updates by itself. The stack's page shows what is wrong.
- **Labels never take `protected` off.** They can add it.
- **Labels baked into an image are ignored,** so no image can set its own policy. If yours has the same value as the image's, it is ignored too.

## Apps that Sablier puts to sleep

[Sablier](https://github.com/sablierapp/sablier) stops an app nobody uses and starts it on the next visit. Quietus knows its containers by the label `sablier.enable=true`. A stop of one from outside Quietus counts as sleep: no alarm, and its updates go on.

Set **Settings → Sablier** to the address where Quietus reaches Sablier, such as `http://sablier:10000`. It is tried when you save. Then:

- **An update wakes the app first**, all of it, and lets it go back to sleep afterwards.
- **The parts of an app sleep and wake together.** An update replaces a container and Sablier forgets its timer, so without this the database could fall asleep under a running app. Give the containers of one app the same `sablier.group` label.
- **An app that fails while its database sleeps** is woken instead of sent to the agent. If it fails again within the hour, the agent gets it.

An app of a single container that was awake gets no new timer, so an update does not put a game server to sleep while somebody plays. Without an address, Quietus starts a sleeping app for its update and stops it again by itself.

To keep an app off, stop it in Quietus. A `docker stop` by hand on a Sablier container looks the same as sleep.

## Behind a reverse proxy

Set `QUIETUS_TRUST_PROXY_HOPS` to the number of proxies in front of Quietus: `1` for a single nginx, Caddy or Traefik. Without it, every visitor shares the proxy's address, and five failed logins by anyone lock everyone out for up to 15 minutes.

Each proxy must append the client to `X-Forwarded-For`. Caddy and Traefik do. For nginx:

```nginx
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

If the proxy handles logins itself (Authelia, Tailscale), set `QUIETUS_TRUST_PROXY_HEADER` to the header that carries the user name, such as `Remote-User`.

**Set either variable only when port 8088 can be reached through the proxy alone.** Otherwise anyone who can reach the port can write the header themselves and is logged in.

## Alerts on your phone

Quietus can send notifications straight to a phone or browser, with no other app or account. Open it on that device, go to **Settings → Alerts on this device** and press **Turn on alerts**.

- **It needs https.** Browsers refuse notifications from a plain `http://` address. Tailscale Serve (`tailscale serve --bg 8088`) or a reverse proxy gives you one.
- **On an iPhone or iPad**, first add Quietus to the Home Screen (Share, then Add to Home Screen) and open it from there.
- **The server needs to reach the internet:** an alert goes through the browser maker's push service (Apple, Google or Mozilla). It is encrypted for your device, so they see that something was sent, and when, but not what.

An alert names the stack and what it needs, never a reason, a log line or a command. Problems and approvals are on; updates and fixes that worked are off until you switch them on. Each waits 10 seconds and is not sent if you deal with it or open the stack first. Signing out turns alerts off for that device.

## Socket proxy

To avoid mounting the Docker socket, point `DOCKER_HOST` at a socket proxy, such as `tcp://socket-proxy:2375`. It needs `CONTAINERS`, `IMAGES`, `NETWORKS`, `VOLUMES`, `EXEC`, `INFO` and `POST`. With those allowed Quietus can still create any container, so this narrows the access but does not make it harmless.

## Operator API

Off by default. Turn it on and create keys on the Agents & API page; the endpoints are under `/api/v1`. Each key has one scope: `read`, `tags-and-tiers`, `lifecycle-ops` or `full-access`. Keys are stored hashed and can be revoked. A read key never sees secrets.
