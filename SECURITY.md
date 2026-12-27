# Security

## Reporting a problem

Please don't open a public issue. Use **Security → Report a vulnerability** on this repository; only the maintainer sees it. Say which version you run and how to reproduce it.

Fixes go into the latest release. Older versions don't get separate patches.

## What you are trusting

**Quietus has the Docker socket, and that is as good as root on the host.** Anyone who gets into Quietus as admin can take over the machine.

- Keep port 8088 on your LAN or a VPN such as Tailscale or WireGuard. Don't put it on the internet.
- Create the admin login right after installing. Until you do, the first visitor can.
- Use a long password. There is one admin login and no second factor. If you want one, put an authenticating proxy in front ([how](docs/configuration.md#behind-a-reverse-proxy)).

## What is built in

- The password is stored with bcrypt, and the session cookie can't be read by scripts.
- Five failed logins lock that address for a minute, doubling up to 15 minutes.
- Every write is checked against a strict schema.
- Webhooks need a secret, sent in a header.
- Agents run without the Docker socket or host files, on their own network, with a token for one job on one stack ([details](docs/agents.md#what-holds-it-in)).
- File edits can't leave the stack's own folder.

## Known limits

- An enabled agent sends what it reads to its model provider. Secrets are masked first, but masking stops accidents, not a determined agent.
- Protection of one stack's data from another covers starts made through Quietus, and not data in system folders such as `/etc` ([details](docs/protected-stacks.md#what-is-not-guarded)).
- Quietus stores alert addresses and the webhook secret in its database under `/data`. Protect that folder like a password file.
