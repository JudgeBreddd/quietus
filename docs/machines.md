# Many machines

One Quietus can work on more than one machine. The **main** one has the screen. Every other machine runs a **helper**: the same image, without a screen or a login. A helper has its own database, backups and schedule, and keeps following its apps' policies when the main one is off.

> Agents, backups on the main one and updates of the helpers follow in later versions. Until then an agent's job waits in the helper's queue, and the pages of a helper offer no agent and no setting for one. The helper itself starts none either, whatever its settings say, and an import leaves the agent settings out and names them.

## On the screen

With a second machine, the page opens on **All machines**: a card for each, and one list of all apps with their machine, state and waiting update. The picker in the menu opens the pages of one machine. They are the pages you know, and everything you press there happens on that machine.

A machine that is off keeps its last known list, with its age. That list is text only: nothing on it can be pressed.

With one machine the screens are as before.

## Add a machine

The first one is added in **Settings**, under Other machines; the next ones on **All machines**.

1. Press **Add machine** and type a name. The rest is filled in: what the main one may do there, the address of the main one, and the folder with the apps on the new machine.
2. Press **Make the command**, then **Copy**.
3. Paste it in a terminal on the new machine. It needs Linux (WSL too) and Docker.

The machine shows by itself once it connects.

**The address** is guessed from the address of the page. Check it when you opened the page on the machine itself or over https. An address behind a reverse proxy does not work, because the proxy ends the encrypted connection. The main one keeps a list of addresses, and a helper tries them in order; **Addresses** on All machines changes it.

With a compose file instead, put the key from the command in `QUIETUS_JOIN` and publish no port:

```yaml
services:
  quietus:
    image: ghcr.io/judgebreddd/quietus:latest
    container_name: quietus
    restart: unless-stopped
    environment:
      QUIETUS_STACKS_DIR: /opt/stacks
      QUIETUS_JOIN: "the key"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - /srv/quietus/data:/data
      - /srv/quietus/backups:/backups
      - /opt/stacks:/opt/stacks
```

### Over the API

Each of these takes the same session as the screen: `PUT /api/machines/addresses` with `{"addresses": ["192.168.1.10:8088"]}`, then `POST /api/machines` with `{"name": "attic"}`. That answer holds the key, once.

`GET /api/machines` then shows it as `connected`. Every address under `/api/` works for that machine as `/api/m/<machine id>/`: `GET /api/m/<id>/stacks` lists its stacks. These do not work for another machine, and answer `not-over-the-link`: signing in and out (`/api/auth/`), alerts to a phone (`/api/push/`), the watcher's webhooks, API keys, the operator API (`/api/v1/`) and the agents' own addresses. A read that gets no answer within 30 seconds ends with a 504.

**The key** works for one machine and for 24 hours. At first contact the helper swaps it for a lasting one in its data folder, so you can leave the old key in the file. Treat it as a password until then.

With `QUIETUS_JOIN` set but empty, Quietus does not start. It would otherwise start as a main one, with its set-up page open.

## What the main one may do

**Manage** on a machine's card changes it, as does `PATCH /api/machines/<id>` with `{"level": "watch"}`. The helper checks it on every request.

| Level | May |
|---|---|
| `watch` | Look, also at the apps' logs as they are. No compose file, `.env` or template, and no own commands, notes or probe address of an app, since they can hold passwords |
| `everyday` | Also start, stop, update, back up, skip and rehearse |
| `everything` (default) | Also edit files and settings, run commands, restore and delete, and remove the helper itself |

Passwords and webhook addresses in a helper's settings never cross the link. Settings show them as empty and name them in `hiddenSettings`. Saving an empty one changes nothing; **Remove** beside it takes it away (`null` over the API). A test alert says only whether it arrived; that machine's work log says why not.

The level protects a machine from mistakes. It does not protect it from someone who took over the main Quietus, because that person can change the level.

## When something changes

| What | What to do |
|---|---|
| Either machine restarts, or the helper gets another address | Nothing. The helper connects again within a minute |
| The main one gets another address | Add the new one to the list first, while the helpers are connected. They keep it |
| The main one moves to new hardware | Move its data folder. The `link` folder in it is its identity; without it every machine needs a new key |
| A helper lost its data folder | Its used key no longer works. **Manage**, **New key** makes another (`POST /api/machines/<id>/key`). Remove the old helper's container and run the new command, or put the key in `QUIETUS_JOIN` and start it again |
| A key may have leaked | The same: a new key ends the old one and its connection at once |
| The log says two machines use one key | A data folder was copied. Add the second machine as one of its own and put its new key in `QUIETUS_JOIN` there |
| You remove a machine | See below |

A helper's log says why it can't connect.

## Remove a machine

**Manage**, **Remove this machine**. Its apps keep running, and nothing of theirs is touched.

