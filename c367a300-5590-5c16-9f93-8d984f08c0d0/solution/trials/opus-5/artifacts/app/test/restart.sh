#!/bin/bash
# Restarts the application for testing, optionally resetting the database.
cd /app
if [ -f /tmp/lotbook.pid ]; then kill "$(cat /tmp/lotbook.pid)" >/dev/null 2>&1; sleep 1; fi
set -a; . /etc/lotbook/services.env; set +a
if [ "$1" = "reset" ]; then node test/reset.js; fi
nohup node src/server.js > /tmp/lotbook.log 2>&1 &
echo $! > /tmp/lotbook.pid
for i in $(seq 1 40); do
  if curl -s -m 1 -o /dev/null "http://127.0.0.1:${PORT}/healthz"; then echo started; exit 0; fi
  sleep 0.25
done
echo "failed to start"; cat /tmp/lotbook.log; exit 1
