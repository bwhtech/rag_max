#!/usr/bin/env bash
# Sets up RAG Max on a server once, as root. It can run again: each step checks what is already there.
# It needs PostgreSQL with pgvector on the same server.
#
#   OPENROUTER_KEY_FROM=/etc/ponder-chat/env sudo -E bash provision.sh
#
# OPENROUTER_KEY_FROM: a file with an OPENROUTER_API_KEY=... line, from which the key is copied.
# Without it, write the key to /etc/rag-max/openrouter-key yourself.
set -euo pipefail
BUN_VERSION=1.4.2
DAILY_CAP_USD=${DAILY_CAP_USD:-10}

if [[ "$(/usr/local/bin/bun --version 2>/dev/null)" != "$BUN_VERSION" ]]; then
  echo "Installing Bun $BUN_VERSION"
  apt-get install -y -q unzip >/dev/null
  tmp=$(mktemp -d)
  curl -fsSL -o "$tmp/bun.zip" "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-x64.zip"
  unzip -q "$tmp/bun.zip" -d "$tmp"
  install -m 755 "$tmp/bun-linux-x64/bun" /usr/local/bin/bun
  rm -rf "$tmp"
fi

id rag-max >/dev/null 2>&1 || useradd --system --home-dir /var/lib/rag-max --shell /usr/sbin/nologin rag-max
install -d -o rag-max -g rag-max -m 750 /var/lib/rag-max
install -d -o deploy -g deploy -m 755 /srv/rag-max /srv/rag-max/releases
install -d -o root -g rag-max -m 750 /etc/rag-max

if ! sudo -u postgres psql -Atc "select 1 from pg_roles where rolname = 'rag_max'" | grep -q 1; then
  password=$(openssl rand -hex 24)
  sudo -u postgres psql -qc "create role rag_max login password '$password'"
  sudo -u postgres psql -qc "create database rag_max owner rag_max"
  printf 'RAG_DATABASE_URL=postgres://rag_max:%s@127.0.0.1:5432/rag_max\n' "$password" > /etc/rag-max/database
  chmod 640 /etc/rag-max/database && chgrp rag-max /etc/rag-max/database
fi
sudo -u postgres psql -qd rag_max -c "create extension if not exists vector"

if [[ -n "${OPENROUTER_KEY_FROM:-}" ]]; then
  grep -m1 '^OPENROUTER_API_KEY=' "$OPENROUTER_KEY_FROM" | cut -d= -f2- | tr -d '"'"'"'\n' > /etc/rag-max/openrouter-key
  [[ -s /etc/rag-max/openrouter-key ]] || { echo "No OPENROUTER_API_KEY in $OPENROUTER_KEY_FROM"; exit 1; }
  chmod 640 /etc/rag-max/openrouter-key && chgrp rag-max /etc/rag-max/openrouter-key
fi

if [[ ! -f /etc/rag-max/env ]]; then
  cat > /etc/rag-max/env <<ENV
# RAG Max settings. The README of the repository explains each one.
RAG_HOST=127.0.0.1
RAG_PORT=4980
RAG_DATA_DIR=/var/lib/rag-max
OPENROUTER_API_KEY_FILE=/etc/rag-max/openrouter-key
RAG_DAILY_CAP_USD=$DAILY_CAP_USD
ENV
  cat /etc/rag-max/database >> /etc/rag-max/env
  chmod 640 /etc/rag-max/env && chgrp rag-max /etc/rag-max/env
fi
echo "RAG Max is set up. Deploy it with deploy/deploy.sh."
