# Deploy

RAG Max runs as one systemd service, `rag-max`, next to the application that uses it. It listens on `127.0.0.1:4980` only, so only that server reaches it. Its database `rag_max` is in the PostgreSQL of the same server, which needs pgvector.

Production: the Ponder Chat VM (`chat.bwh.tech`), with Ponder's OpenRouter key.

| File | Job |
|---|---|
| `provision.sh` | Sets up the server once, as root: Bun, the `rag-max` user, the database, `/etc/rag-max/env`. It can run again. |
| `deploy.sh` | Runs on your machine. Sends the committed `HEAD` and runs `release.sh` on the server. |
| `release.sh` | Installs the release, switches to it, checks `/health`, and goes back to the release before if the check fails. |
| `rag-max.service` | The systemd unit, with a memory limit so that a huge PDF cannot starve the other app. |

## First time

```sh
scp deploy/provision.sh deploy@<host>:
ssh deploy@<host> 'OPENROUTER_KEY_FROM=/etc/ponder-chat/env sudo -E bash provision.sh'
deploy/deploy.sh deploy@<host>
# A key for the app, written where only root can read it:
ssh deploy@<host> 'cd /srv/rag-max/current && sudo -u rag-max bash -c "set -a; . /etc/rag-max/env; bun apps/server/src/keys.ts create ponder" '
```

The settings are in `/etc/rag-max/env`. The OpenRouter key is a copy in `/etc/rag-max/openrouter-key`: when the app's key changes, change this file too and run `sudo systemctl restart rag-max`.

## Deploy

```sh
deploy/deploy.sh deploy@<host>
```

The script refuses a working tree with changes. A release is in `/srv/rag-max/releases/<time>-<commit>`, and `/srv/rag-max/current` points to the one that runs. The last five are kept.

An ask in progress during a restart fails as `interrupted`, and the app can ask again. Source reading goes on after the restart.

Logs: `sudo journalctl -u rag-max`.
