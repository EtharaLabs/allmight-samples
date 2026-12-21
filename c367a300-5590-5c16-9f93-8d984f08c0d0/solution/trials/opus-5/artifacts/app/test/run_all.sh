#!/bin/bash
# Resets the database, restarts the application and runs every test in order.
set -e
cd /app
set -a; . /etc/lotbook/services.env; set +a
echo "=== unit: the worked examples"
node test/engine_examples.js
./test/restart.sh reset >/dev/null
echo "=== end to end: R1, R2, R11"
node test/e2e_auth.js | tail -1
echo "=== end to end: R3, R4, R9, R12, R13"
node test/e2e_data.js | tail -1
echo "=== end to end: lots, splits, transfers, IRAs, races"
node test/e2e_extra.js | tail -1
echo "=== end to end: R8 locks and the year-end email"
node test/e2e_locks.js | tail -1
echo "=== end to end: deployment and health"
node test/e2e_deploy.js | tail -1
