#!/usr/bin/env bash
set -euo pipefail
/opt/svc/services/up.sh
exec "$@"
