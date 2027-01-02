# Many machines

One Quietus can work on more than one machine. The **main** one has the screen. Every other machine runs a **helper**: the same image, without a screen or a login. A helper has its own database, backups and schedule, and keeps following its apps' policies when the main one is off.

> Adding, changing and removing a machine has no screen yet, only the API below. Agents, backups on the main one and updates of the helpers follow in later versions. Until then agent jobs wait in a helper's queue.

## On the screen

With a second machine, the page opens on **All machines**: a card for each, and one list of all apps with their machine, state and waiting update. The picker in the menu opens the pages of one machine. They are the pages you know, and everything you press there happens on that machine.

A machine that is off keeps its last known list, with its age. That list is text only: nothing on it can be pressed.

With one machine the screens are as before.

## Add a machine

Sign in to the main Quietus first; these calls take the same session as the screen.

1. Say where other machines reach the main one, in the order to try: `PUT /api/machines/addresses` with `{"addresses": ["192.168.1.10:8088"]}`. Use its own address and port. An address behind a reverse proxy does not work, because the proxy ends the encrypted connection.
2. Make a key: `POST /api/machines` with `{"name": "attic"}`. The answer holds the key. It is shown once.
3. On the other machine, start Quietus with that key. Publish no port:

```yaml
services:
  quietus:
    image: ghcr.io/judgebreddd/quietus:latest
    container_name: quietus
    restart: unless-stopped
    environment:
      QUIETUS_JOIN: "the key"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - /srv/quietus/data:/data
      - /srv/quietus/backups:/backups
      - /srv/stacks:/srv/stacks
```

`GET /api/machines` then shows it as `connected`. Every address under `/api/` works for that machine as `/api/m/<machine id>/`: `GET /api/m/<id>/stacks` lists its stacks. These do not work for another machine, and answer `not-over-the-link`: signing in and out (`/api/auth/`), alerts to a phone (`/api/push/`), the watcher's webhooks, API keys, the operator API (`/api/v1/`) and the agents' own addresses. A read that gets no answer within 30 seconds ends with a 504.

**The key** works for one machine and for 24 hours. At first contact the helper swaps it for a lasting one in its data folder, so you can leave the old key in the file. Treat it as a password until then.

With `QUIETUS_JOIN` set but empty, Quietus does not start. It would otherwise start as a main one, with its set-up page open.

## What the main one may do

`PATCH /api/machines/<id>` with `{"level": "watch"}` changes it. The helper checks it on every request.

| Level | May |
|---|---|
| `watch` | Look, also at the apps' logs as they are. No compose file, `.env` or template, and no own commands, notes or probe address of an app, since they can hold passwords |
| `everyday` | Also start, stop, update, back up, skip and rehearse |
| `everything` (default) | Also edit files and settings, run commands, restore and delete |

Passwords and webhook addresses in a helper's settings never cross the link. Settings show them as empty and name them in `hiddenSettings`. Saving an empty one changes nothing; `null` removes it. A test alert says only whether it arrived; that machine's work log says why not.

The level protects a machine from mistakes. It does not protect it from someone who took over the main Quietus, because that person can change the level.

## When something changes

| What | What to do |
|---|---|
| Either machine restarts, or the helper gets another address | Nothing. The helper connects again within a minute |
| The main one gets another address | Add the new one to the list first, while the helpers are connected. They keep it |
| The main one moves to new hardware | Move its data folder. The `link` folder in it is its identity; without it every machine needs a new key |
| A helper lost its data folder | Its used key no longer works. Make a new one with `POST /api/machines/<id>/key`, put it in `QUIETUS_JOIN` and start the helper again |
| A key may have leaked | The same: a new key ends the old one and its connection at once |
| The log says two machines use one key | A data folder was copied. Add the second machine as one of its own and put its new key in `QUIETUS_JOIN` there |
| You remove a machine | `DELETE /api/machines/<id>` ends its connection at once. Then stop the helper on that machine. Its apps keep running |

A helper's log says why it can't connect.

## How the link is protected

- The helper opens the connection, so its machine opens no port. The main one takes it on the port it already has.
- It is encrypted with TLS 1.3. The main one makes its own certificate, and the key names that certificate. A helper tells nothing to anything else that answers at the address.
- **The certificate lasts 100 years, and nothing stops at its end.** A helper compares the certificate itself and never looks at its dates.
- The main one keeps only hashes of the keys.
- Nobody can open, change or list Quietus's own data folder through the file editor or the operator API, also when it is in a stack folder. A rehearsal of the main Quietus runs on a copy without these keys. A helper's own stack is not rehearsed.
- A connection that has not shown a valid key is closed after 10 seconds, at most 32 of them are held, and they can send 4 KB.
- A helper can ask nothing of the main one. It only answers, and its answers are passed on as data, never as a page.
