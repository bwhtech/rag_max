#!/usr/bin/env bash
# Deploys the committed HEAD to a server that provision.sh set up.
#   deploy/deploy.sh deploy@<host> [ssh options...]
# It refuses a working tree with changes: what runs must be a commit.
set -euo pipefail
target=${1:?Usage: deploy/deploy.sh deploy@<host> [ssh options...]}
shift
cd "$(dirname "$0")/.."
if [[ -n "$(git status --porcelain)" ]]; then
  echo "The working tree has changes. Commit them first."
  exit 1
fi
name="$(date -u +%Y%m%d-%H%M%S)-$(git rev-parse --short HEAD)"
echo "Deploying $name to $target"
git archive --format=tar.gz HEAD | ssh "$@" "$target" "mkdir -p /srv/rag-max/releases/$name && tar -xzf - -C /srv/rag-max/releases/$name"
ssh "$@" "$target" "bash /srv/rag-max/releases/$name/deploy/release.sh /srv/rag-max/releases/$name"
