#!/bin/sh
# Starts Lotbook in the foreground, listening on 0.0.0.0 at $PORT.
# Every setting is read from the environment at run time; nothing is built,
# installed or downloaded here.
set -e
cd "$(dirname "$0")"
exec node src/server.js
