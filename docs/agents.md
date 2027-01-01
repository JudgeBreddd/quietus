# Agents

An agent is a coding assistant (Claude Code or Codex) that Quietus starts in a throwaway container to handle one job: a major update, or a stack that keeps crashing. It is optional. Without one, Quietus marks those jobs as needing you and sends an alert. Agents never work on a stack tagged `protected`; they can [read up on an update](#update-briefings) of one, and look for a [data move](moves.md#when-an-agent-is-involved) on a copy of it.

## Turning it on

With an API key:

1. Add `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` to Quietus's environment.
2. Recreate the container.
3. On the Agents & API page, check that the provider is enabled and set to `api-key`.

With a login folder instead of a key, set the provider to `oauth-mount` and mount the folder into Quietus at the same path it has on the host:

```yaml
    volumes:
      - ${HOME}/.claude:${HOME}/.claude
```

Quietus must then run as root or as uid 1000. A custom agent image must run its agent as uid 1000.

If a provider hits a quota, a rate limit or a timeout, Quietus tries the next one in the list.

## What it may do

Set per stack, on the stack's page. You can edit what each level contains.

| Level | Allows |
|---|---|
| `L0` | Read only |
| `L1` | Restart, back up, restore, test a health URL |
| `L2` | Install the waiting update, edit the compose file (with a snapshot), start the stack, run allowlisted commands |
| `L3` | Command templates you write |

These are off at every level until you tick them on the Agents & API page:

- start or stop a container, or stop the stack
- recreate the containers
- pull images
- remove containers that are no longer in the compose file
- remove the stack's containers (volumes and files stay)

An update by the agent is the same one you get from **Update now**: backup, new image, health check, rollback if it fails. It can only install the version that is waiting, and never a new major version of a database ([Quietus moves those itself](moves.md)). An agent can't delete volumes, images or files at any level, can't start a stack you put on hold, and can't stop or update Quietus.

## Update briefings

**Ask AI first**, under a waiting update's choices, has an agent read up on it: the release notes between your version and the new one, and the open bug reports. It answers "Go", "Wait", "Needs a move first" or "Not sure", and why. This takes a few minutes.

- **It is advice.** It starts nothing, and it holds nothing back, with one exception: if it says the data has to be moved first, the update no longer installs by itself as it is.
- **It can't touch the stack.** Its token opens nothing in Quietus. It gets a text with the notes, the reports, the stack's compose file and its runbook, secrets masked. That text goes to your model provider, for a `protected` stack too.
- **From GitHub** Quietus asks for the project's releases and issues, without a login. It sends the project's name and the version, nothing about your server. For an image whose project it can't find, there are no notes, and the briefing says so.
- **Brief me before big updates**, in Settings, does this by itself for new major versions, protected stacks included, at most three a day. It is off by default, because each briefing uses some of your AI plan.

## What holds it in

- **No Docker socket and no host files.** It can only call Quietus's own API. The container has no Linux capabilities, can't gain privileges, and has a process limit.
- **One job, one stack.** Its token works for that stack only and ends with the job.
- **Its own network.** It reaches Quietus and an allowlist proxy to the model provider's hosts. It does not reach your LAN or the rest of the internet.
- **Limits.** One job at a time, a time limit, a turn limit, and a cap on attempts per stack in 24 hours.
- **"Fixed" is checked.** The running version must be the target and the health checks must pass, whatever the agent says.

**What this does not stop:** the agent talks to its model provider, so what it reads about your stack goes there. Don't enable it for a stack whose logs or config must not leave the house.

## What is hidden from it

Quietus masks secrets before the agent sees them: values in `.env` and compose files that look like credentials, and every value from an `env_file`, in plain, base64 and URL-encoded form. The same mask covers logs, command output and what the agent writes to the work log.

- This stops accidents, such as a password in a log line. It does not stop an agent that sets out to print a secret in some other encoding.
- Values under 6 characters are not masked. Keep real secrets longer than that.

The provider key and the job's token reach the sandbox in a file that is deleted when the job ends, never on a command line. With `oauth-mount` the sandbox gets a copy of the login; afterwards only the refreshed token is copied back.

## When the sandbox network won't start

- `/data` must be a bind mount or a volume, because Quietus finds its host path from it.
- If Quietus can't find its own container, set `QUIETUS_SELF_CONTAINER` to its name.
- If Quietus is on more than one network with a gateway, set `QUIETUS_SANDBOX_EGRESS_NETWORK` to the one the proxy may use.

## Runbooks and rehearsals

Each stack can have a runbook, which the agent reads first. The agent's system prompt can be edited too.

A **rehearsal** tries an update on a copy of the stack before the real one. The steps that worked can be saved as a recipe, and Quietus replays them during the real update. A service with a recipe changes image only through Update: any other start that would switch its image is refused, so the steps are never skipped. That does not cover changes made outside Quietus.
