#!/bin/sh
# Harborview Physio booking — start the application in the foreground.
# Every setting comes from the environment (see README.md); nothing is installed here.
set -eu
cd "$(dirname "$0")"
exec node src/server.js
