#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
mkdir -p /app
cp -R "$HERE/app/." /app/
cd /app
if ! python3 -m pip install --no-cache-dir --disable-pip-version-check -q --target vendor --no-index --find-links "$HERE/wheels" -r requirements.txt; then
  for attempt in 1 2 3 4 5; do
    python3 -m pip install --no-cache-dir --disable-pip-version-check --retries=10 --timeout=60 -q --upgrade --target vendor -r requirements.txt && break
    [ "$attempt" = 5 ] && { echo "solve.sh: dependency install failed after 5 attempts" >&2; exit 1; }
    sleep $((attempt * 15))
  done
fi
chmod 755 start.sh
