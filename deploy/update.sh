#!/usr/bin/env bash
# Update AirBridge on the server from GitHub and restart it.
# Run on the server:  /opt/airbridge/deploy/update.sh
set -euo pipefail
umask 022   # the containers run as another user and must be able to read the code
cd "$(dirname "$0")/.."
BRANCH="${1:-$(git rev-parse --abbrev-ref HEAD)}"
git fetch --quiet origin "$BRANCH"
git checkout --quiet "$BRANCH"
git reset --hard --quiet "origin/$BRANCH"
echo "Now at: $(git log --oneline -1)"
docker compose -f deploy/docker-compose.yml up -d --build --remove-orphans
docker image prune -f >/dev/null
sleep 5
curl -fsS http://127.0.0.1:3030/health && echo
