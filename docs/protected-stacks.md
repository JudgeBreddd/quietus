# Protected stacks

Tag a stack `protected` for the ones you can't lose: photos, documents, passwords. It does two things.

## Nothing big happens to it without you

What updates by itself depends on its policy:

| Policy | By itself |
|---|---|
| `auto-minor` | Patch and minor updates, and new builds of a tag that names its version (`9`, `3.19`) |
| `auto-all` | Only an update that has to [move the app's data](moves.md), once a backup of the stack was restored in a copy |
| `agent-only`, `pinned`, `unassigned` | Nothing |

- On `auto-minor`, each update starts with a backup. If no backup can be made, the update does not run. If the new version does not come up healthy, the old version and its data come back, you get an alert, and that version is not tried again.
- Major versions, and tags that don't say how big the step is (`latest`), wait for you.
- A backup leaves out folders over your size limit or tagged `backup:skip=`. The work log names them. That does not stop an update.
- Add `window:02-05` if you want the updates at night only.
- No agent job is ever started on the running app. An agent that looks for a move works on a copy, and [can read the data in it](moves.md#when-an-agent-is-involved).
- An operator API key can only read and restart it. It can't change the policy.
- Updating, stopping, restoring or untagging it takes the admin, who must type the stack's name.

Backups still run.

## Other stacks can't change its data

Quietus refuses to start another stack that could.

This is checked when Quietus creates or starts the other stack.

| The other stack would | With write access | Read-only |
|---|---|---|
| Use one of its volumes | refused | allowed, noted |
| Mount its compose folder | refused | refused |
| Mount its data, or a folder inside it | refused | allowed, noted |
| Mount a folder above it (`/`, `/home`, the stacks folder) | refused | allowed, noted |
| Take its mounts with `volumes_from` | refused | allowed with `:ro`, noted |
| Use a volume that points at a device or host folder | judged as a mount of that folder | same |
| Use a volume from a plugin driver | each path in its options counts as writable | same |
| Mount a path Quietus can't resolve | refused | allowed, noted |
| Run with `privileged: true` or `devices:` | allowed, noted | allowed, noted |

"Noted" means a line in the work log. A stack may always mount its own folder.

Tagging a stack also checks the containers that are already running. Nothing is stopped; the work log names each one whose next start would be refused.

## When you meant it

If another stack is supposed to write there, name the pair in **Settings → Trusted Writers**: the stack that writes, and either one protected stack or one folder. The start goes ahead and the work log names both sides. Everything not listed is still refused.

A trusted pair never covers what could not be checked: a path Quietus can't resolve, or a protected stack whose compose file it has never been able to read.

A manager app that needs the whole stacks folder can be listed for that folder, or be tagged `protected` itself.

## What is not guarded

- **Data in system folders.** Many stacks share paths such as `/etc/localtime`, so Quietus does not compare folders under `/etc`, `/usr`, `/lib`, `/run`, `/tmp` or `/var/lib/docker`. A protected Pi-hole that keeps its data in `/etc/pihole` on the host is **not** guarded there. Keep protected data in the stack's own folder or in a named volume.
- **Anything started outside Quietus.** `docker compose up` on the command line, or another tool with the Docker socket, is not checked.
- **Privileged containers.** They can reach every disk on the host. Quietus notes them and does not refuse them.
- **SELinux relabelling.** A `:ro,z` mount counts as read-only, but it still changes the folder's labels.
