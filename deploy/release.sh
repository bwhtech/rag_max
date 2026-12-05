#!/usr/bin/env bash
# Runs on the server as the deploy user: installs the release in $1, switches to it, and checks its health.
# If the check fails, it goes back to the release before.
set -euo pipefail
release=$1
cd "$release"
/usr/local/bin/bun install --frozen-lockfile --production --silent
previous=$(readlink -f /srv/rag-max/current 2>/dev/null || true)
sudo install -m 644 deploy/rag-max.service /etc/systemd/system/rag-max.service
sudo systemctl daemon-reload
ln -sfn "$release" /srv/rag-max/current.new && mv -T /srv/rag-max/current.new /srv/rag-max/current
sudo systemctl enable -q rag-max
sudo systemctl restart rag-max
for _ in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:4980/health >/dev/null 2>&1; then
    echo "Healthy: $(curl -fsS http://127.0.0.1:4980/health)"
    ls -1dt /srv/rag-max/releases/* | tail -n +6 | xargs -r rm -rf
    exit 0
  fi
  sleep 1
done
echo "The health check failed. Logs:"
sudo journalctl -u rag-max -n 30 --no-pager
if [[ -n "$previous" && -d "$previous" ]]; then
  ln -sfn "$previous" /srv/rag-max/current.new && mv -T /srv/rag-max/current.new /srv/rag-max/current
  sudo systemctl restart rag-max
  echo "Went back to $previous"
fi
exit 1
