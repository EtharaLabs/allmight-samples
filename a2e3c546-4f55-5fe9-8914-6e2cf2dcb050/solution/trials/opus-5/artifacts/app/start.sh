#!/bin/sh
# Start the Pickpath application in the foreground.
# Every setting is read from the environment at run time; nothing is hard-coded.
set -eu
cd "$(dirname "$0")"
exec python3 -X faulthandler -m pickpath.main