- The helper stops and removes its own container, and nothing else: no other container, no volume, network, image or folder. Its data folder and its backups stay, and the screen says where the data folder is. A container cannot remove itself, so the helper starts a second one for a few seconds, from its own image, with only the Docker socket.
- The main one forgets the machine once the helper said it started and its connection stayed away. If anything goes wrong, the machine stays in the list, and the screen says why and gives the command. It takes up to about 20 seconds. When Docker gave no clear answer, the helper may still go. The screen then says so, and the helper starts nothing new for a minute and a half. If it is still there after that, it works on, and you can try again.
- It refuses while an update, a backup or a restore runs there, and below the level "Everything". It also refuses when the helper reaches Docker by another way than a mounted socket, keeps its data inside the container, or was started with `--rm` and keeps its data or backups on a volume.
- Removing a helper on a rootless Docker was not tested.
- A machine that is off is only taken off the list. Its helper goes on by itself until you remove it there: `docker stop quietus && docker rm quietus`.
- If you started the helper from a compose file, delete that file too. The next `docker compose up` would start it again.

Over the API, `POST /api/machines/<id>/leave` removes the helper and the machine, and `DELETE /api/machines/<id>` only takes it off the list and ends its connection.

## How a helper gets a newer version

> The helper can do this from this version on. Nothing asks it to yet: the main one does that in a later version.

A helper is replaced by a container of the newer version. Its apps keep running.

1. The helper downloads Quietus's own image, by its exact digest, and checks the version and the kind of machine it is for. It makes the new container and does not start it.
2. A second container, made of the old image, takes over. It has the Docker socket and the helper's own data folder, and no network.
3. It stops the old helper, copies the database and checks the copy. Then it starts the new version.
4. The new version stays once its connection to the main one has stood for 10 seconds. If that takes longer than 2 minutes, or if it stops or never starts, the old version comes back with its database as it was.

- **A power cut is no problem.** Every step is written down first. After the restart the update is finished or taken back.
- **The second container** removes itself at the end. If somebody removes it halfway, the helper that runs starts it again. If no helper runs then, `docker start quietus` is enough: the update is then finished or taken back. For a moment no container has that name; then start the one named `quietus-before-…`.
- **If `link/swap/state.json` can't be read** (a damaged disk) while the old version is stopped, nothing starts it by itself. `docker ps -a` shows it as `quietus` or `quietus-before-…`: start that one.
- **If you start the old version by hand** while the new one is being tried, it is stopped once more, gets its own database back and starts again.
- **A version that stops by itself or can't start** is remembered with the reason, and the helper does not try it again by itself. One that did not connect is remembered only after the second time, because the main one may have been off. A repaired image has another digest, so that one is tried.
- **An old container that can't be removed** stays, stopped. The work log names it and gives the command.
- **The copy of the database** stays in `link/swap/before.db` in the data folder until the next update that works.
- **It waits** while an update, a backup or a restore runs there. During its own update the helper starts nothing new.
- **Your settings are copied:** mounts, environment, labels, ports, networks with their names and fixed addresses, host name, restart rule, limits, rights, devices, DNS and logging. What the old image set itself comes from the new image instead.

**The helper stays as it is, and says why,** when:

- its container has a setting this version does not know how to copy;
- it was started with `--rm`, uses the network or the volumes of another container, or has data on a volume without a name;
- it does not run `ghcr.io/judgebreddd/quietus`, or reaches Docker by another way than a mounted socket;
- its data folder is a folder inside a volume, or something else is mounted in it;
- the path of its data folder or of the Docker socket has a comma, a double quote or a line break;
- the disk has no room for the image and two copies of the database, with 256 MB to spare;
- the machine is set to "Watch only".

**Good to know**

- If you started the helper from a compose file, the file still names the old version. Change it there too, or the next `docker compose up` brings the old one back.
- A fixed MAC address on a network is not kept, because Docker does not show whether you or Docker chose it.
- The images of older versions stay. `docker image prune -a` removes what no container uses.
- The digest proves that the image is the one that was asked for. Quietus does not check a signature.
- A rootless Docker was not tested.

## How the link is protected

- The helper opens the connection, so its machine opens no port. The main one takes it on the port it already has.
- It is encrypted with TLS 1.3. The main one makes its own certificate, and the key names that certificate. A helper tells nothing to anything else that answers at the address.
- **The certificate lasts 100 years, and nothing stops at its end.** A helper compares the certificate itself and never looks at its dates.
- The main one keeps only hashes of the keys.
- Nobody can open, change or list Quietus's own data folder through the file editor or the operator API, also when it is in a stack folder. A rehearsal of the main Quietus runs on a copy without these keys. A helper's own stack is not rehearsed.
- A connection that has not shown a valid key is closed after 10 seconds, at most 32 of them are held, and they can send 4 KB.
- A helper can ask nothing of the main one. It only answers, and its answers are passed on as data, never as a page.
