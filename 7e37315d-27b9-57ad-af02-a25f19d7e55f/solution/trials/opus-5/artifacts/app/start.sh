#!/bin/sh
# Start the Seatwise web application in the foreground.
# Every setting is read at run time from /etc/seatwise/services.env (or the
# file named by SEATWISE_SERVICES_FILE); nothing is downloaded or built here.
set -eu
cd "$(dirname "$0")"
exec node src/app.js
