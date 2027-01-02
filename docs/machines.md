# Many machines

One Quietus can work on more than one machine. The **main** one has the screen. Every other machine runs a **helper**: the same image, without a screen or a login. A helper has its own database, backups and schedule, and keeps following its apps' policies when the main one is off.

> There is no screen for this yet, only the API below. Agents, backups on the main one and updates of the helpers follow in later versions. Until then agent jobs wait in a helper's queue.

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

`GET /api/machines` then shows it as `connected`. Every address under `/api/` works for that machine as `/api/m/<machine id>/`: `GET /api/m/<id>/stacks` lists its stacks.

**The key** works for one machine and for 24 hours. At first contact the helper swaps it for a lasting one in its data folder, so you can leave the old key in the file. Treat it as a password until then.

With `QUIETUS_JOIN` set but empty, Quietus does not start. It would otherwise start as a main one, with its set-up page open.

## What the main one may do

`PATCH /api/machines/<id>` with `{"level": "watch"}` changes it. The helper checks it on every request.

| Level | May |
|---|---|
| `watch` | Look. No compose file or `.env`, since they can hold passwords |
| `everyday` | Also start, stop, update, back up, skip and rehearse |
| `everything` (default) | Also edit files and settings, run commands, restore and delete |

Passwords and webhook addresses in a helper's settings never cross the link. Settings show them as empty and name them in `hiddenSettings`.

The level protects a machine from mistakes. It does not protect it from someone who took over the main Quietus, because that person can change the level.

## When something changes

| What | What to do |
|---|---|
| Either machine restarts, or the helper gets another address | Nothing. The helper connects again within a minute |
| The main one gets another address | Add the new one to the list first, while the helpers are connected. They keep it |
| The main one moves to new hardware | Move its data folder. The `link` folder in it is its identity; without it every machine needs a new key |
| A helper lost its data folder | Its used key no longer works. Make a new one with `POST /api/machines/<id>/key`, put it in `QUIETUS_JOIN` and start the helper again |
| A key may have leaked | The same: a new key ends the old one and its connection at once |
| You remove a machine | `DELETE /api/machines/<id>` ends its connection at once. Then stop the helper on that machine. Its apps keep running |

A helper's log says why it can't connect.

## How the link is protected

- The helper opens the connection, so its machine opens no port. The main one takes it on the port it already has.
- It is encrypted with TLS 1.3. The main one makes its own certificate, and the key names that certificate. A helper tells nothing to anything else that answers at the address.
- **The certificate lasts 100 years, and nothing stops at its end.** A helper compares the certificate itself and never looks at its dates.
- The main one keeps only hashes of the keys.
- A connection that has not shown a valid key is closed after 10 seconds, at most 32 of them are held, and they can send 4 KB.
- A helper can ask nothing of the main one. It only answers, and its answers are passed on as data, never as a page.
